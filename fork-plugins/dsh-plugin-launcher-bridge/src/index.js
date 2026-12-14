/**
 * Launcher Bridge: connects DSH shell sessions with the external Launcher queue.
 *
 * - Injects `DSH_LAUNCHER_CALLBACK_URL` and an HMAC-SHA256 signed
 *   `DSH_LAUNCHER_SESSION_TICKET` into every shell execution via `ctx.shellEnv`,
 *   bound exclusively to `execution.agent.session.header.id` so an Agent cannot
 *   supply or spoof another session id.
 * - Exposes loopback-only `/start`, `/finish`, and `/health` routes on
 *   `ctx.webServer`. Queuing is invisible to DSH; when Launcher acquires its
 *   Blackboard lease and begins executing, `/start` creates a live `launcher`
 *   background job on `ctx.jobs` without waking the Agent. When Launcher
 *   finishes, `/finish` settles that job so `tool-jobs` wakes/injects the owner
 *   identically to any native background job.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'launcher-bridge'

/** Required Host services: HTTP routes, Agent residency, Session resume, background jobs, and trusted shell env. */
export const inject = ['webServer', 'agents', 'sessionController', 'jobs', 'shellEnv']

export const Config = z.object({
  path: z.string().default('/api/launcher-jobs'),
  secretFile: z.string().default(''),
  ticketTtlMs: z.number().step(1).min(60_000).max(7 * 86_400_000).default(86_400_000),
  maxBodyBytes: z.number().step(1).min(1024).max(1_048_576).default(65_536),
})

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const MAX_ID_CHARS = 128
const MAX_LABEL_CHARS = 240
const MAX_PATH_CHARS = 1024
const MAX_SUMMARY_CHARS = 16_384
const MAX_DETAIL_CHARS = 512
const MAX_LOG_CHUNK_BYTES = 64 * 1024
const SETTLED_DEDUPE_LIMIT = 2048
const CANCEL_TIMEOUT_MS = 5_000
const VALID_STATUSES = new Set(['completed', 'failed', 'killed'])

class BridgeHttpError extends Error {
  constructor(status, message, reason = 'bad-request') {
    super(message)
    this.status = status
    this.reason = reason
  }
}

function assertConfig(config) {
  if (!config.path.startsWith('/') || config.path === '/' || config.path.endsWith('/')
    || config.path.includes('?') || config.path.includes('#')) {
    throw new Error('launcher-bridge path must be an absolute non-root pathname without a trailing slash, query, or fragment')
  }
  if (config.secretFile !== '' && !isAbsolute(config.secretFile)) {
    throw new Error('launcher-bridge secretFile must be an absolute path when set')
  }
}

function respond(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  response.end(text)
}

async function readBoundedBody(request, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > maxBytes) throw new BridgeHttpError(413, 'request body too large', 'too-large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseJsonObject(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new BridgeHttpError(400, 'request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BridgeHttpError(400, 'request body must be a JSON object')
  }
  return parsed
}

function requiredString(record, field, maxChars) {
  const value = record[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeHttpError(400, `${field} must be a non-empty string`)
  }
  if (value.length > maxChars) {
    throw new BridgeHttpError(400, `${field} exceeds ${maxChars} characters`)
  }
  return value
}

function optionalString(record, field, maxChars) {
  const value = record[field]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > maxChars) {
    throw new BridgeHttpError(400, `${field} must be a string of at most ${maxChars} characters`)
  }
  return value
}

function validateLoopbackUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new BridgeHttpError(400, 'cancelUrl is not a valid URL')
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new BridgeHttpError(400, 'cancelUrl must target a loopback http endpoint')
  }
  return parsed.href
}

