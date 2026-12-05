/** A window restore reproduces the complete restore and loads earlier events only when a read reaches them. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDeveloperMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock, MessageSource, ToolSchema } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { deriveEventMessage, parseSessionResumeState, Session, type SessionId, SessionLogOffset, SessionSeq } from '../src/index.ts'
import type { SessionEvent, SessionMessageProjection, SessionResumeState } from '../src/index.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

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

/** A log with tool series, route metadata, two compactions, and message projections before and after them. */
function history(): Session {
  const session = Session.create(brandString<SessionId>('window-restore'), undefined, undefined, undefined, projections)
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
function observed(session: Session) {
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

function restorePair(source: Session, resume: SessionResumeState, prefixRead = vi.fn()) {
  const events = source.snapshotEvents()
  const floor = Session.resumeWindowFloor(resume)
  const complete = Session.fromRestore(source.id, events, source.header, SessionLogOffset(0), 'shared-frozen', projections)
  const windowed = Session.fromWindow(source.id, events.slice(floor), source.header, 'shared-frozen', resume, () => {
    prefixRead()
    return { events: events.slice(0, floor), eventState: 'shared-frozen' }
  }, projections)
  return { complete, windowed, floor }
}

describe('Session window restore', () => {
  // Each restore appends its own end-seed marker; a fixed clock gives both markers the same time.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('reproduces the complete restore from a window that starts at the earliest surface node', () => {
    const source = history()
    const resume = source.resumeState()
    const prefixRead = vi.fn()
    const { complete, windowed, floor } = restorePair(source, resume, prefixRead)
    expect(floor).toBeGreaterThan(20)
    expect(windowed.complete).toBe(false)
    expect(observed(windowed)).toEqual(observed(complete))
    // Later appends, including a replacement and a projection, stay equivalent.
    twin([complete, windowed], 'after restore')
    expect(observed(windowed)).toEqual(observed(complete))
    expect(prefixRead).not.toHaveBeenCalled()
    expect(windowed.resumeState()).toEqual(complete.resumeState())
  })

  it('folds events after an earlier resume cut through the surface', () => {
    const source = history()
    const resume = source.resumeState()
    user(source, 'after the cut')
    compact(source, source.surface.nodes[0]!, source.surface.nodes.at(-2)!, 'late')
    header(source, [search], 'series')
    const { complete, windowed } = restorePair(source, resume)
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it.each([
    ['eventAt', (session: Session) => session.eventAt(SessionSeq(0))],
    ['snapshotEvents', (session: Session) => session.snapshotEvents()],
    ['ownEvents', (session: Session) => session.ownEvents()],
  ] as const)('loads the earlier events once when %s reaches below the window', (_, read) => {
    const source = history()
    const prefixRead = vi.fn()
    const { complete, windowed } = restorePair(source, source.resumeState(), prefixRead)
    read(windowed)
    read(windowed)
    expect(prefixRead).toHaveBeenCalledOnce()
    expect(windowed.complete).toBe(true)
    expect(windowed.snapshotEvents()).toEqual(complete.snapshotEvents())
    expect(windowed.eventAt(SessionSeq(3))).toBe(complete.eventAt(SessionSeq(3)))
    expect(observed(windowed)).toEqual(observed(complete))
    twin([complete, windowed], 'after loading')
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('reads ranges inside the window without loading earlier events', () => {
    const source = history()
    const prefixRead = vi.fn()
    const { complete, windowed, floor } = restorePair(source, source.resumeState(), prefixRead)
    const end = SessionLogOffset(windowed.seq)
    expect(windowed.snapshotEvents(floor, end)).toEqual(complete.snapshotEvents(floor, end))
    expect(windowed.snapshotEvents(end, floor)).toEqual([])
    expect(windowed.eventAt(SessionSeq(floor))).toEqual(complete.eventAt(SessionSeq(floor)))
    expect(windowed.eventAt(SessionSeq(end))).toBeUndefined()
    expect(prefixRead).not.toHaveBeenCalled()
  })

  it('loads earlier events before folding tool history from a series that starts below the window', () => {
    const source = history()
    const resume = { ...source.resumeState(), toolSeriesSeq: SessionSeq(1) }
    const prefixRead = vi.fn()
    const { complete, windowed } = restorePair(source, resume, prefixRead)
    expect(Session.resumeWindowFloor(resume)).toBe(1)
    expect(windowed.toolHistory()).toEqual(complete.toolHistory())
  })

  it('starts the window at the log start when no tool series exists yet', () => {
    const session = Session.create(brandString<SessionId>('no-header'), undefined, undefined, undefined, projections)
    user(session, 'only')
    const resume = session.resumeState()
    expect(resume.toolSeriesSeq).toBeUndefined()
    expect(resume.requestHeader).toBeUndefined()
    expect(Session.resumeWindowFloor(resume)).toBe(0)
    const events = session.snapshotEvents()
    const windowed = Session.fromWindow(session.id, events, session.header, 'shared-frozen', resume, () => {
      throw new Error('a window from the log start has no prefix')
    }, projections)
    const complete = Session.fromRestore(session.id, events, session.header, SessionLogOffset(0), 'shared-frozen', projections)
    expect(windowed.complete).toBe(true)
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('accepts a stored resume state round trip and refuses malformed fields', () => {
    const stored = JSON.parse(JSON.stringify(history().resumeState())) as Record<string, unknown>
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
    const minimal = JSON.parse(JSON.stringify(Session.create(brandString<SessionId>('minimal'), [], undefined, undefined, projections)
      .resumeState())) as Record<string, unknown>
    expect(parseSessionResumeState(minimal)).toEqual(minimal)
  })

  it('prepares a store-owned Session from a window', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const unregister = ctx.sessions.registerMessageProjection(projection)
    try {
      const source = history()
      const resume = source.resumeState()
      const events = source.snapshotEvents()
      const floor = Session.resumeWindowFloor(resume)
      const prepared = ctx.sessions.prepare(source.id, {
        seed: [...events.slice(floor)], meta: source.header, inheritedEventCount: SessionLogOffset(0), eventState: 'shared-frozen',
        window: { resume, loadPrefix: () => ({ events: events.slice(0, floor), eventState: 'shared-frozen' }) },
      })
      const complete = Session.fromRestore(source.id, events, source.header, SessionLogOffset(0), 'shared-frozen', projections)
      expect(prepared.complete).toBe(false)
      expect(observed(prepared)).toEqual(observed(complete))
    } finally {
      await unregister()
      await ctx.fiber.dispose()
    }
  })

  it('rejects windows that do not cover the resume state, seeded headers, empty logs, and short prefix reads', () => {
    const source = history()
    const resume = source.resumeState()
    const events = source.snapshotEvents()
    const floor = Session.resumeWindowFloor(resume)
    const prefix = () => ({ events: events.slice(0, floor), eventState: 'shared-frozen' as const })
    expect(() => Session.fromWindow(source.id, events.slice(floor + 1), source.header, 'shared-frozen', resume, prefix, projections))
      .toThrow('does not cover its resume state')
    expect(() => Session.fromWindow(source.id, events.slice(floor, -2), source.header, 'shared-frozen', resume, prefix, projections))
      .toThrow('does not cover its resume state')
    expect(() => Session.fromWindow(source.id, [], source.header, 'shared-frozen', resume, prefix, projections))
      .toThrow('requires at least one event')
    expect(() => Session.fromWindow(source.id, events.slice(floor), { ...source.header, isSeeded: true }, 'shared-frozen', resume, prefix, projections))
      .toThrow()
    expect(() => Session.fromWindow(source.id, events.slice(floor), source.header, 'shared-frozen', resume, prefix, []))
      .toThrow('requires message projection "test/window-project"')
    const short = Session.fromWindow(source.id, events.slice(floor), source.header, 'shared-frozen', resume,
      () => ({ events: events.slice(0, floor - 1), eventState: 'shared-frozen' }), projections)
    expect(() => short.eventAt(SessionSeq(0))).toThrow(`expected ${floor}`)
    expect(() => Session.create(brandString<SessionId>('empty')).resumeState()).toThrow('no events to resume from')
  })
})

describe('Session window restore state validation', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('refuses a resume state that omits a surface event inside its cut', () => {
    const source = history()
    const healthy = source.resumeState()
    expect(healthy.surface.nodes.length).toBeGreaterThan(1)
    const tampered = { ...healthy, surface: { ...healthy.surface, nodes: healthy.surface.nodes.slice(0, -1) } }
    const events = source.snapshotEvents()
    const floor = Session.resumeWindowFloor(tampered)
    expect(() => Session.fromWindow(source.id, events.slice(floor), source.header, 'shared-frozen', tampered, () => {
      throw new Error('the prefix must not be read')
    }, projections)).toThrow(/contradicts its resume state/)
  })

  it('still restores from a state that covers the window', () => {
    const source = history()
    const { complete, windowed } = restorePair(source, source.resumeState())
    expect(observed(windowed)).toEqual(observed(complete))
  })

  it('pins an early system/message head so compaction advances the window floor without loading the prefix', () => {
    const session = Session.create(brandString<SessionId>('pinned-system'), undefined, undefined, undefined, projections)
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
    const { complete, windowed, floor } = restorePair(session, resume, prefixRead)
    expect(floor).toBeGreaterThan(20)
    expect(windowed.complete).toBe(false)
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
    expect(windowed.complete).toBe(true)
    expect(windowed.snapshotEvents()).toEqual(complete.snapshotEvents())
  })

  it('round-trips pinnedEvents in parseSessionResumeState and rejects malformed or disagreeing pinned entries', () => {
    const session = Session.create(brandString<SessionId>('pinned-validate'), undefined, undefined, undefined, projections)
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

    // When the loaded window starts at or below a pinned seq, fromWindow verifies the pinned event against the window.
    const events = session.snapshotEvents()
    const tamperedPinned: SessionResumeState = {
      ...resume,
      pinnedEvents: [{
        ...pinned,
        data: { turn: 1, step: 1, message: createSystemMessage('tampered') },
      }],
    }
    expect(() => Session.fromWindow(session.id, events, session.header, 'shared-frozen', tamperedPinned, () => {
      throw new Error('full window needs no prefix')
    }, projections)).toThrow(/disagrees with the window/)

    // When the pinned event stays below the window, materializing a disagreeing prefix fails loudly.
    const floor = Session.resumeWindowFloor(tamperedPinned)
    expect(floor).toBeGreaterThan(systemHead.seq)
    const windowed = Session.fromWindow(session.id, events.slice(floor), session.header, 'shared-frozen', tamperedPinned, () => ({
      events: events.slice(0, floor),
      eventState: 'shared-frozen',
    }), projections)
    expect(() => windowed.eventAt(SessionSeq(1))).toThrow(/disagrees with pinned resume event/)
  })
})
