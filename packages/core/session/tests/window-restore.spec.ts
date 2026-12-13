/** A window restore reproduces the complete restore and loads earlier events only when a read reaches them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDeveloperMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock, MessageSource, ToolSchema } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader, checkSessionLog, deriveEventMessage, parseSessionResumeState, SessionId, SessionLogOffset, SessionSeq,
  windowResumeMismatch,
} from '../src/index.ts'
import type {
  CheckSessionLogResult, Session as SessionInterface, SessionEvent, SessionHeader, SessionMessageProjection, SessionPrefix,
  SessionResumeState,
} from '../src/index.ts'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData, SessionData } from '@deepseek-ai/dsh-session-data'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/window-project': { seq: SessionSeq; text: string }
  }
}

const projection: SessionMessageProjection<'test/window-project'> = {
  type: 'test/window-project',
  project(event, context) {
    const source = context.events[event.data.seq - context.baseSeq]!
    const original = deriveEventMessage(source, context.messages)!
    return new Map([[source.seq, deepFreeze({ ...original, content: [{ type: 'text' as const, text: event.data.text }] })]])
  },
}
const projections = [projection]
const search: ToolSchema = { name: 'search', description: 'Search', parameters: {} }
const fetch: ToolSchema = { name: 'fetch', description: 'Fetch', parameters: {} }
const config = { provider: 'test', model: 'test' }
type CheckpointSource = Extract<MessageSource, { readonly kind: 'compact-checkpoint' }>

/**
 * The `sessionData` service the detached data of this file binds. It owns no
 * storage; it exists so the Store registers the kernel states the Session
 * reads, and it exposes the window seeding the persisted provider performs
 * from a checkpoint before constructing a restored Session.
 */
class DetachedDataService extends SessionDataService {
  /**
   * Seed one kernel state at the resume cut, as a persisted window open does.
   * @param data - the windowed data.
   * @param key - registered state key.
   * @param state - persisted state at `seq`.
   * @param seq - resume cut cursor the state covers.
   * @returns whether the state folded through the resident window.
   */
  seedWindowState(data: ReadonlySessionData, key: string, state: unknown, seq: SessionSeq | -1): boolean {
    return this.states.seedWindowState(data, key, state, seq)
  }

  /**
   * Seed one kernel state from `init` at `floor`, as a persisted window open does.
   * @param data - the windowed data.
   * @param key - registered state key.
   * @param floor - first sequence the state must fold.
   * @returns whether the state folded through the resident window.
   */
  seedWindowFromFloor(data: ReadonlySessionData, key: string, floor: SessionLogOffset): boolean {
    return this.states.seedWindowFromFloor(data, key, floor)
  }

  protected override createData(): Promise<SessionData> {
    return Promise.reject(new Error('the test constructs detached data directly'))
  }

  open(): Promise<never> {
    return Promise.reject(new Error('detached data is never opened'))
  }
}

type Mounted = { readonly ctx: Context; readonly data: DetachedDataService }

const mounts: Mounted[] = []
afterEach(async () => { for (const { ctx } of mounts.splice(0)) await ctx.fiber.dispose() })

/** A Context with the Store's kernel states registered over a storage-free data service. */
async function mount(): Promise<Mounted> {
  const ctx = new Context()
  const data = new DetachedDataService(ctx)
  await ctx.plugin(SessionStore)
  const mounted = { ctx, data }
  mounts.push(mounted)
  return mounted
}

function user(session: Session, text: string): SessionEvent {
  return session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), {
    surfaceOp: 'append',
  })
}

/** Append the same events to both Sessions, so message identities match. */
function twin(sessions: readonly Session[], text: string): void {
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const source: CheckpointSource = { kind: 'compact-checkpoint', compactionId: `${text}-c` as CheckpointSource['compactionId'] }
  const summary = createUserMessage({ content: [{ type: 'text', text: `summary ${text}` }], source })
  for (const session of sessions) {
    const latest = session.append('user/message', message, { surfaceOp: 'append' })
    session.append('test/window-project', { seq: latest.seq, text: `${text} projected` })
    const nodes = session.surface.nodes
    session.append('user/message', summary, {
      surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes.at(-2)! }, sourceEventSeqs: nodes.slice(0, -1),
    })
  }
}

