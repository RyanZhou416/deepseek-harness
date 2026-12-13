/**
 * Backwards history paging through the real JSONL generation index.
 *
 * These cases mount the actual persistence backend and query engine, so the
 * window a page is served from is the durable sidecar window rather than a
 * test double: every assertion compares that window against the complete read
 * of the same generation.
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  createLiveSession,
  createUnpublishedSession,
  MemorySessionDataService,
  prepareStoredSession,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  interruptedTurnClosers,
  resumeWindowFloor,
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionStoredStateRows } from '@deepseek-ai/dsh-session-data'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { logPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { windowIndexPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/window-index.ts'
import type { SessionWindowRead } from '@deepseek-ai/dsh-session-query'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { SessionHistoryController } from './history-test-controller.ts'
import type {
  SessionFollowFrame,
  SessionFollowRequest,
  SessionHistoryRecord,
  SessionPage,
  SessionPageRequest,
} from '../src/types.ts'
import { installSessionReadTestServices } from './test-remote.ts'

const STORED = SessionId('history-paging-stored')
const LIVE = SessionId('history-paging-live')

/** In-memory data provider that exposes the state seeding a stored window open performs. */
class WindowStateSessionData extends MemorySessionDataService {
  /**
   * Install the states of one hand-built window data from checkpoint rows, as
   * the persisted provider does when it opens a stored window.
   * @param data - window data whose states are seeded.
   * @param rows - checkpoint rows of the same generation.
   */
  seedFromCheckpoint(data: SessionData, rows: SessionStoredStateRows): void {
    this.states.restoreFromCheckpoint(data, rows)
  }
}

function header(id: SessionId): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false, cwd: '/workspace' }
}

