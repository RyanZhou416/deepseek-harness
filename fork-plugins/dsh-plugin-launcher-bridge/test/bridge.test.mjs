import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { apply as applyShellEnv } from '@deepseek-ai/dsh-shell-env'
import * as launcherBridge from '../src/index.js'

async function bootBridge(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-launcher-bridge-'))
  const secretFile = join(dir, 'secret')
  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  applyShellEnv(ctx, { dshHome: dir })
  const liveAgents = new Map()
  const sessionEvents = []
  const settled = []
  const archivedSessionIds = options.archived ?? []

  function makeAgent(id) {
    return {
      id,
      status: 'idle',
      ctx,
      session: {
        header: { id },
        append(type, data) { sessionEvents.push({ sessionId: id, type, data }) },
      },
      woken: false,
      followup() { this.woken = true },
    }
  }

  ctx.provide('agents', {
    get(id) { return liveAgents.get(id) },
    withoutInitiator(fn) { return fn() },
  })
  await ctx.plugin(LocalJobRegistry, { pumpPollMs: 20 })
  ctx.jobs.attachController('test-controller')
  ctx.jobs.events.subscribe({ owners: 'all' }, (event) => {
    if (event.type === 'settled') settled.push(event)
  })
  ctx.provide('sessionController', {
    async resolveAgent(id) {
      if (options.missing?.includes(id)) {
        return { error: { code: 'session/not-found', message: `missing ${id}` } }
      }
      const agent = makeAgent(id)
      liveAgents.set(id, agent)
      return { agent }
    },
  })
  ctx.provide('workspaceRegistry', { archivedSessionIds })
  await ctx.plugin(launcherBridge, { path: '/api/launcher-jobs', secretFile, ...options.config })
  return {
    dir,
    ctx,
    secretFile,
    liveAgents,
    sessionEvents,
    settled,
    origin: ctx.webServer.getOrigin(),
    async cleanup() {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('shellEnv mints verifiable ticket bound to executing agent session and rejects tampering or expiry', async () => {
  const h = await bootBridge()
  try {
    const agent = { id: 'sess-alpha', status: 'running', session: { header: { id: 'sess-alpha' } } }
    h.liveAgents.set('sess-alpha', agent)
    const env = h.ctx.shellEnv.collect({ agent })
    assert.equal(env.DSH_LAUNCHER_CALLBACK_URL, `${h.origin}/api/launcher-jobs`)
    assert.ok(env.DSH_LAUNCHER_SESSION_TICKET.startsWith('v1.'))

    // Tampered ticket is rejected with 401.
    const tampered = `${env.DSH_LAUNCHER_SESSION_TICKET.slice(0, -1)}X`
    const badRes = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: tampered, queueJobId: 'q1', label: 'bad' }),
    })
    assert.equal(badRes.status, 401)

    // Expired ticket is rejected.
    const secret = Buffer.from('a'.repeat(64), 'hex')
    const expired = launcherBridge.mintSessionTicket('sess-alpha', secret, 1000, 500)
    assert.throws(() => launcherBridge.verifySessionTicket(expired, secret, 2000), /expired/)
  } finally {
    await h.cleanup()
  }
})