function developer(session: Session, content: ContentBlock[], headerSeq?: SessionSeq): void {
  session.append('developer/message', {
    turn: 1, step: 1, message: createDeveloperMessage({ source: { kind: 'test' }, content }),
    ...headerSeq === undefined ? {} : { headerSeq },
  }, { surfaceOp: 'append' })
}

function header(session: Session, tools: ToolSchema[], reason: 'initial' | 'change' | 'series'): SessionSeq {
  return session.append('request/header', { reason, header: { config, tools } }).seq
}

function compact(session: Session, startSeq: number, endSeq: number, id: string): void {
  const source: CheckpointSource = { kind: 'compact-checkpoint', compactionId: id as CheckpointSource['compactionId'] }
  const nodes = session.surface.nodes
  const sourceEventSeqs = nodes.slice(nodes.indexOf(SessionSeq(startSeq)), nodes.indexOf(SessionSeq(endSeq)) + 1)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `summary ${id}` }], source }), {
    surfaceOp: { op: 'replace', startSeq: SessionSeq(startSeq), endSeq: SessionSeq(endSeq) }, sourceEventSeqs,
  })
}

/** A create-mode Session over an empty log, as a provider creates one. */
function emptySession(ctx: Context, id: SessionId): Session {
  const log = checkSessionLog(id, buildSessionHeader(id), undefined, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log, ctx.sessionData), { mode: 'create', projections })
}

/** A complete restore of `events`, as a stored read produces it. */
function completeRestore(ctx: Context, id: SessionId, sessionHeader: SessionHeader, events: readonly SessionEvent[]): Session {
  const log = checkSessionLog(id, sessionHeader, events, SessionLogOffset(0), 'shared-frozen')
  return Session.fromData(new ArraySessionData(log, ctx.sessionData), { mode: 'restore', projections })
}

/**
 * A window restore, seeding the kernel states the persisted provider seeds
 * from the checkpoint before it constructs the Session.
 */
function windowRestore(
  { ctx, data: dataService }: Mounted,
  window: readonly SessionEvent[],
  sessionHeader: SessionHeader,
  resume: SessionResumeState,
  loadPrefix: () => SessionPrefix,
  windowProjections: readonly SessionMessageProjection[] = projections,
): Session {
  const base = SessionLogOffset(window[0]!.seq)
  const log: CheckSessionLogResult = { header: sessionHeader, events: [...window], inheritedEventCount: SessionLogOffset(0) }
  const data = new ArraySessionData(log, ctx.sessionData, { base, resume, loadPrefix })
  dataService.seedWindowState(data, 'requestHeader', resume.requestHeader ?? null, resume.throughSeq)
  dataService.seedWindowState(data, 'requestContext', resume.requestContext ?? null, resume.throughSeq)
  const toolFloor = SessionLogOffset(resume.toolSeriesSeq ?? 0)
  if (toolFloor >= base) dataService.seedWindowFromFloor(data, 'toolHistory', toolFloor)
  return Session.fromData(data, { mode: 'restore', projections: windowProjections })
}

/** A log with tool series, route metadata, two compactions, and message projections before and after them. */
function history(ctx: Context): Session {
  const session = emptySession(ctx, SessionId('window-restore'))
  session.append('turn/start', { turn: 1 })
  header(session, [search], 'initial')
  session.append('request/context', { provider: 'test', model: 'early', contextWindow: 1000 })
  const early = user(session, 'early question')
  session.append('test/window-project', { seq: early.seq, text: 'early projected' })
  for (let index = 0; index < 20; index++) user(session, `old ${index}`)
  const first = session.surface.nodes[0]!
  compact(session, first, session.surface.nodes.at(-3)!, 'c1')
  const changed = header(session, [search, fetch], 'change')
  developer(session, [{ type: 'tool-addition', toolName: 'fetch' }], changed)
  for (let index = 0; index < 20; index++) user(session, `middle ${index}`)
  compact(session, session.surface.nodes[0]!, session.surface.nodes.at(-5)!, 'c2')
  header(session, [fetch], 'series')
  session.append('request/context', { provider: 'test', model: 'late', contextWindow: 2000 })
  const kept = user(session, 'kept')
  session.append('test/window-project', { seq: kept.seq, text: 'kept projected' })
  developer(session, [{ type: 'tool-removal', toolName: 'fetch' }])
  return session
}