/** Append Turns of append-origin messages to a live Session. */
function appendConversation(session: Session, turns = 3, padding = 0): SessionEvent[] {
  const filler = 'x'.repeat(padding)
  const events: SessionEvent[] = []
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push(session.append('turn/start', { turn }))
    events.push(session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `question ${turn}${filler}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }))
    events.push(session.append('step/start', { turn, step: 1 }))
    events.push(session.append('assistant/message', {
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `answer ${turn}${filler}` }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      }),
      stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: [`answer ${turn}`] }],
    }, { surfaceOp: 'append' }))
    events.push(session.append('step/end', { turn, step: 1 }))
    events.push(session.append('turn/end', { turn, reason: { kind: 'completed' } }))
  }
  return events
}

/**
 * Append one Turn whose writer stopped mid-step, with its `turn/start` far above
 * the tail. Filler Steps keep the stored log's latest Turn boundary far from the
 * cut without adding counted messages or surface events.
 */
function appendOpenTurn(session: Session, turn: number, fillerSteps = 200): SessionEvent[] {
  const events: SessionEvent[] = []
  events.push(session.append('turn/start', { turn }))
  events.push(session.append('step/start', { turn, step: 1 }))
  events.push(session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `question ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' }))
  events.push(session.append('step/end', { turn, step: 1 }))
  for (let step = 2; step <= fillerSteps; step += 1) {
    events.push(session.append('step/start', { turn, step }))
    events.push(session.append('step/end', { turn, step }))
  }
  events.push(session.append('step/start', { turn, step: fillerSteps + 1 }))
  events.push(session.append('assistant/message', {
    turn,
    step: fillerSteps + 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: ToolCallId('open-call'), name: 'bash', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' }))
  events.push(session.append('tool/call', {
    turn, step: fillerSteps + 1, callId: ToolCallId('open-call'), name: 'bash', arguments: '{}',
  }))
  return events
}

interface RealBackend {
  readonly ctx: Context
  readonly history: SessionHistoryController
  /** Complete durable log as stored, in seq order. */
  readonly events: readonly SessionEvent[]
  /** Current-generation path of the stored Session. */
  readonly generationPath: string
}

interface BackendOptions {
  readonly compression?: 'none' | 'zstd'
  /** Append batch size; small batches give a compressed log several physical frames. */
  readonly batchSize?: number
  /** Stored conversation length in Turns (six events each). */
  readonly turns?: number
  /** Pad every message text with this many ASCII bytes, making one event large. */
  readonly padding?: number
  /** End the stored log inside a Turn whose start sits far from the tail. */
  readonly openTurn?: boolean
  /** Store a fork-inherited generation, which the backend refuses to window. */
  readonly seeded?: boolean
  /** Leave the real few-KB artifact size so the small-source bypass applies. */
  readonly realSize?: boolean
}

/**
 * Size the fixture reports above the history controller's small-source
 * threshold. These generations are only a few KB on disk, which would send
 * every windowed case to the complete read instead of the durable index.
 */
const LARGE_STORED_SOURCE_BYTES = 3 * 1024 * 1024

/** Report the stored artifact large enough that the window path stays engaged. */
function reportLargeStoredSource(backend: RealBackend): void {
  const stat = backend.ctx.sessionPersistence.stat.bind(backend.ctx.sessionPersistence)
  vi.spyOn(backend.ctx.sessionPersistence, 'stat').mockImplementation(async (id, options) => {
    const snapshot = await stat(id, options)
    return snapshot === undefined ? undefined : { ...snapshot, sizeBytes: LARGE_STORED_SOURCE_BYTES }
  })
}

async function realBackend(options: BackendOptions = {}): Promise<RealBackend> {
  const compression = options.compression ?? 'zstd'
  const root = await mkdtemp(join(tmpdir(), 'dsh-history-paging-'))
  const logs = join(root, 'logs')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SessionStore)
  installSessionReadTestServices(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: logs, compression })
  // A live Session supplies valid durable rows; the stored generation below is
  // a distinct Session so history must take the window path for it.
  const source = await createLiveSession(ctx, { id: LIVE, meta: { cwd: '/workspace' } })
  const sourceEvents = appendConversation(source, options.turns, options.padding)
  // Prepare, not create: the seeded fork must not be live when history reads it.
  let fork: Session | undefined
  if (options.seeded === true) {
    const memoryCtx = new Context()
    onTestFinished(() => memoryCtx.fiber.dispose())
    await memoryCtx.plugin(MemorySessionDataService)
    fork = await createUnpublishedSession(memoryCtx, {
      id: STORED,
      seed: source.snapshotEvents(),
      meta: { cwd: '/workspace', isSeeded: true },
      inheritedEventCount: source.seq,
    })
  }
  const openTurnEvents = options.openTurn === true ? appendOpenTurn(source, (options.turns ?? 3) + 1) : []
  const events = fork?.snapshotEvents() ?? [...sourceEvents, ...openTurnEvents]
  const handle = await ctx.sessionPersistence.create(fork?.header ?? header(STORED), fork === undefined
    ? {}
    : { inheritedEventCount: source.seq })
  try {
    const batch = options.batchSize ?? 4
    for (let index = 0; index < events.length; index += batch) {
      await handle.append(events.slice(index, index + batch))
    }
  } finally {
    await handle.close()
  }
  const history = new SessionHistoryController(ctx, (observation) => { observation[Symbol.dispose]() })
  const backend: RealBackend = {
    ctx,
    history,
    events,
    generationPath: logPath(logs, '/workspace', STORED, compression),
  }
  if (options.realSize !== true) reportLargeStoredSource(backend)
  return backend
}

async function loadPage(
  history: SessionHistoryController,
  request: Omit<SessionPageRequest, 'address'>,
  sessionId: SessionId = STORED,
): Promise<SessionPage> {
  return history.page(
    { address: { kind: 'session', sessionId }, ...request },
    new AbortController().signal,
  )
}

async function openSnapshot(
  history: SessionHistoryController,
  request: Pick<SessionFollowRequest, 'maxMessages' | 'turnWindow'> = {},
  sessionId: SessionId = STORED,
): Promise<Extract<SessionFollowFrame, { readonly type: 'snapshot' }>> {
  const abort = new AbortController()
  const iterator = history.follow(
    { address: { kind: 'session', sessionId }, ...request },
    abort.signal,
  )[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done || first.value.type !== 'snapshot') throw new Error('expected one opening snapshot')
    return first.value
  } finally {
    abort.abort()
    await iterator.return?.()
  }
}

function pageSeqs(page: SessionPage): number[] {
  return page.records.map(record => record.event.seq)
}

interface PageRequest {
  readonly throughSeq: number
  readonly beforeSeq: number
  readonly maxMessages: number
}

/**
 * Walk backwards from an opened window exactly as the client's loadOlder does:
 * the inclusive `throughSeq` stays at the opening cursor while `beforeSeq`
 * moves down to the window's first event.
 */
async function loadOlderWalk(
  history: SessionHistoryController,
  opening: Pick<SessionPage, 'records' | 'hasMore'> & { readonly cursor: number },
  maxMessages: number,
): Promise<{ readonly requests: readonly PageRequest[]; readonly pages: readonly SessionPage[] }> {
  const requests: PageRequest[] = []
  const pages: SessionPage[] = [{ records: opening.records, hasMore: opening.hasMore }]
  let beforeSeq = opening.records[0]?.event.seq
  while (pages[0]?.hasMore === true) {
    if (beforeSeq === undefined) throw new Error('a window reporting more history returned no records')
    const request = { throughSeq: opening.cursor, beforeSeq, maxMessages }
    const page = await loadPage(history, request)
    requests.push(request)
    pages.unshift(page)
    beforeSeq = page.records[0]?.event.seq
  }
  return { requests, pages }
}

describe('Session history paging through the real JSONL generation index', () => {
  it.each([
    { name: 'compressed multi-frame', compression: 'zstd' as const },
    { name: 'plaintext', compression: 'none' as const },
  ])('walks loadOlder over a $name generation equal to the complete source', async ({ compression }) => {
    const backend = await realBackend({ compression })
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const open = vi.spyOn(backend.ctx.sessionPersistence, 'open')

    // Without a projection checkpoint the opening still comes from the window,
    // so clear the full-read spy before the page walk.
    const opening = await openSnapshot(backend.history, { maxMessages: 2 })
    expect(pageSeqs(opening)).toEqual([13, 14, 15, 16, 17])
    expect(opening.hasMore).toBe(true)
    open.mockClear()

    const walk = await loadOlderWalk(backend.history, opening, 2)

    // Every older page was served by a backwards window read ending at that
    // page's own cut, so one page decodes one page; no handle-based full read
    // ran for any of them.
    expect(readWindow.mock.calls.slice(1).map(([, request]) => request?.beforeSeq))
      .toEqual(walk.requests.map(request => request.beforeSeq))
    expect(readWindow.mock.calls.slice(1).every(([, request]) => request?.maxEvents === 2_000)).toBe(true)
    expect(walk.requests.map(request => request.throughSeq)).toEqual(walk.requests.map(() => opening.cursor))
    expect(open).not.toHaveBeenCalled()
    // The walk is contiguous and covers the durable log exactly once. It stops
    // on the oldest page, which starts at zero and reports no more history.
    expect(walk.pages.flatMap(pageSeqs)).toEqual(backend.events.map(event => event.seq))
    expect(walk.pages[0]?.records[0]?.event.seq).toBe(0)
    expect(walk.pages[0]?.hasMore).toBe(false)
    expect(walk.pages.slice(1).every(page => page.hasMore)).toBe(true)

    // The first backwards read persisted the durable index beside the generation.
    const sidecar = JSON.parse(await readFile(windowIndexPath(backend.generationPath), 'utf8')) as {
      version: number
      source: { sizeBytes: number }
    }
    expect(sidecar.version).toBe(1)
    expect(sidecar.source.sizeBytes).toBe((await stat(backend.generationPath)).size)

    // The same cuts answered by the complete read produce identical pages.
    readWindow.mockResolvedValue(undefined)
    const complete: SessionPage[] = []
    for (const request of walk.requests) complete.unshift(await loadPage(backend.history, request))
    expect(complete).toEqual(walk.pages.slice(0, -1))
  })

  it('serves partial windows from inside a large compressed generation like the complete source', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    expect(backend.events.length).toBe(2_100)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const open = vi.spyOn(backend.ctx.sessionPersistence, 'open')
    const opening = await openSnapshot(backend.history, { maxMessages: 2 })
    open.mockClear()
    const tail = backend.events.length - 1
    // Cuts above the trailing 2,000-event bound start their index window inside
    // the generation instead of at its first row.
    const requests = [
      { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 2 },
      { throughSeq: tail, beforeSeq: 2_080, maxMessages: 2 },
      { throughSeq: tail, beforeSeq: 2_005, maxMessages: 2 },
      { throughSeq: tail, beforeSeq: 2_001, maxMessages: 2 },
    ]

    const windowed: SessionPage[] = []
    for (const request of requests) {
      const page = await loadPage(backend.history, request)
      expect(page.records.length).toBeGreaterThan(0)
      expect(page.hasMore).toBe(true)
      windowed.push(page)
    }

    expect(open).not.toHaveBeenCalled()
    expect(readWindow.mock.calls.slice(1).map(([, request]) => request?.beforeSeq))
      .toEqual(requests.map(request => request.beforeSeq))
    // The window ends at each requested cut, never at the opening cursor, so a
    // cut deep inside the generation reads only its own lookback.
    expect(readWindow.mock.calls.slice(1).every(([, request]) => request?.maxEvents === 2_000)).toBe(true)
    expect(pageSeqs(windowed[0] as SessionPage)).toEqual([2_095, 2_096, 2_097, 2_098, 2_099])

    readWindow.mockResolvedValue(undefined)
    const complete: SessionPage[] = []
    for (const request of requests) complete.push(await loadPage(backend.history, request))
    expect(complete).toEqual(windowed)
    expect(pageSeqs(opening)).toEqual([2_095, 2_096, 2_097, 2_098, 2_099])
  })

  it('honors the Turn alignment of a client loadOlder request against the index', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const request = {
      throughSeq: backend.events.length - 1,
      beforeSeq: backend.events.length,
      maxMessages: 50,
      turnWindow: { minMessages: 2, minTurns: 2 },
    }

    const page = await loadPage(backend.history, request)

    // The page aligns at the start of the second Turn below the cut.
    expect(pageSeqs(page)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect(page.hasMore).toBe(true)
    expect(readWindow).toHaveBeenCalledOnce()

    readWindow.mockResolvedValue(undefined)
    expect(await loadPage(backend.history, request)).toEqual(page)
  })

  it('serves the oldest page with hasMore false and the complete source agrees', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const request = { throughSeq: 3, beforeSeq: 4, maxMessages: 10 }

    const oldest = await loadPage(backend.history, request)

    expect(pageSeqs(oldest)).toEqual([0, 1, 2, 3])
    expect(oldest.hasMore).toBe(false)
    expect(readWindow).toHaveBeenCalledExactlyOnceWith(STORED, expect.objectContaining({ beforeSeq: 4 }))

    readWindow.mockResolvedValue(undefined)
    expect(await loadPage(backend.history, request)).toEqual(oldest)
  })

  it('rejects a cut past the stored cursor as the complete source does', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const past = backend.events.length + 10
    const request = { throughSeq: past, beforeSeq: past + 1 }

    await expect(loadPage(backend.history, request)).rejects.toThrow(/exceeds/)

    readWindow.mockResolvedValue(undefined)
    await expect(loadPage(backend.history, request)).rejects.toThrow(/exceeds/)
  })

  it('keeps the exact gap-repair source path when the request carries no cut', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const observe = vi.spyOn(backend.ctx.sessionQuery, 'observeSession')
    const throughSeq = backend.events.length - 1

    const repaired = await loadPage(backend.history, { throughSeq, maxMessages: 3 })

    expect(readWindow).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledOnce()
    expect(pageSeqs(repaired)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect(repaired.hasMore).toBe(true)

    // The equivalent backwards window covers the same cut; only that request reads the index.
    const windowed = await loadPage(backend.history, { throughSeq, beforeSeq: throughSeq + 1, maxMessages: 3 })
    expect(windowed).toEqual(repaired)
    expect(readWindow).toHaveBeenCalledOnce()
    expect(observe).toHaveBeenCalledOnce()
  })

  it('keeps the live-session source path even when a window capability is mounted', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const throughSeq = backend.events.length - 1
    const request = { throughSeq, beforeSeq: throughSeq + 1, maxMessages: 2 }

    const live = await loadPage(backend.history, request, LIVE)

    expect(readWindow).not.toHaveBeenCalled()
    expect(pageSeqs(live)).toEqual([13, 14, 15, 16, 17])
    expect(live.hasMore).toBe(true)

    // The stored generation's identical rows answer the same cut identically.
    expect(await loadPage(backend.history, request)).toEqual(live)
    expect(readWindow).toHaveBeenCalledOnce()
  })

  it('skips the stored window for a small artifact and reads the complete source', async () => {
    const backend = await realBackend({ realSize: true })
    const stored = await backend.ctx.sessionPersistence.stat(STORED)
    // The real artifact is far below the documented 2 MiB bypass threshold.
    expect(stored?.sizeBytes).toBeLessThan(2 * 1024 * 1024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const open = vi.spyOn(backend.ctx.sessionPersistence, 'open')
    const tail = backend.events.length - 1
    const request = { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 2 }

    const page = await loadPage(backend.history, request)
    const frame = await openSnapshot(backend.history, { maxMessages: 2 })

    expect(pageSeqs(page)).toEqual([13, 14, 15, 16, 17])
    expect(page.hasMore).toBe(true)
    expect(frame.cursor).toBe(tail)
    expect(readWindow).not.toHaveBeenCalled()
    // The complete read runs through the handle-based observation path.
    expect(open).toHaveBeenCalled()
  })

  it('opens from the real window without a projection baseline and keeps pages windowed', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const observe = vi.spyOn(backend.ctx.sessionQuery, 'observeSession')

    const frame = await openSnapshot(backend.history)

    // The tail window answers the opening; the absent checkpoint is not
    // replaced with an empty exact cut, so the frame carries no block.
    expect(readWindow).toHaveBeenCalledOnce()
    expect(readWindow.mock.calls[0]?.[1]).not.toHaveProperty('beforeSeq')
    expect(observe).not.toHaveBeenCalled()
    expect(frame.records.map(record => record.event.seq)).toEqual(backend.events.map(event => event.seq))
    expect(frame.cursor).toBe(backend.events.length - 1)
    expect(frame.hasMore).toBe(false)
    expect(frame.projections).toBeUndefined()

    // Pages carry no projection block, so the index still serves them.
    const page = await loadPage(backend.history, {
      throughSeq: backend.events.length - 1,
      beforeSeq: backend.events.length,
      maxMessages: 2,
    })
    expect(pageSeqs(page)).toEqual([13, 14, 15, 16, 17])
    expect(observe).not.toHaveBeenCalled()
  })
})