function signPayload(payloadB64, secret) {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

/**
 * Mint one HMAC-SHA256 signed session ticket bound to `sessionId`.
 * @param {string} sessionId
 * @param {Buffer} secret
 * @param {number} [nowMs]
 * @param {number} [ttlMs]
 * @returns {string}
 */
export function mintSessionTicket(sessionId, secret, nowMs = Date.now(), ttlMs = 86_400_000) {
  const payload = { v: 1, sessionId, iat: nowMs, exp: nowMs + ttlMs }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = signPayload(payloadB64, secret)
  return `v1.${payloadB64}.${sig}`
}

/**
 * Verify a ticket's HMAC signature, schema, and expiry; throws BridgeHttpError(401) on any mismatch.
 * @param {string} ticket
 * @param {Buffer} secret
 * @param {number} [nowMs]
 */
export function verifySessionTicket(ticket, secret, nowMs = Date.now()) {
  if (typeof ticket !== 'string') throw new BridgeHttpError(401, 'missing session ticket', 'unauthorized')
  const parts = ticket.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new BridgeHttpError(401, 'malformed session ticket', 'unauthorized')
  }
  const [, payloadB64, presentedSig] = parts
  const expectedSig = signPayload(payloadB64, secret)
  const a = Buffer.from(presentedSig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new BridgeHttpError(401, 'invalid session ticket signature', 'unauthorized')
  }
  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    throw new BridgeHttpError(401, 'invalid session ticket payload', 'unauthorized')
  }
  if (
    payload === null
    || typeof payload !== 'object'
    || payload.v !== 1
    || typeof payload.sessionId !== 'string'
    || !/^[A-Za-z0-9._:-]+$/u.test(payload.sessionId)
    || typeof payload.iat !== 'number'
    || typeof payload.exp !== 'number'
  ) {
    throw new BridgeHttpError(401, 'invalid session ticket fields', 'unauthorized')
  }
  if (nowMs > payload.exp) {
    throw new BridgeHttpError(401, 'session ticket expired', 'ticket-expired')
  }
  return { sessionId: payload.sessionId, iat: payload.iat, exp: payload.exp }
}

/** Load or create a durable 32-byte HMAC secret so tickets survive Host restarts. */
function loadOrCreateSecret(secretFilePath) {
  const resolvedPath = secretFilePath !== ''
    ? secretFilePath
    : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'launcher-bridge.secret')
  try {
    const existing = readFileSync(resolvedPath, 'utf8').trim()
    if (existing.length >= 64) return Buffer.from(existing, 'hex')
  } catch {
    // File absent or unreadable: generate below.
  }
  const generated = randomBytes(32)
  try {
    mkdirSync(dirname(resolvedPath), { recursive: true })
    writeFileSync(resolvedPath, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // Fall back to in-memory secret if disk path is read-only (e.g. sandboxed unit test).
  }
  return generated
}

/** Pull source that incrementally tails Launcher's log file and exposes it as `spillPath`. */
function createLogFileSource(logPath) {
  return {
    channel: 'stdout',
    read(fromByte) {
      let size
      try {
        size = statSync(logPath).size
      } catch {
        return { text: '', nextOffset: fromByte, lossy: false }
      }
      if (size <= fromByte) {
        return { text: '', nextOffset: size, lossy: size < fromByte, spillPath: logPath }
      }
      const delta = size - fromByte
      const lossy = delta > MAX_LOG_CHUNK_BYTES
      const start = lossy ? size - MAX_LOG_CHUNK_BYTES : fromByte
      const length = size - start
      const buffer = Buffer.allocUnsafe(length)
      let fd
      try {
        fd = openSync(logPath, 'r')
        const bytesRead = readSync(fd, buffer, 0, length, start)
        return {
          text: buffer.subarray(0, bytesRead).toString('utf8'),
          nextOffset: start + bytesRead,
          lossy,
          spillPath: logPath,
        }
      } catch {
        return { text: '', nextOffset: fromByte, lossy: false }
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    },
  }
}

function isArchived(ctx, sessionId) {
  const ids = ctx.get?.('workspaceRegistry')?.archivedSessionIds ?? ctx.workspaceRegistry?.archivedSessionIds ?? []
  return ids.includes(sessionId)
}

function resolveFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const text = String(error?.message ?? error)
  if (code === 'session/not-found') return new BridgeHttpError(404, `target session not found: ${text}`, 'not-found')
  if (code.includes('subagent')) return new BridgeHttpError(409, `target session is owned by a subagent runtime: ${text}`, 'subagent-owned')
  return new BridgeHttpError(503, `target session unavailable: ${text}`, 'unavailable')
}

