import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { apply as applyShellEnv } from '@deepseek-ai/dsh-shell-env'
import * as launcherBridge from '../src/index.js'

function createFakeJobs(onSettled) {
  const jobs = new Map()
  let seq = 0
  return {
    jobs,
    start(spec) {
      seq += 1
      const id = `${spec.kind}-${seq}`
      const record = { id, spec, status: 'running', outcome: null, chunks: [], hooks: null }
      const handle = {
        append(text) { record.chunks.push(text) },
        setProgress() {},
      }
      const hooks = spec.start(handle)
      record.hooks = hooks
      jobs.set(id, record)
      void hooks.done.then((outcome) => {
        if (spec.sources) {
          for (const src of spec.sources) {
            const read = src.read(0)
            if (read.text) record.chunks.push(read.text)
            record.spillPath = read.spillPath
          }
        }
        record.status = outcome.status
        record.outcome = outcome
        onSettled?.(record)
      })
      return id
    },
    kill(id, reason) {
      const record = jobs.get(id)
      record?.hooks?.cancel?.(reason)
    },
  }
}

async function bootBridge(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-launcher-bridge-'))
  const secretFile = join(dir, 'secret')
  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  applyShellEnv(ctx, { dshHome: dir })
  const liveAgents = new Map()
  const settled = []
  const archivedSessionIds = options.archived ?? []
  const fakeJobs = createFakeJobs((rec) => { settled.push(rec) })

  ctx.provide('agents', {
    get(id) { return liveAgents.get(id) },
  })
  ctx.provide('sessionController', {
    async resolveAgent(id) {
      if (options.missing?.includes(id)) {
        return { error: { code: 'session/not-found', message: `missing ${id}` } }
      }
      const agent = {
        id,
        status: 'idle',
        session: { header: { id } },
        woken: false,
        followup() { this.woken = true },
      }
      liveAgents.set(id, agent)
      return { agent }
    },
  })
  ctx.provide('jobs', fakeJobs)
  ctx.provide('workspaceRegistry', { archivedSessionIds })
  await ctx.plugin(launcherBridge, { path: '/api/launcher-jobs', secretFile, ...options.config })
  return {
    dir,
    ctx,
    secretFile,
    liveAgents,
    fakeJobs,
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
    assert.equal(started.jobId, 'launcher-1')
    // Cold session resumed silently without waking.
    assert.equal(h.liveAgents.get('sess-cold')?.woken, false)
    assert.equal(h.fakeJobs.jobs.get('launcher-1')?.status, 'running')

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
    assert.equal(dupStart.jobId, 'launcher-1')

    // Killing the DSH job forwards cancel to Launcher's loopback cancelUrl.
    h.fakeJobs.kill('launcher-1', 'user stopped')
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
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.settled.length, 1)
    assert.equal(h.settled[0].status, 'completed')
    assert.equal(h.settled[0].outcome.exitCode, 0)
    assert.equal(h.settled[0].outcome.result, 'Editor build succeeded in 12s')
    assert.equal(h.settled[0].spillPath, logPath)
    assert.match(h.settled[0].chunks.join(''), /BUILD SUCCEEDED/)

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
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.settled.length, 1)
    assert.equal(h.settled[0].outcome.result, 'All tests passed')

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