describe('Session history page byte budget', () => {
  /** Serialized bytes of the page records, the unit the byte budget counts. */
  function serializedBytes(records: readonly SessionHistoryRecord[]): number {
    return records.reduce((total, record) => total + Buffer.byteLength(JSON.stringify(record), 'utf8'), 0)
  }

  /** Serialized bytes of one durable event in a page record. */
  function eventBytes(event: SessionEvent): number {
    return Buffer.byteLength(JSON.stringify({ type: 'event', event }), 'utf8')
  }

  /** Serialized bytes of the durable events from `seq` through the end of the fixture log. */
  function bytesFrom(events: readonly SessionEvent[], seq: number): number {
    return events
      .filter(event => event.seq >= seq)
      .reduce((total, event) => total + eventBytes(event), 0)
  }

  /** A history controller over the same backend with one configured page budget. */
  function budgetedHistory(backend: RealBackend, maxPageBytes: number, windowFirstEvents?: number): SessionHistoryController {
    return new SessionHistoryController(
      backend.ctx,
      (observation) => { observation[Symbol.dispose]() },
      undefined,
      maxPageBytes,
      windowFirstEvents,
    )
  }

  // The fixture's last turn: turn/start 12, user 13, step/start 14, assistant 15, step/end 16, turn/end 17.
  const LAST_USER = 13
  const LAST_ASSISTANT = 15

  it('stops a live page at the oldest message group that fits the budget', async () => {
    const backend = await realBackend()
    const budget = bytesFrom(backend.events, LAST_USER)
    const history = budgetedHistory(backend, budget)
    const tail = backend.events.length - 1

    const page = await loadPage(history, {
      throughSeq: tail,
      beforeSeq: tail + 1,
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
    }, LIVE)

    expect(pageSeqs(page)).toEqual([13, 14, 15, 16, 17])
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(budget)
    expect(page.hasMore).toBe(true)
    // The page tail stays the caller's cut.
    expect(page.records.at(-1)?.event.seq).toBe(tail)
  })

  it('drops one older message group when one byte less would exceed the budget', async () => {
    const backend = await realBackend()
    const budget = bytesFrom(backend.events, LAST_USER) - 1
    const history = budgetedHistory(backend, budget)
    const tail = backend.events.length - 1

    const page = await loadPage(history, { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }, LIVE)

    // The budget overrides the uncapped message window and keeps the newest group.
    expect(pageSeqs(page)).toEqual([15, 16, 17])
    expect(page.records[0]?.event.seq).toBe(LAST_ASSISTANT)
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(budget)
    expect(page.hasMore).toBe(true)
  })

  it('keeps the newest oversized message so a page always makes progress', async () => {
    const backend = await realBackend()
    const history = budgetedHistory(backend, 1)
    const tail = backend.events.length - 1

    const page = await loadPage(history, { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }, LIVE)

    expect(pageSeqs(page)).toEqual([15, 16, 17])
    // Best effort: the one retained message group alone exceeds the budget.
    expect(serializedBytes(page.records)).toBeGreaterThan(1)
    expect(page.hasMore).toBe(true)
    expect(page.records.at(-1)?.event.seq).toBe(tail)
  })

  it('applies the budget to the stored-window page path', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const budget = bytesFrom(backend.events, LAST_USER)
    const history = budgetedHistory(backend, budget)
    const tail = backend.events.length - 1

    const page = await loadPage(history, { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 })

    expect(readWindow).toHaveBeenCalledOnce()
    expect(pageSeqs(page)).toEqual([13, 14, 15, 16, 17])
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(budget)
    expect(page.hasMore).toBe(true)
  })

  it('applies the budget to live and stored follow openings', async () => {
    const backend = await realBackend()
    const observe = vi.spyOn(backend.ctx.sessionQuery, 'observeSession')
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const budget = bytesFrom(backend.events, LAST_USER)
    const history = budgetedHistory(backend, budget)
    const tail = backend.events.length - 1

    const live = await openSnapshot(history, { maxMessages: 500 }, LIVE)
    expect(observe).toHaveBeenCalled()
    expect(readWindow).not.toHaveBeenCalled()
    expect(live.records.map(record => record.event.seq)).toEqual([13, 14, 15, 16, 17])
    expect(serializedBytes(live.records)).toBeLessThanOrEqual(budget)
    expect(live.cursor).toBe(tail)
    expect(live.hasMore).toBe(true)

    observe.mockClear()
    const stored = await openSnapshot(history, { maxMessages: 500 })
    expect(observe).not.toHaveBeenCalled()
    expect(readWindow).toHaveBeenCalledOnce()
    expect(stored.records).toEqual(live.records)
    expect(stored.cursor).toBe(live.cursor)
    expect(stored.hasMore).toBe(live.hasMore)
  })

  it('keeps a page whose whole content fits a finite budget and leaves the uncapped default untouched', async () => {
    const backend = await realBackend()
    const tail = backend.events.length - 1
    const request = { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }

    const capped = await loadPage(budgetedHistory(backend, 1_000_000), request, LIVE)
    const uncapped = await loadPage(backend.history, request, LIVE)

    // A page that fits is not shortened to its oldest message group.
    expect(pageSeqs(capped)).toEqual(backend.events.map(event => event.seq))
    expect(capped.hasMore).toBe(false)
    expect(uncapped).toEqual(capped)
  })

  it('decodes the first window bound when the trailing records exhaust the budget', async () => {
    // Fifty Turns of 4 KiB messages: 256 events carry far more than 64 KiB, so
    // the budget, not the 500-message alignment, decides the page.
    const backend = await realBackend({ turns: 50, padding: 4_096 })
    expect(backend.events.length).toBe(300)
    const budget = 64 * 1024
    const history = budgetedHistory(backend, budget)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const tail = backend.events.length - 1
    const request = { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }

    const page = await loadPage(history, request)

    // One read of the first bound; the alignment bound is never decoded.
    expect(readWindow).toHaveBeenCalledOnce()
    expect(readWindow.mock.calls[0]?.[1]).toMatchObject({ beforeSeq: tail + 1, maxEvents: 256 })
    expect(page.records.at(-1)?.event.seq).toBe(tail)
    expect(page.records[0]?.event.seq).toBeGreaterThan(tail - 256)
    expect(page.hasMore).toBe(true)
    expect(page.records.length).toBeLessThan(256)
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(budget)

    // The complete read trims the same tail to the same page.
    expect(page).toEqual(await loadPage(history, request, LIVE))

    readWindow.mockClear()
    const frame = await openSnapshot(history, { maxMessages: 500 })
    const live = await openSnapshot(history, { maxMessages: 500 }, LIVE)
    expect(readWindow).toHaveBeenCalledOnce()
    expect(readWindow.mock.calls[0]?.[1]).toMatchObject({ maxEvents: 256 })
    expect(frame.cursor).toBe(tail)
    expect(frame.records).toEqual(live.records)
    expect(frame.hasMore).toBe(live.hasMore)
  })

  it('grows a backwards window until the message alignment resolves', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    expect(backend.events.length).toBe(2_100)
    const history = budgetedHistory(backend, 4 * 1024 * 1024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const tail = backend.events.length - 1
    const request = { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }

    const page = await loadPage(history, request)

    // The first two windows hold fewer than 500 counted messages; the third is
    // the alignment bound, and its page fits the byte budget untouched.
    expect(readWindow.mock.calls.map(([, read]) => read?.maxEvents)).toEqual([256, 1_024, 2_000])
    expect(page.records.at(-1)?.event.seq).toBe(tail)
    expect(page.hasMore).toBe(true)
    expect(serializedBytes(page.records)).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(page).toEqual(await loadPage(history, request, LIVE))
  })

  it('grows a follow opening until the message alignment resolves', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    const history = budgetedHistory(backend, 4 * 1024 * 1024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')

    const frame = await openSnapshot(history, { maxMessages: 500 })
    const live = await openSnapshot(history, { maxMessages: 500 }, LIVE)

    expect(readWindow.mock.calls.map(([, read]) => read?.maxEvents)).toEqual([256, 1_024, 2_000])
    // Only the first read computes the checkpoint baseline; retries at the same cursor reuse it.
    expect(readWindow.mock.calls.map(([, read]) => read?.projections)).toEqual([undefined, false, false])
    expect(frame.cursor).toBe(backend.events.length - 1)
    expect(frame.records).toEqual(live.records)
    expect(frame.cursor).toBe(live.cursor)
    expect(frame.hasMore).toBe(live.hasMore)
  })

  it('serves a stored generation that fits the window from one first-bound read', async () => {
    const backend = await realBackend()
    const history = budgetedHistory(backend, 2 * 1024 * 1024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const tail = backend.events.length - 1
    const request = { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 }

    const page = await loadPage(history, request)

    // The window reaches seq 0 before the alignment bound, so one read starts
    // and ends the page and reports no older history.
    expect(readWindow).toHaveBeenCalledOnce()
    expect(readWindow.mock.calls[0]?.[1]).toMatchObject({ maxEvents: 256 })
    expect(page.records[0]?.event.seq).toBe(0)
    expect(page.hasMore).toBe(false)
    expect(page).toEqual(await loadPage(history, request, LIVE))
  })

  it('activates a window-first opening in the background only after delivering it and only while it is followed', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    const activate = vi.fn()
    const promote = vi.fn()
    const history = new SessionHistoryController(backend.ctx, promote, undefined, 4 * 1024 * 1024, undefined, activate)
    const follow = (activateRequested: boolean) => {
      const abort = new AbortController()
      const iterator = history.follow(
        { address: { kind: 'session', sessionId: STORED }, ...activateRequested ? { activate: true } : {} },
        abort.signal,
      )[Symbol.asyncIterator]()
      return { abort, iterator }
    }

    const requested = follow(true)
    expect(await requested.iterator.next()).toMatchObject({ value: { type: 'snapshot' } })
    expect(activate).not.toHaveBeenCalled()
    const pending = requested.iterator.next()
    await vi.waitFor(() => { expect(activate).toHaveBeenCalledExactlyOnceWith(STORED, expect.any(AbortSignal)) })
    requested.abort.abort()
    await pending

    for (const [activateRequested, leaveFirst] of [[false, false], [true, true]] as const) {
      const other = follow(activateRequested)
      expect(await other.iterator.next()).toMatchObject({ value: { type: 'snapshot' } })
      if (leaveFirst) other.abort.abort()
      const next = other.iterator.next()
      if (!leaveFirst) other.abort.abort()
      await next
    }
    expect(activate).toHaveBeenCalledOnce()
    expect(promote).not.toHaveBeenCalled()
  })
  it('starts a follow opening at the configured first window bound', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    const history = budgetedHistory(backend, 4 * 1024 * 1024, 1_024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')

    const frame = await openSnapshot(history, { maxMessages: 500 })

    // The default first bound needs a second read of the same tail here.
    expect(readWindow.mock.calls.map(([, read]) => read?.maxEvents)).toEqual([1_024, 2_000])
    expect(frame.cursor).toBe(backend.events.length - 1)
  })
  it('reads the baseline again when the log grows between window reads', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    const history = budgetedHistory(backend, 4 * 1024 * 1024)
    const read = backend.ctx.sessionQuery.readWindow.bind(backend.ctx.sessionQuery)
    const baseline: NonNullable<SessionWindowRead['projections']> = { asOfSeq: SessionSeq(1), values: {}, meta: {} }
    let calls = 0
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow').mockImplementation(async (id, request) => {
      calls += 1
      const result = await read(id, request)
      if (result === undefined) return undefined
      // The second read observes a cursor one past the first read's cut.
      const window = calls === 2 ? { ...result.window, cursor: SessionSeq(result.window.cursor + 1) } : result.window
      return request?.projections === false ? { window } : { window, projections: baseline }
    })

    const frame = await openSnapshot(history, { maxMessages: 500 })

    expect(readWindow.mock.calls.map(([, request]) => [request?.maxEvents, request?.projections]))
      .toEqual([[256, undefined], [1_024, false], [1_024, undefined], [2_000, false]])
    expect(frame.cursor).toBe(backend.events.length - 1)
  })
  it('falls back to the complete observation when a retried window read is unavailable', async () => {
    const backend = await realBackend({ turns: 350, batchSize: 300 })
    const history = budgetedHistory(backend, 4 * 1024 * 1024)
    const read = backend.ctx.sessionQuery.readWindow.bind(backend.ctx.sessionQuery)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
      .mockImplementation(async (id, request) => (request?.projections === false ? undefined : await read(id, request)))
    const observe = vi.spyOn(backend.ctx.sessionQuery, 'observeSession')

    const frame = await openSnapshot(history, { maxMessages: 500 })

    expect(readWindow).toHaveBeenCalledTimes(2)
    expect(observe).toHaveBeenCalled()
    expect(frame.cursor).toBe(backend.events.length - 1)
  })
  it('keeps synthetic closers when the window grows to the final Turn boundary', async () => {
    // The stored log ends inside Turn 4, whose `turn/start` sits more than 256
    // events above the tail. The first-bound window already resolves the
    // one-message page, but it cannot see that boundary, so its closer decision
    // would omit the recovered tool result, Step end, and Turn end.
    const backend = await realBackend({ openTurn: true })
    const expected = [...backend.events, ...interruptedTurnClosers(backend.events)]
    const history = budgetedHistory(backend, 2 * 1024 * 1024)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')

    const frame = await openSnapshot(history, { maxMessages: 1 })

    expect(readWindow.mock.calls.map(([, read]) => read?.maxEvents)).toEqual([256, 1_024])
    expect(frame.records.map(record => record.event.type))
      .toEqual(['assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end'])
    expect(frame.cursor).toBe(expected.at(-1)?.seq)
    expect(frame.hasMore).toBe(true)

    // The complete observation balances the same Turn into the same transcript.
    readWindow.mockResolvedValue(undefined)
    const complete = await openSnapshot(history, { maxMessages: 1 })
    expect(frame.records).toEqual(complete.records)
    expect(frame.cursor).toBe(complete.cursor)
    expect(frame.hasMore).toBe(complete.hasMore)
  })

  it('requests the alignment bound once when the byte budget is disabled', async () => {
    const backend = await realBackend()
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const tail = backend.events.length - 1

    const page = await loadPage(backend.history, { throughSeq: tail, beforeSeq: tail + 1, maxMessages: 500 })
    const frame = await openSnapshot(backend.history, { maxMessages: 500 })

    expect(readWindow.mock.calls.map(([, read]) => read?.maxEvents)).toEqual([2_000, 2_000])
    expect(page.records.at(-1)?.event.seq).toBe(tail)
    expect(frame.cursor).toBe(tail)
  })
})