test('/start resumes cold session without waking it, tails logPath, forwards cancel, and /finish settles idempotently', async () => {
  const h = await bootBridge()
  const cancelReceived = []
  const cancelServer = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      cancelReceived.push({
        token: req.headers['x-launcher-cancel-token'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise(resolve => cancelServer.listen(0, '127.0.0.1', resolve))
  const cancelPort = cancelServer.address().port

  try {
    const coldAgentForMint = { id: 'sess-cold', status: 'idle', session: { header: { id: 'sess-cold' } } }
    const env = h.ctx.shellEnv.collect({ agent: coldAgentForMint })
    const logPath = join(h.dir, 'build.log')
    writeFileSync(logPath, 'compiling...\n', 'utf8')

    // Session is NOT live yet when /start arrives.
    assert.equal(h.liveAgents.has('sess-cold'), false)
    const startRes = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-build-1',
        label: 'build Editor',
        logPath,
        cancelUrl: `http://127.0.0.1:${cancelPort}/cancel`,
        cancelToken: 'cancel-secret-123',
      }),
    })
    assert.equal(startRes.status, 200)
    const started = await startRes.json()
    assert.equal(started.ok, true)
    assert.match(started.jobId, /^launcher-[0-9a-f]{16}$/)
    // Cold session resumed silently without waking.
    assert.equal(h.liveAgents.get('sess-cold')?.woken, false)
    assert.equal(h.ctx.jobs.get(started.jobId, 'sess-cold').status, 'running')

    // Duplicate /start is idempotent.
    const dupStart = await (await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-build-1',
        label: 'build Editor',
      }),
    })).json()
    assert.equal(dupStart.duplicate, true)
    assert.equal(dupStart.jobId, started.jobId)

    // Killing the DSH job forwards cancel to Launcher's loopback cancelUrl.
    assert.equal(h.ctx.jobs.kill(started.jobId, 'sess-cold', 'user stopped'), 'requested')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(cancelReceived.length, 1)
    assert.equal(cancelReceived[0].token, 'cancel-secret-123')
    assert.equal(cancelReceived[0].body.queueJobId, 'q-build-1')

    // Non-loopback cancelUrl is rejected to prevent SSRF.
    const ssrfRes = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-ssrf',
        label: 'bad',
        cancelUrl: 'http://example.com/cancel',
      }),
    })
    assert.equal(ssrfRes.status, 400)

    // Append final output and send /finish -> settles job and drains log.
    appendFileSync(logPath, 'BUILD SUCCEEDED\n', 'utf8')
    const finishRes = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-build-1',
        status: 'completed',
        exitCode: 0,
        detail: 'exit code: 0',
        summary: 'Editor build succeeded in 12s',
      }),
    })
    assert.equal(finishRes.status, 200)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(h.settled.length, 1)
    assert.equal(h.settled[0].job.status, 'completed')
    assert.equal(h.settled[0].job.exitCode, 0)
    const read = h.ctx.jobs.read(started.jobId, 'sess-cold')
    assert.equal(read.result, 'Editor build succeeded in 12s')
    assert.deepEqual(read.job.output.spillPaths, [logPath])
    assert.match(read.chunks.map(c => c.text).join(''), /compiling\.\.\.[\s\S]*BUILD SUCCEEDED/)

    // Duplicate /finish is idempotent and does not settle a second job.
    const dupFinish = await (await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-build-1',
        status: 'completed',
        exitCode: 0,
      }),
    })).json()
    assert.equal(dupFinish.duplicate, true)
    assert.equal(h.settled.length, 1)
  } finally {
    cancelServer.close()
    await h.cleanup()
  }
})

test('/finish recovers across a Host restart using the persisted secretFile and refuses archived sessions', async () => {
  const h = await bootBridge({ archived: ['sess-archived'] })
  try {
    const agent = { id: 'sess-restart', status: 'idle', session: { header: { id: 'sess-restart' } } }
    const env = h.ctx.shellEnv.collect({ agent })
    // Send /finish directly without a prior /start (simulating Host restart mid-run).
    const res = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/finish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-after-restart',
        label: 'test quick',
        status: 'completed',
        exitCode: 0,
        summary: 'All tests passed',
      }),
    })
    assert.equal(res.status, 200)
    const payload = await res.json()
    assert.equal(payload.recovered, true)
    assert.match(payload.jobId, /^launcher-[0-9a-f]{16}$/)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(h.settled.length, 1)
    const recoveredRead = h.ctx.jobs.read(payload.jobId, 'sess-restart')
    assert.equal(recoveredRead.result, 'All tests passed')
    assert.equal(recoveredRead.job.status, 'completed')

    // Archived session is refused with 410.
    const archivedEnv = h.ctx.shellEnv.collect({
      agent: { id: 'sess-archived', status: 'idle', session: { header: { id: 'sess-archived' } } },
    })
    const archRes = await fetch(`${archivedEnv.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: archivedEnv.DSH_LAUNCHER_SESSION_TICKET, queueJobId: 'q-arch', label: 'arch' }),
    })
    assert.equal(archRes.status, 410)

    // Health check reports 0 active jobs.
    const health = await (await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/health`)).json()
    assert.deepEqual(health, { ok: true, activeJobs: 0 })
  } finally {
    await h.cleanup()
  }
})

test('unreachable cancelUrl falls back to local killed settlement so owner teardown never hangs', async () => {
  const h = await bootBridge()
  try {
    const agent = { id: 'sess-cancel', status: 'idle', session: { header: { id: 'sess-cancel' } } }
    const env = h.ctx.shellEnv.collect({ agent })
    const startRes = await fetch(`${env.DSH_LAUNCHER_CALLBACK_URL}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ticket: env.DSH_LAUNCHER_SESSION_TICKET,
        queueJobId: 'q-cancel-fallback',
        label: 'build cancel fallback',
        cancelUrl: 'http://127.0.0.1:1/cancel',
        cancelToken: 'dead-token',
      }),
    })
    assert.equal(startRes.status, 200)
    const started = await startRes.json()
    assert.equal(h.ctx.jobs.kill(started.jobId, 'sess-cancel', 'user cancelled'), 'requested')
    const settledView = await h.ctx.jobs.wait(started.jobId, 3000, 'sess-cancel')
    assert.equal(settledView.status, 'killed')
    assert.match(settledView.detail ?? '', /user cancelled/)
    assert.ok(h.sessionEvents.some(e => e.type === 'job/registered' && e.data.jobId === started.jobId))
    assert.ok(h.sessionEvents.some(e => e.type === 'job/settled' && e.data.jobId === started.jobId))
  } finally {
    await h.cleanup()
  }
})
