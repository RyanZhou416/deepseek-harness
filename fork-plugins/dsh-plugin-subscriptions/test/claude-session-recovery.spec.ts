import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeSessionRecovery } from '../src/providers/claude-session-recovery.js'

test('recovery arms one session, records its boundary, and survives a restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-claude-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'claude-session-recovery.json')
  const recovery = new ClaudeSessionRecovery(path)

  assert.deepEqual(recovery.state('session-a'), { armed: false })
  recovery.arm('session-a')
  assert.deepEqual(recovery.state('session-a'), { armed: true })

  recovery.complete('session-a', '{{message:12}}')
  assert.deepEqual(recovery.state('session-a'), { armed: false, boundary: '{{message:12}}' })
  assert.deepEqual(recovery.state('session-b'), { armed: false })

  const reloaded = new ClaudeSessionRecovery(path)
  assert.deepEqual(reloaded.state('session-a'), { armed: false, boundary: '{{message:12}}' })
  const persisted = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(persisted.version, 1)
  assert.equal(persisted.sessions['session-a'].boundary, '{{message:12}}')
  assert.equal(persisted.sessions['session-a'].armed, false)
})

test('a later arm keeps the recorded boundary until the next completion', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-claude-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'claude-session-recovery.json')
  const recovery = new ClaudeSessionRecovery(path)
  recovery.complete('session-a', '{{message:3}}')
  recovery.arm('session-a')
  assert.deepEqual(recovery.state('session-a'), { armed: true, boundary: '{{message:3}}' })
  recovery.complete('session-a', '{{message:9}}')
  assert.deepEqual(recovery.state('session-a'), { armed: false, boundary: '{{message:9}}' })
})

test('a malformed state file fails loud instead of dropping the recovery silently', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-claude-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'claude-session-recovery.json')
  await writeFile(path, JSON.stringify({ version: 2, sessions: {} }), 'utf8')
  assert.throws(() => new ClaudeSessionRecovery(path), /version 2 is not supported/)
})