function mapJobError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const text = String(error?.message ?? error)
  if (code === 'JOB_LIMIT_REACHED') return new BridgeHttpError(429, text, 'job-limit')
  if (code === 'JOB_OWNER_NOT_LIVE') return new BridgeHttpError(409, text, 'stopped')
  if (code === 'JOB_CONTROLLER_UNAVAILABLE') return new BridgeHttpError(503, text, 'controller-unavailable')
  if (code === 'JOB_OWNER_REGISTRY_UNAVAILABLE') return new BridgeHttpError(503, text, 'unavailable')
  return undefined
}

async function resolveTargetAgent(ctx, sessionId) {
  const live = ctx.agents.get(sessionId)
  if (live !== undefined) return live
  const resolved = await ctx.sessionController.resolveAgent(sessionId)
  if ('error' in resolved) throw resolveFailure(resolved.error)
  return resolved.agent
}

function assertLoopbackPost(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST')
    throw new BridgeHttpError(405, 'method not allowed', 'method')
  }
  const remote = request.socket?.remoteAddress ?? ''
  if (!LOOPBACK.has(remote)) throw new BridgeHttpError(403, 'loopback only', 'forbidden')
}

async function requestLauncherCancel(ctx, cancelUrl, cancelToken, queueJobId, reason) {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, CANCEL_TIMEOUT_MS)
  timer.unref?.()
  try {
    const headers = { 'content-type': 'application/json' }
    if (cancelToken !== undefined) headers['x-launcher-cancel-token'] = cancelToken
    const res = await fetch(cancelUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ queueJobId, reason: reason ?? 'cancelled by DSH' }),
      signal: controller.signal,
    })
    return res.ok
  } catch (error) {
    ctx.logger.warn(`launcher-bridge: cancel forward failed for ${queueJobId}: ${String(error?.message ?? error)}`)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Normalize a URL origin so wildcard listeners (`0.0.0.0` / `[::]`) advertise a reachable loopback callback URL. */
function toLoopbackCallbackOrigin(origin) {
  const parsed = new URL(origin)
  if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1'
  else if (parsed.hostname === '[::]' || parsed.hostname === '::') parsed.hostname = '[::1]'
  return parsed.origin
}

/** Register trusted shellEnv variables and loopback job lifecycle routes. */
export function apply(ctx, rawConfig = {}) {
  const config = Config(rawConfig)
  assertConfig(config)
  const secret = loadOrCreateSecret(config.secretFile)
  /** @type {Map<string, { jobId: string, sessionId: string, settle: (outcome: object) => void, settled: boolean }>} */
  const activeJobs = new Map()
  /** @type {Map<string, string>} */
  const settledJobs = new Map()

  function rememberSettled(queueJobId, jobId) {
    settledJobs.set(queueJobId, jobId)
    if (settledJobs.size > SETTLED_DEDUPE_LIMIT) {
      settledJobs.delete(settledJobs.keys().next().value)
    }
  }

  ctx.effect(() => () => {
    for (const entry of activeJobs.values()) {
      if (!entry.settled) {
        entry.settled = true
        entry.settle({ status: 'failed', detail: 'launcher-bridge unloaded before completion' })
      }
    }
    activeJobs.clear()
    settledJobs.clear()
  }, 'launcher-bridge: active jobs state')

  ctx.shellEnv.register({
    name: 'launcher-bridge',
    variables: {
      DSH_LAUNCHER_CALLBACK_URL: { description: 'Loopback callback base URL for Launcher queued jobs.' },
      DSH_LAUNCHER_SESSION_TICKET: { description: 'HMAC-signed opaque ticket identifying the owning DSH session for Launcher queued jobs.' },
    },
    resolve(execution) {
      if (execution.agent === undefined || ctx.webServer.port === undefined) return {}
      let origin
      try {
        origin = toLoopbackCallbackOrigin(ctx.webServer.getOrigin())
      } catch {
        return {}
      }
      const sessionId = execution.agent.session.header.id
      return {
        DSH_LAUNCHER_CALLBACK_URL: `${origin}${config.path}`,
        DSH_LAUNCHER_SESSION_TICKET: mintSessionTicket(sessionId, secret, Date.now(), config.ticketTtlMs),
      }
    },
  })

  const startHandler = async (request, response) => {
    try {
      assertLoopbackPost(request, response)
      const body = parseJsonObject(await readBoundedBody(request, config.maxBodyBytes))
      const { sessionId } = verifySessionTicket(body.ticket, secret)
      const queueJobId = requiredString(body, 'queueJobId', MAX_ID_CHARS)
      const label = requiredString(body, 'label', MAX_LABEL_CHARS)
      const logPath = optionalString(body, 'logPath', MAX_PATH_CHARS)
      const cancelUrlRaw = optionalString(body, 'cancelUrl', MAX_PATH_CHARS)
      const cancelUrl = cancelUrlRaw === undefined ? undefined : validateLoopbackUrl(cancelUrlRaw)
      const cancelToken = optionalString(body, 'cancelToken', MAX_ID_CHARS)

      const existing = activeJobs.get(queueJobId)
      if (existing !== undefined) {
        if (existing.sessionId !== sessionId) throw new BridgeHttpError(403, 'queueJobId belongs to another session', 'forbidden')
        respond(response, 200, { ok: true, duplicate: true, jobId: existing.jobId })
        return
      }
      if (settledJobs.has(queueJobId)) {
        respond(response, 200, { ok: true, duplicate: true, jobId: settledJobs.get(queueJobId) })
        return
      }
      if (isArchived(ctx, sessionId)) throw new BridgeHttpError(410, 'target session is archived', 'archived')
      const owner = await resolveTargetAgent(ctx, sessionId)
      if (ctx.agents.get(sessionId) !== owner) throw new BridgeHttpError(409, 'target session stopped before job start', 'stopped')
      if (isArchived(ctx, sessionId)) throw new BridgeHttpError(410, 'target session is archived', 'archived')

      let settleFn
      const done = new Promise((resolve) => { settleFn = resolve })
      const entry = { jobId: '', sessionId, settle: settleFn, settled: false }
      const settleLocallyKilled = (reason) => {
        if (entry.settled) return
        entry.settled = true
        activeJobs.delete(queueJobId)
        rememberSettled(queueJobId, entry.jobId)
        entry.settle({ status: 'killed', detail: reason ?? 'cancelled by DSH' })
      }
      const jobId = ctx.jobs.start({
        kind: 'launcher',
        label,
        owner: owner.id,
        ...(logPath === undefined ? {} : { output: [createLogFileSource(logPath)] }),
        run() {
          return {
            done,
            cancel(reason) {
              if (cancelUrl !== undefined) {
                void requestLauncherCancel(ctx, cancelUrl, cancelToken, queueJobId, reason).then((forwarded) => {
                  if (!forwarded) settleLocallyKilled(reason)
                })
              } else {
                settleLocallyKilled(reason)
              }
            },
          }
        },
      })
      entry.jobId = String(jobId)
      activeJobs.set(queueJobId, entry)
      respond(response, 200, { ok: true, jobId: entry.jobId })
    } catch (error) {
      if (error instanceof BridgeHttpError) {
        respond(response, error.status, { ok: false, reason: error.reason, error: error.message })
        return
      }
      const mapped = mapJobError(error)
      if (mapped !== undefined) {
        respond(response, mapped.status, { ok: false, reason: mapped.reason, error: mapped.message })
        return
      }
      ctx.logger.warn(`launcher-bridge: start failed: ${String(error?.message ?? error)}`)
      respond(response, 503, { ok: false, reason: 'unavailable', error: 'launcher job start unavailable' })
    }
  }

  const finishHandler = async (request, response) => {
    try {
      assertLoopbackPost(request, response)
      const body = parseJsonObject(await readBoundedBody(request, config.maxBodyBytes))
      const { sessionId } = verifySessionTicket(body.ticket, secret)
      const queueJobId = requiredString(body, 'queueJobId', MAX_ID_CHARS)
      const status = requiredString(body, 'status', 32)
      if (!VALID_STATUSES.has(status)) {
        throw new BridgeHttpError(400, 'status must be completed, failed, or killed')
      }
      const exitCode = body.exitCode === undefined || body.exitCode === null ? undefined : body.exitCode
      if (exitCode !== undefined && (!Number.isInteger(exitCode))) {
        throw new BridgeHttpError(400, 'exitCode must be an integer when provided')
      }
      const detail = optionalString(body, 'detail', MAX_DETAIL_CHARS)
      const summary = optionalString(body, 'summary', MAX_SUMMARY_CHARS)
      const label = optionalString(body, 'label', MAX_LABEL_CHARS) ?? `launcher:${queueJobId}`
      const logPath = optionalString(body, 'logPath', MAX_PATH_CHARS)

      if (settledJobs.has(queueJobId)) {
        respond(response, 200, { ok: true, duplicate: true, jobId: settledJobs.get(queueJobId) })
        return
      }
      const outcome = {
        status,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(detail === undefined ? {} : { detail }),
        ...(summary === undefined ? {} : { result: summary }),
      }
      const existing = activeJobs.get(queueJobId)
      if (existing !== undefined) {
        if (existing.sessionId !== sessionId) throw new BridgeHttpError(403, 'queueJobId belongs to another session', 'forbidden')
        existing.settled = true
        activeJobs.delete(queueJobId)
        rememberSettled(queueJobId, existing.jobId)
        existing.settle(outcome)
        respond(response, 200, { ok: true, jobId: existing.jobId })
        return
      }
      // Recovery path: Host restarted between /start and /finish. Resume owner and
      // register+settle one job so tool-jobs still delivers the completion wake-up.
      if (isArchived(ctx, sessionId)) throw new BridgeHttpError(410, 'target session is archived', 'archived')
      const owner = await resolveTargetAgent(ctx, sessionId)
      if (ctx.agents.get(sessionId) !== owner) throw new BridgeHttpError(409, 'target session stopped before job finish', 'stopped')
      const recoveredJobId = ctx.jobs.start({
        kind: 'launcher',
        label,
        owner: owner.id,
        ...(logPath === undefined ? {} : { output: [createLogFileSource(logPath)] }),
        run() {
          return { done: Promise.resolve(outcome), cancel() {} }
        },
      })
      rememberSettled(queueJobId, String(recoveredJobId))
      respond(response, 200, { ok: true, recovered: true, jobId: String(recoveredJobId) })
    } catch (error) {
      if (error instanceof BridgeHttpError) {
        respond(response, error.status, { ok: false, reason: error.reason, error: error.message })
        return
      }
      const mapped = mapJobError(error)
      if (mapped !== undefined) {
        respond(response, mapped.status, { ok: false, reason: mapped.reason, error: mapped.message })
        return
      }
      ctx.logger.warn(`launcher-bridge: finish failed: ${String(error?.message ?? error)}`)
      respond(response, 503, { ok: false, reason: 'unavailable', error: 'launcher job finish unavailable' })
    }
  }

  const healthHandler = (request, response) => {
    const remote = request.socket?.remoteAddress ?? ''
    if (!LOOPBACK.has(remote)) {
      respond(response, 403, { ok: false, reason: 'forbidden', error: 'loopback only' })
      return
    }
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET')
      respond(response, 405, { ok: false, reason: 'method', error: 'method not allowed' })
      return
    }
    respond(response, 200, { ok: true, activeJobs: activeJobs.size })
  }

  const auth = 'anonymous'
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${config.path}/start`, auth, handler: startHandler }), `launcher-bridge: ${config.path}/start`)
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${config.path}/finish`, auth, handler: finishHandler }), `launcher-bridge: ${config.path}/finish`)
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${config.path}/health`, auth, handler: healthHandler }), `launcher-bridge: ${config.path}/health`)
}
