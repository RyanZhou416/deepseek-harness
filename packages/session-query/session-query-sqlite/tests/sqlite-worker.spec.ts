import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SqliteSessionQueryEngine from '../src/index.ts'
import { SqliteSearchWorkerClient } from '../src/sqlite-worker-client.ts'

function userMessage(id: string, text: string) {
  return {
    id: brandString<MessageId>(id),
    role: 'user' as const,
    source: { kind: 'user' as const },
    content: [{ type: 'text' as const, text }],
  }
}

describe('SqliteSessionQueryEngine off-main-thread Worker', () => {
  let dir: string
  const contexts: Context[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-sqlite-worker-'))
  })

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    await rm(dir, { recursive: true, force: true })
  })

  it('runs file-backed FTS5 indexing and MATCH search inside the dedicated SQLite worker', async () => {
    const dbPath = join(dir, 'search.sqlite')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore).await()
    await ctx.plugin(MemorySessionDataService).await()
    await ctx.plugin(SessionProjectionRegistry).await()
    await ctx.plugin(SqliteSessionQueryEngine, { path: dbPath, openAt: 'first-search' }).await()

    const s1 = await createLiveSession(ctx, { id: brandString<SessionId>('worker-s1') })
    const s2 = await createLiveSession(ctx, { id: brandString<SessionId>('worker-s2') })
    for (let i = 0; i < 40; i += 1) {
      s1.append(
        'user/message',
        userMessage(`m1-${String(i)}`, `alpha filler entry ${String(i)} ${'lorem ipsum '.repeat(20)}`),
        { surfaceOp: 'append' },
      )
    }
    s2.append(
      'user/message',
      userMessage('m2-1', 'unique hyperdrive diagnostic needle in session two'),
      { surfaceOp: 'append' },
    )

    const h = monitorEventLoopDelay({ resolution: 1 })
    h.enable()
    const sessionsPage = await ctx.sessionQuery.searchSessions({ query: 'hyperdrive' })
    expect(sessionsPage.items).toHaveLength(1)
    expect(sessionsPage.items[0]?.header.id).toBe(s2.id)

    // Append incremental message and verify live-append path in worker.
    s2.append(
      'user/message',
      userMessage('m2-2', 'second hyperdrive follow-up message'),
      { surfaceOp: 'append' },
    )
    const eventsPage = await ctx.sessionQuery.searchEvents({ sessionId: s2.id, query: 'hyperdrive' })
    h.disable()
    expect(eventsPage.items).toHaveLength(2)
    expect(eventsPage.session.id).toBe(s2.id)
  })

  it('supports direct SqliteSearchWorkerClient lifecycle on :memory: and clean close', async () => {
    const client = new SqliteSearchWorkerClient()
    const opened = await client.open(':memory:', 'wal')
    expect(opened.globalGeneration).toBe(0)
    const state = await client.readIndexState()
    expect(state.persistedRows).toEqual([])
    expect(state.liveRows).toEqual([])
    await client.close()
  })
})