/** Everything a request or a later append depends on. */
function observed(session: SessionInterface) {
  return {
    seq: session.seq,
    nodes: [...session.surface.nodes],
    replaceGeneration: session.surface.replaceGeneration,
    contentGeneration: session.surface.contentGeneration,
    systemNodes: session.surface.systemNodes,
    messages: session.deriveMessages(),
    requestHeader: session.requestHeader(),
    requestContext: session.requestContext(),
    toolHistory: session.toolHistory(),
  }
}

function restorePair(mounted: Mounted, source: Session, resume: SessionResumeState, prefixRead = vi.fn()) {
  const { ctx } = mounted
  const events = source.snapshotEvents()
  const floor = Session.resumeWindowFloor(resume)
  const complete = completeRestore(ctx, source.id, source.header, events)
  const windowed = windowRestore(mounted, events.slice(floor), source.header, resume, () => {
    prefixRead()
    return { events: events.slice(0, floor), eventState: 'shared-frozen' }
  })
  return { complete, windowed, floor }
}

describe('Session window restore', () => {
  // Each restore appends its own end-seed marker; a fixed clock gives both markers the same time.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('reproduces the complete restore from a window that starts at the earliest surface node', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const resume = source.resumeState()
    const prefixRead = vi.fn()
    const { complete, windowed, floor } = restorePair(mounted, source, resume, prefixRead)
    expect(floor).toBeGreaterThan(20)
    expect(windowed.firstResidentSeq).toBeGreaterThan(0)
    expect(observed(windowed)).toEqual(observed(complete))
    // Later appends, including a replacement and a projection, stay equivalent.
    twin([complete, windowed], 'after restore')
    expect(observed(windowed)).toEqual(observed(complete))
    expect(prefixRead).not.toHaveBeenCalled()
    expect(windowed.resumeState()).toEqual(complete.resumeState())
  })

  it('folds events after an earlier resume cut through the surface', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const resume = source.resumeState()
    user(source, 'after the cut')
    compact(source, source.surface.nodes[0]!, source.surface.nodes.at(-2)!, 'late')
    header(source, [search], 'series')
    const { complete, windowed } = restorePair(mounted, source, resume)
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it.each([
    ['eventAt', (session: Session) => session.eventAt(SessionSeq(0))],
    ['snapshotEvents', (session: Session) => session.snapshotEvents()],
    ['ownEvents', (session: Session) => session.ownEvents()],
  ] as const)('loads the earlier events once when %s reaches below the window', async (_, read) => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const prefixRead = vi.fn()
    const { complete, windowed } = restorePair(mounted, source, source.resumeState(), prefixRead)
    read(windowed)
    read(windowed)
    expect(prefixRead).toHaveBeenCalledOnce()
    expect(windowed.firstResidentSeq).toBe(0)
    expect(windowed.snapshotEvents()).toEqual(complete.snapshotEvents())
    expect(windowed.eventAt(SessionSeq(3))).toBe(complete.eventAt(SessionSeq(3)))
    expect(observed(windowed)).toEqual(observed(complete))
    twin([complete, windowed], 'after loading')
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('reads ranges inside the window without loading earlier events', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const prefixRead = vi.fn()
    const { complete, windowed, floor } = restorePair(mounted, source, source.resumeState(), prefixRead)
    const end = SessionLogOffset(windowed.seq)
    expect(windowed.snapshotEvents(floor, end)).toEqual(complete.snapshotEvents(floor, end))
    expect(windowed.snapshotEvents(end, floor)).toEqual([])
    expect(windowed.eventAt(SessionSeq(floor))).toEqual(complete.eventAt(SessionSeq(floor)))
    expect(windowed.eventAt(SessionSeq(end))).toBeUndefined()
    expect(prefixRead).not.toHaveBeenCalled()
  })

  it('loads earlier events before folding tool history from a series that starts below the window', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const resume = { ...source.resumeState(), toolSeriesSeq: SessionSeq(1) }
    const prefixRead = vi.fn()
    const { complete, windowed } = restorePair(mounted, source, resume, prefixRead)
    expect(Session.resumeWindowFloor(resume)).toBe(1)
    expect(windowed.toolHistory()).toEqual(complete.toolHistory())
  })

  it('starts the window at the log start when no tool series exists yet', async () => {
    const mounted = await mount()
    const session = emptySession(mounted.ctx, SessionId('no-header'))
    user(session, 'only')
    const resume = session.resumeState()
    expect(resume.toolSeriesSeq).toBeUndefined()
    expect(resume.requestHeader).toBeUndefined()
    expect(Session.resumeWindowFloor(resume)).toBe(0)
    const events = session.snapshotEvents()
    const windowed = windowRestore(mounted, events, session.header, resume, () => {
      throw new Error('a window from the log start has no prefix')
    })
    const complete = completeRestore(mounted.ctx, session.id, session.header, events)
    expect(windowed.firstResidentSeq).toBe(0)
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('accepts a stored resume state round trip and refuses malformed fields', async () => {
    const mounted = await mount()
    const stored = JSON.parse(JSON.stringify(history(mounted.ctx).resumeState())) as Record<string, unknown>
    expect(parseSessionResumeState(stored)).toEqual(stored)
    const surface = stored.surface as Record<string, unknown>
    const variants: unknown[] = [
      null, [], { ...stored, version: 2 }, { ...stored, throughSeq: -1 }, { ...stored, extra: () => {} },
      { ...stored, surface: null },
      { ...stored, surface: { ...surface, nodes: 'x' } },
      { ...stored, surface: { ...surface, nodes: [1.5] } },
      { ...stored, surface: { ...surface, replaceGeneration: -1 } },
      { ...stored, surface: { ...surface, contentGeneration: 'x' } },
      { ...stored, surface: { ...surface, projectedMessages: {} } },
      { ...stored, surface: { ...surface, projectedMessages: [[1]] } },
      { ...stored, surface: { ...surface, projectedMessages: [[1, { role: 'user' }]] } },
      { ...stored, surface: { ...surface, projectionTypes: 'x' } },
      { ...stored, surface: { ...surface, projectionTypes: [1] } },
      { ...stored, surface: { ...surface, throughSeq: 0 } },
      { ...stored, surface: { ...surface, nodes: [Number(stored.throughSeq) + 1] } },
      { ...stored, requestHeader: { tools: [] } },
      { ...stored, requestContext: { provider: 'p' } },
      { ...stored, toolSeriesSeq: Number(stored.throughSeq) + 1 },
    ]
    for (const variant of variants) expect(parseSessionResumeState(variant)).toBeUndefined()
    const minimalId = SessionId('minimal')
    const minimal = JSON.parse(JSON.stringify(
      completeRestore(mounted.ctx, minimalId, buildSessionHeader(minimalId), []).resumeState(),
    )) as Record<string, unknown>
    expect(parseSessionResumeState(minimal)).toEqual(minimal)
  })

  it('prepares a store-owned Session from a window', async () => {
    const mounted = await mount()
    const { ctx, data: dataService } = mounted
    const unregister = ctx.sessions.registerMessageProjection(projection)
    try {
      const source = history(ctx)
      const resume = source.resumeState()
      const events = source.snapshotEvents()
      const floor = Session.resumeWindowFloor(resume)
      const log: CheckSessionLogResult = {
        header: source.header,
        events: [...events.slice(floor)],
        inheritedEventCount: SessionLogOffset(0),
      }
      const windowData = new ArraySessionData(log, ctx.sessionData, {
        base: floor,
        resume,
        loadPrefix: () => ({ events: events.slice(0, floor), eventState: 'shared-frozen' }),
      })
      dataService.seedWindowState(windowData, 'requestHeader', resume.requestHeader ?? null, resume.throughSeq)
      dataService.seedWindowState(windowData, 'requestContext', resume.requestContext ?? null, resume.throughSeq)
      dataService.seedWindowFromFloor(windowData, 'toolHistory', SessionLogOffset(resume.toolSeriesSeq ?? 0))
      const prepared = ctx.sessions.prepare(windowData, { mode: 'restore' })
      const complete = completeRestore(ctx, source.id, source.header, events)
      expect(prepared.firstResidentSeq).toBeGreaterThan(0)
      expect(observed(prepared)).toEqual(observed(complete))
    } finally {
      await unregister()
    }
  })

  it('rejects windows that do not cover the resume state, seeded headers, empty logs, and short prefix reads', async () => {
    const mounted = await mount()
    const { ctx } = mounted
    const source = history(ctx)
    const resume = source.resumeState()
    const events = source.snapshotEvents()
    const floor = Session.resumeWindowFloor(resume)
    const prefix = () => ({ events: events.slice(0, floor), eventState: 'shared-frozen' as const })
    // A persisted open declines a window whose first retained event starts after the restore floor.
    expect(Number(events[floor + 1]!.seq)).toBeGreaterThan(Number(Session.resumeWindowFloor(resume)))
    // It also declines a window that stops before the resume cut or holds no events at all.
    expect(windowResumeMismatch(resume.throughSeq, resume.surface.nodes, events.slice(floor, -2)))
      .toMatch(/beyond the window end/)
    expect(windowResumeMismatch(resume.throughSeq, resume.surface.nodes, []))
      .toBe('the window holds no events')
    // A seeded header must carry its inherited cut, which log validation owns before any window exists.
    expect(() => checkSessionLog(source.id, { ...source.header, isSeeded: true }, events, undefined, 'shared-frozen'))
      .toThrow('seeded session requires an inherited event count')
    expect(() => windowRestore(mounted, events.slice(floor), source.header, resume, prefix, []))
      .toThrow('requires message projection "test/window-project"')
    const short = windowRestore(mounted, events.slice(floor), source.header, resume,
      () => ({ events: events.slice(0, floor - 1), eventState: 'shared-frozen' }))
    expect(() => short.eventAt(SessionSeq(0))).toThrow(`expected ${floor}`)
    expect(() => emptySession(ctx, SessionId('empty')).resumeState()).toThrow('no events to resume from')
  })
})