/** A seeded generation cannot be windowed; history must keep the complete read. */
describe('Session history paging fallbacks for a generation the index cannot serve', () => {
  it('falls back to the complete source for a seeded generation', async () => {
    const backend = await realBackend({ seeded: true })
    // Fixture sanity: the injected inherited prefix ends in its marker row.
    expect(backend.events.at(-1)?.type).toBe('session/end-seed')
    expect(backend.events.at(-1)?.seq).toBe(backend.events.length - 1)
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const observe = vi.spyOn(backend.ctx.sessionQuery, 'observeSession')

    const page = await loadPage(backend.history, {
      throughSeq: backend.events.length - 1,
      beforeSeq: backend.events.length,
      maxMessages: 2,
    })

    expect(readWindow).toHaveBeenCalledOnce()
    expect(observe).toHaveBeenCalledOnce()
    expect(pageSeqs(page)).toEqual([13, 14, 15, 16, 17, 18])
    expect(page.hasMore).toBe(true)
  })
})

describe('Live window-resumed Session pagination without prefix materialization', () => {
  it('serves resident-tail, straddling, and older prefix pages without calling loadPrefix on a window-resumed live Session', async () => {
    const backend = await realBackend()
    const resumedId = SessionId('history-paging-window-resumed')
    const builder = await createLiveSession(backend.ctx, {
      id: SessionId('history-paging-window-builder'),
      meta: header(resumedId),
    })
    appendConversation(builder, 2) // turns 1..2: seq 0..11
    const olderNodes = [...builder.surface.nodes]
    // Compact turns 1..2 into one summary node and start a fresh tool series so resumeWindowFloor advances past seq 11.
    builder.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'compacted summary' }],
      source: { kind: 'compact-checkpoint', compactionId: 'c-1' as never },
    }), {
      surfaceOp: { op: 'replace', startSeq: olderNodes[0]!, endSeq: olderNodes.at(-1)! },
      sourceEventSeqs: olderNodes,
    })
    builder.append('request/header', { reason: 'series', header: { config: { provider: 'p', model: 'm' } } })
    appendConversation(builder, 1) // turn 3: seq 14..19
    const allEvents = builder.snapshotEvents()
    const resume = builder.resumeState()
    const floor = resumeWindowFloor(resume)
    expect(floor).toBe(12)

    // Persist the full log under `resumedId` so stored prefix window reads match the live Session.
    await using handle = await backend.ctx.sessionPersistence.create(header(resumedId))
    await handle.append(allEvents)
    await handle.flush()

    const loadPrefix = vi.fn(() => {
      throw new Error('materializePrefix must not run for bounded live pagination')
    })
    // A window open hands Session construction the resident suffix plus the
    // resume state describing the omitted prefix, exactly as a stored open does.
    const windowLog: CheckSessionLogResult = {
      header: header(resumedId),
      events: allEvents.slice(floor),
      inheritedEventCount: SessionLogOffset(0),
    }
    const windowCtx = new Context()
    onTestFinished(() => windowCtx.fiber.dispose())
    const windowData = new WindowStateSessionData(windowCtx)
    const checkpoint = backend.ctx.sessionProjections.checkpoint(builder)
    const data = new ArraySessionData(windowLog, windowData, {
      base: SessionLogOffset(floor),
      resume,
      loadPrefix,
    })
    windowData.seedFromCheckpoint(data, checkpoint)
    const resumed = prepareStoredSession(backend.ctx, data, { mode: 'restore' })
    const detachResumed = backend.ctx.sessions.enter(resumed)
    onTestFinished(detachResumed)
    backend.ctx.sessionProjections.hydrate(
      resumed,
      checkpoint,
      allEvents.slice(floor),
      floor,
    )
    backend.ctx.sessions.announce(resumed)
    expect(resumed.firstResidentSeq).toBe(floor)

    // 1. Opening follow satisfied purely inside the resident suffix [12, 21): zero prefix reads, zero readWindow.
    const readWindow = vi.spyOn(backend.ctx.sessionQuery, 'readWindow')
    const opening = await openSnapshot(backend.history, { maxMessages: 2 }, resumedId)
    expect(opening.records.map(record => record.event.seq)).toEqual([15, 16, 17, 18, 19, 20])
    expect(opening.hasMore).toBe(true)
    expect(loadPrefix).not.toHaveBeenCalled()
    expect(readWindow).not.toHaveBeenCalled()

    // 2. Opening follow needing 4 messages (straddles firstResidentSeq=12): stitches persisted prefix + resident tail.
    const straddling = await openSnapshot(backend.history, { maxMessages: 4 }, resumedId)
    expect(straddling.records.map(record => record.event.seq)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
    expect(straddling.hasMore).toBe(true)
    expect(loadPrefix).not.toHaveBeenCalled()
    expect(readWindow).toHaveBeenCalled()

    // 3. Scrolling older strictly below firstResidentSeq=12 reads persisted window without materializing prefix.
    readWindow.mockClear()
    const older = await loadPage(backend.history, {
      throughSeq: resumed.seq - 1,
      beforeSeq: floor,
      maxMessages: 2,
    }, resumedId)
    expect(pageSeqs(older)).toEqual([7, 8, 9, 10, 11])
    expect(older.hasMore).toBe(true)
    expect(loadPrefix).not.toHaveBeenCalled()
    expect(readWindow).toHaveBeenCalled()
  })
})