describe('Session window restore state validation', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('refuses a resume state that omits a surface event inside its cut', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const healthy = source.resumeState()
    expect(healthy.surface.nodes.length).toBeGreaterThan(1)
    const tampered = { ...healthy, surface: { ...healthy.surface, nodes: healthy.surface.nodes.slice(0, -1) } }
    const events = source.snapshotEvents()
    expect(windowResumeMismatch(tampered.throughSeq, tampered.surface.nodes, events, tampered.pinnedEvents))
      .toMatch(/missing from the resume nodes/)
  })

  it('still restores from a state that covers the window', async () => {
    const mounted = await mount()
    const source = history(mounted.ctx)
    const { complete, windowed } = restorePair(mounted, source, source.resumeState())
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('pins an early system/message head so compaction advances the window floor without loading the prefix', async () => {
    const mounted = await mount()
    const { ctx } = mounted
    const session = emptySession(ctx, SessionId('pinned-system'))
    const systemHead = session.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage('system prompt v1'),
    }, { surfaceOp: 'append' })
    header(session, [search], 'initial')
    const early = user(session, 'early question')
    for (let index = 0; index < 20; index++) user(session, `turn ${index}`)
    // Uncompacted session does not bloat resumeState with pinnedEvents.
    expect(session.resumeState().pinnedEvents).toBeUndefined()

    // Compaction leaves system node 0 intact and replaces nodes[1..-3].
    compact(session, session.surface.nodes[1]!, session.surface.nodes.at(-3)!, 'c1')
    header(session, [fetch], 'series')
    user(session, 'after compaction')

    const resume = session.resumeState()
    expect(resume.pinnedEvents?.map(event => event.seq)).toEqual([systemHead.seq])
    expect(Session.resumeWindowFloor(resume)).toBeGreaterThan(20)

    const prefixRead = vi.fn()
    const { complete, windowed, floor } = restorePair(mounted, session, resume, prefixRead)
    expect(floor).toBeGreaterThan(20)
    expect(windowed.firstResidentSeq).toBeGreaterThan(0)
    expect(observed(windowed)).toEqual(observed(complete))
    // Reading the pinned system head (e.g. compaction systemHead lookup) stays inside the window.
    expect(windowed.eventAt(systemHead.seq)).toEqual(complete.eventAt(systemHead.seq))
    expect(windowed.resumeState()).toEqual(complete.resumeState())
    expect(prefixRead).not.toHaveBeenCalled()

    // Rebuilding the system head replaces node 0 without loading the prefix and clears pinnedEvents.
    const replacement = createSystemMessage('system prompt v2')
    for (const target of [complete, windowed]) {
      target.append('system/message', { turn: 2, step: 1, message: replacement }, {
        surfaceOp: { op: 'replace', startSeq: systemHead.seq, endSeq: systemHead.seq },
        sourceEventSeqs: [systemHead.seq],
      })
    }
    expect(observed(windowed)).toEqual(observed(complete))
    expect(windowed.resumeState()).toEqual(complete.resumeState())
    expect(windowed.resumeState().pinnedEvents).toBeUndefined()
    expect(prefixRead).not.toHaveBeenCalled()

    // Reading an unpinned event below the window materializes the prefix once and matches complete.
    expect(windowed.eventAt(early.seq)).toEqual(complete.eventAt(early.seq))
    expect(prefixRead).toHaveBeenCalledOnce()
    expect(windowed.firstResidentSeq).toBe(0)
    expect(windowed.snapshotEvents()).toEqual(complete.snapshotEvents())
  })

  it('round-trips pinnedEvents in parseSessionResumeState and rejects malformed or disagreeing pinned entries', async () => {
    const mounted = await mount()
    const session = emptySession(mounted.ctx, SessionId('pinned-validate'))
    const systemHead = session.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage('system head'),
    }, { surfaceOp: 'append' })
    header(session, [search], 'initial')
    for (let index = 0; index < 10; index++) user(session, `u ${index}`)
    compact(session, session.surface.nodes[1]!, session.surface.nodes.at(-2)!, 'c1')
    header(session, [fetch], 'series')
    user(session, 'kept')

    const resume = session.resumeState()
    const stored = JSON.parse(JSON.stringify(resume)) as Record<string, unknown>
    expect(parseSessionResumeState(stored)).toEqual(stored)
    const pinned = resume.pinnedEvents![0]!
    const badVariants: unknown[] = [
      { ...stored, pinnedEvents: [] },
      { ...stored, pinnedEvents: 'bad' },
      { ...stored, pinnedEvents: [pinned, pinned] },
      { ...stored, pinnedEvents: [{ ...pinned, seq: 1 }] },
      { ...stored, pinnedEvents: [{ ...pinned, type: 'user/message' }] },
      { ...stored, pinnedEvents: [{ ...pinned, extra: true }] },
      { ...stored, pinnedEvents: [{ ...pinned, surfaceOp: undefined }] },
    ]
    for (const variant of badVariants) expect(parseSessionResumeState(variant)).toBeUndefined()

    // When the loaded window starts at or below a pinned seq, the mismatch check verifies the pinned event against the window.
    const events = session.snapshotEvents()
    const tamperedPinned: SessionResumeState = {
      ...resume,
      pinnedEvents: [{
        ...pinned,
        data: { turn: 1, step: 1, message: createSystemMessage('tampered') },
      }],
    }
    expect(windowResumeMismatch(tamperedPinned.throughSeq, tamperedPinned.surface.nodes, events, tamperedPinned.pinnedEvents))
      .toMatch(/disagrees with the window/)

    // When the pinned event stays below the window, materializing a disagreeing prefix fails loudly.
    const floor = Session.resumeWindowFloor(tamperedPinned)
    expect(floor).toBeGreaterThan(systemHead.seq)
    const windowed = windowRestore(mounted, events.slice(floor), session.header, tamperedPinned, () => ({
      events: events.slice(0, floor),
      eventState: 'shared-frozen',
    }))
    expect(() => windowed.eventAt(SessionSeq(1))).toThrow(/disagrees with pinned resume event/)
  })
})
