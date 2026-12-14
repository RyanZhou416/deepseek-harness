/** Event-loop fairness and cancellation of synchronous Session-list summaries. */

import { createUnpublishedSession, MemorySessionDataService, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { buildSessionHeader, SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionRecord } from '@deepseek-ai/dsh-session-query'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import SessionController from '../src/index.ts'
import { createSessionTestController, TEST_IMAGE_LIMITS } from './test-remote.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionList } from '../src/list.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

type Phase = 'live' | 'cold'
interface Row {
  id: string
  phase: Phase
  cwd?: false
}

/** Stored title source used by the cold-row title backfill tests. */
interface TitleSource {
  /** Reported artifact size per Session id; `undefined` reports an unknown size. */
  sizes: Readonly<Record<string, number | undefined>>
  /** Latest folded title per Session id; a missing id rejects that observation. */
  titles: Readonly<Record<string, string>>
  /** Titles the projection cache already served per Session id. */
  cachedTitles?: Readonly<Record<string, string>>
}

const contexts = new Set<Context>()
const immediates = new Set<ReturnType<typeof setImmediate>>()

afterEach(async () => {
  for (const handle of immediates) clearImmediate(handle)
  immediates.clear()
  vi.restoreAllMocks()
  try {
    await Promise.all([...contexts].map(ctx => ctx.fiber.dispose()))
  } finally {
    contexts.clear()
  }
})

function betweenRows(action: () => void): void {
  const handle = setImmediate(() => {
    immediates.delete(handle)
    action()
  })
  immediates.add(handle)
}

async function harness(
  rows: readonly Row[],
  summaryMs = 8,
  workSliceMs = 8,
  archived: readonly string[] = [],
  titleSource?: TitleSource,
  excludedKeys: readonly string[] = [],
) {
  const ctx = new Context()
  contexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
  const list = new ApiSessionList(ctx, workSliceMs, new Set(excludedKeys))
  await list.initialize()
  const clock = { now: 0 }
  const prepared = new Map<string, Session>()
  const agents = new Map<string, { status: Agent['status'] }>()
  const detach = new Map<string, () => void>()
  const trace: string[] = []
  const observer: { summary: (phase: Phase, id: string) => void } = { summary: () => {} }
  const recordSummary = (phase: Phase, id: string): void => {
    clock.now += summaryMs
    trace.push(`${phase}:${id}`)
    observer.summary(phase, id)
  }
  const attach = (id: string): void => {
    const session = prepared.get(id)
    if (session === undefined) throw new Error(`missing prepared Session ${id}`)
    const detachSession = ctx.sessions.enter(session)
    ctx.effect(() => detachSession, 'list-scheduling.session')
    ctx.sessions.announce(session)
    const agent = { id: session.id, session, ctx, status: 'idle' as Agent['status'] }
    // Only registry lookup and status are consumed; no Agent execution occurs in this fixture.
    const detachAgent = ctx.agents.enter(agent as Agent)
    ctx.effect(() => detachAgent, 'list-scheduling.agent')
    agents.set(id, agent)
    detach.set(id, () => { detachAgent(); detachSession() })
  }
  const records: SessionRecord[] = []
  for (const row of rows) {
    const data = await ctx.sessionData.create(buildSessionHeader(brandString<SessionId>(row.id), {
      createdAt: 100, ...(row.cwd === false ? {} : { cwd: resolve('list-scheduling-fixture') }),
    }))
    let session: Session
    try {
      session = prepareStoredSession(ctx, data, { mode: 'create' })
      await data.flush()
    } catch (error: unknown) {
      await data.close().catch((_closeError: unknown) => {
        // The preparation or flush failure stays primary when releasing the unreleased data also fails.
      })
      throw error
    }
    prepared.set(row.id, session)
    if (row.phase === 'live') attach(row.id)
    records.push({ header: session.header, live: row.phase === 'live', persisted: true })
  }
  const listSessions = vi.fn(async (
    _signal?: AbortSignal,
    options?: { readonly excludeSessionIds?: ReadonlySet<unknown>; readonly excludeSubagentSessions?: boolean },
  ) =>
    records
      .filter(record => options?.excludeSessionIds?.has(record.header.id) !== true)
      .filter(record => options?.excludeSubagentSessions !== true || record.header.origin !== 'subagent'))
  const getListMetadata = () => ({ blank: true, lastPromptAt: null })
  const readTitleSnapshots = vi.fn(async (ids: readonly SessionId[]) => ids.map((id) => {
    const title = titleSource?.titles[String(id)]
    if (title === undefined) {
      return { sessionId: id, status: 'rejected' as const, reason: new Error(`no stored title for ${String(id)}`) }
    }
    return {
      sessionId: id,
      status: 'fulfilled' as const,
      value: {
        session: prepared.get(String(id))!.header,
        title: { title, usedMessageSeqs: [], source: 'user', eventSeq: 7 },
      },
    }
  }))
  const statOf = (id: SessionId) => ({
    header: prepared.get(String(id))!.header,
    revision: 'list-scheduling',
    sizeBytes: titleSource?.sizes[String(id)],
  })
  const stat = vi.fn(async (id: SessionId) => statOf(id))
  ctx.provide('sessionQuery', { listSessions, getListMetadata, readTitleSnapshots } as never)
  if (titleSource !== undefined) ctx.provide('sessionPersistence', { stat } as never)
  if (archived.length > 0) ctx.provide('workspaceRegistry', { archivedSessionIds: archived.map(id => SessionId(id)) } as never)
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (header: SessionRecord['header']) => {
      recordSummary('cold', header.id)
      const title = titleSource?.cachedTitles?.[String(header.id)]
      return {
        asOfSeq: -1,
        values: {
          sessionListMetadata: { blank: false, lastPromptAt: null },
          ...(title === undefined ? {} : { title }),
        },
      }
    },
  } as never)
  const summaryFor = list.summaryFor.bind(list)
  vi.spyOn(list, 'summaryFor').mockImplementation((session) => {
    const summary = summaryFor(session)
    recordSummary('live', session.id)
    return summary
  })
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now)
  return { ctx, list, listSessions, stat, statOf, readTitleSnapshots, trace, observer, attach, agents, detach, clock }
}

describe('Session-list work slices', () => {
  it.each<Phase>(['live', 'cold'])('keeps cheap %s summaries in one synchronous slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }], 2)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      queueMicrotask(() => { h.trace.push('microtask') })
      betweenRows(() => { h.trace.push('immediate') })
    }

    await h.list.list()
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual([`${phase}:first`, `${phase}:middle`, `${phase}:last`, 'microtask'])
    await new Promise<void>((resolve) => { betweenRows(resolve) })
    expect(h.trace.at(-1)).toBe('immediate')
  })

  it('accumulates work across both phases and resets the deadline after waiting', async () => {
    const h = await harness([{ id: 'first', phase: 'live' }, { id: 'second', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.clock.now += 1_000
        h.trace.push('other-work')
      })
    }

    await h.list.list()
    expect(h.trace).toEqual(['live:first', 'cold:second', 'other-work', 'cold:last'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('honors an overridden budget without yielding early', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 10, 16)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    h.observer.summary = (_phase, id) => {
      if (id === 'first') betweenRows(() => { h.trace.push('other-work') })
    }
    await h.list.list()
    expect(h.trace).toEqual(['cold:first', 'cold:last', 'other-work'])
    expect(yieldWork).toHaveBeenCalledTimes(1)
  })

  it('includes skipped-record classification in the work budget', async () => {
    const h = await harness([
      { id: 'first', phase: 'cold', cwd: false },
      { id: 'second', phase: 'cold', cwd: false },
      { id: 'last', phase: 'cold', cwd: false },
    ], 0)
    const controller = new AbortController()
    const reason = new Error('stop classification')
    const get = h.ctx.sessions.get.bind(h.ctx.sessions)
    const lookup = vi.spyOn(h.ctx.sessions, 'get').mockImplementation((id) => {
      h.clock.now += 4
      if (id === brandString<SessionId>('first')) betweenRows(() => { controller.abort(reason) })
      return get(id)
    })
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(h.trace).toEqual([])
  })

  it.each(['first', 'last'])('honors synchronous cancellation in the %s cheap row without yielding', async (abortAt) => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'last', phase: 'cold' }], 0)
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const controller = new AbortController()
    const reason = new Error('stop without waiting')
    h.observer.summary = (_phase, id) => { if (id === abortAt) controller.abort(reason) }
    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(yieldWork).not.toHaveBeenCalled()
    expect(h.trace).toEqual(abortAt === 'first' ? ['cold:first'] : ['cold:first', 'cold:last'])
  })

  it('resolves default and overridden budgets', () => {
    expect(SessionController.Config({}).listWorkSliceMs).toBe(16)
    expect(SessionController.Config({ listWorkSliceMs: 32 })).toMatchObject({ listWorkSliceMs: 32 })
  })

  it('rejects the nativeOpen field that moved to workspace-files', () => {
    // @ts-expect-error -- a profile written for an earlier release can still carry the moved field.
    expect(() => SessionController.Config({ nativeOpen: false })).toThrow('expected nullable')
  })

  it('routes an overridden budget through the public Session Controller', async () => {
    const h = await harness([{ id: 'first', phase: 'cold' }, { id: 'middle', phase: 'cold' }, { id: 'last', phase: 'cold' }], 4)
    const dispose = (): void => {}
    h.ctx.provide('typert', {
      lookups: { configure: () => dispose },
      contexts: { configureHost: () => dispose },
      resources: { register: () => dispose },
    } as never)
    h.ctx.provide('fileUploads', {
      registerAgentResolver: () => dispose,
      hasInFlightUpload: () => false,
      parkResidencyReceipts: () => {},
      restoreResidencyReceipts: () => {},
      discardParkedReceipts: () => {},
    } as never)
    h.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test' }) } as never)
    h.ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
    const controller = await createSessionTestController(h.ctx, {
      listWorkSliceMs: 4,
      defaultModelSelection: () => ({ provider: 'test', model: 'test' }), cwd: '/tmp',
    })
    const yieldWork = vi.spyOn(scheduler, 'yield')
    const result = await controller.list({}, new AbortController().signal)
    expect(result.items).toHaveLength(3)
    expect(yieldWork).toHaveBeenCalledTimes(3)
  })

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid work-slice budget %s', (listWorkSliceMs) => {
    expect(() => SessionController.Config({ listWorkSliceMs })).toThrow()
  })

  it.each<Phase>(['live', 'cold'])('yields between %s summaries that each exhaust the work slice', async (phase) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    h.observer.summary = (_phase, id) => { betweenRows(() => { h.trace.push(`immediate:${id}`) }) }

    const items = await h.list.list()
    h.trace.push('resolved')

    expect(h.trace).toEqual([
      `${phase}:first`, 'immediate:first', `${phase}:middle`, 'immediate:middle',
      `${phase}:last`, 'immediate:last', 'resolved',
    ])
    expect(items.map(item => item.sessionId)).toEqual(['first', 'middle', 'last'])
  })

  it.each([
    { phase: 'live', abortAt: 'first' },
    { phase: 'live', abortAt: 'last' },
    { phase: 'cold', abortAt: 'first' },
    { phase: 'cold', abortAt: 'last' },
  ] as const)('preserves cancellation after the $abortAt $phase row', async ({ phase, abortAt }) => {
    const h = await harness([{ id: 'first', phase }, { id: 'middle', phase }, { id: 'last', phase }])
    const lookup = vi.spyOn(h.ctx.sessions, 'get')
    const controller = new AbortController()
    const reason = { cancellation: `${phase}-${abortAt}` }
    h.observer.summary = (_phase, id) => {
      if (id === abortAt) betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(abortAt === 'first'
      ? [`${phase}:first`]
      : [`${phase}:first`, `${phase}:middle`, `${phase}:last`])
    expect(h.listSessions).toHaveBeenCalledExactlyOnceWith(controller.signal, { excludeSubagentSessions: true })
    if (phase === 'live' && abortAt === 'first') {
      expect(lookup).toHaveBeenCalledExactlyOnceWith(brandString<SessionId>('first'))
    }
  })

  it('does not start cold summaries after cancellation during the last live row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }, { id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('cancel before cold phase')
    h.observer.summary = (phase) => {
      if (phase === 'live') betweenRows(() => { controller.abort(reason) })
    }

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual(['live:live'])
  })

  it('rejects a pre-aborted request before querying headers', async () => {
    const h = await harness([{ id: 'live', phase: 'live' }])
    const controller = new AbortController()
    const reason = new Error('already cancelled')
    controller.abort(reason)

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.listSessions).not.toHaveBeenCalled()
    expect(h.trace).toEqual([])
  })

  it('checks cancellation after the header query before summarizing any row', async () => {
    const h = await harness([{ id: 'cold', phase: 'cold' }])
    const controller = new AbortController()
    const reason = new Error('query cancelled')
    h.listSessions.mockImplementation(async () => {
      controller.abort(reason)
      return []
    })

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
    expect(h.trace).toEqual([])
  })

  it('returns an empty list without invoking a summary', async () => {
    const h = await harness([])
    await expect(h.list.list()).resolves.toEqual([])
    expect(h.trace).toEqual([])
  })

  it('omits cwd-less cold rows but retains cwd-less attached Sessions', async () => {
    const h = await harness([
      { id: 'omitted-first', phase: 'cold', cwd: false },
      { id: 'visible-cold', phase: 'cold' },
      { id: 'visible-live', phase: 'live', cwd: false },
      { id: 'omitted-last', phase: 'cold', cwd: false },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:visible-live', 'cold:visible-cold'])
    expect(items.map(item => item.sessionId)).toEqual(['visible-live', 'visible-cold'])
    expect(items[0]).not.toHaveProperty('cwd')
  })

  it('keeps live-before-cold stable ties despite interleaved query order', async () => {
    const h = await harness([
      { id: 'cold-a', phase: 'cold' }, { id: 'live-a', phase: 'live' },
      { id: 'cold-b', phase: 'cold' }, { id: 'live-b', phase: 'live' },
    ])

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:live-a', 'live:live-b', 'cold:cold-a', 'cold:cold-b'])
    expect(items.map(item => item.sessionId)).toEqual(['live-a', 'live-b', 'cold-a', 'cold-b'])
    expect(items.map(item => item.updatedAt)).toEqual([100, 100, 100, 100])
  })

  it('observes later attachment and status changes without reclassifying queued cold rows', async () => {
    const h = await harness([
      { id: 'queued', phase: 'cold' }, { id: 'first', phase: 'live' },
      { id: 'removed', phase: 'live' }, { id: 'promoted', phase: 'cold' },
      { id: 'status', phase: 'live' },
    ])
    h.observer.summary = (_phase, id) => {
      if (id !== 'first') return
      betweenRows(() => {
        h.detach.get('removed')!()
        h.attach('queued')
        h.attach('promoted')
        h.agents.get('first')!.status = 'running'
        h.agents.get('promoted')!.status = 'running'
        h.agents.get('status')!.status = 'running'
      })
    }

    const items = await h.list.list()

    expect(h.trace).toEqual(['live:first', 'live:promoted', 'live:status', 'cold:queued', 'cold:removed'])
    expect(items.map(({ sessionId, agentAvailable, running }) => ({ sessionId, agentAvailable, running }))).toEqual([
      { sessionId: 'first', agentAvailable: true, running: false },
      { sessionId: 'promoted', agentAvailable: true, running: true },
      { sessionId: 'status', agentAvailable: true, running: true },
      { sessionId: 'queued', agentAvailable: false, running: false },
      { sessionId: 'removed', agentAvailable: false, running: false },
    ])
    expect(h.ctx.agents.get(brandString<SessionId>('queued'))).toBeDefined()
    expect(h.ctx.sessions.get(brandString<SessionId>('removed'))).toBeUndefined()
  })
})

describe('archived Session filtering', () => {
  it('omits archived Sessions by default and returns them on request', async () => {
    const h = await harness([
      { id: 'keep-one', phase: 'cold' },
      { id: 'archived-one', phase: 'cold' },
    ], 1, 8, ['archived-one'])
    await h.list.list()
    expect(h.listSessions).toHaveBeenLastCalledWith(undefined, {
      excludeSessionIds: new Set([SessionId('archived-one')]),
      excludeSubagentSessions: true,
    })

    const all = await h.list.list(undefined, { includeArchived: true })
    expect(all.map(item => item.sessionId).sort()).toEqual(['archived-one', 'keep-one'])
    expect(h.listSessions).toHaveBeenLastCalledWith(undefined, { excludeSubagentSessions: true })
  })

  it('reuses the listing exclusions for the cold-title fold instead of relisting hidden rows', async () => {
    const h = await harness([
      { id: 'keep-one', phase: 'cold' },
      { id: 'archived-one', phase: 'cold' },
    ], 1, 8, ['archived-one'], {
      sizes: { 'keep-one': 4096 },
      titles: { 'keep-one': 'Kept title' },
    })

    const items = await h.list.list()

    expect(h.readTitleSnapshots).toHaveBeenCalledExactlyOnceWith(
      [SessionId('keep-one')], undefined, {
        excludeSessionIds: new Set([SessionId('archived-one')]),
        excludeSubagentSessions: true,
      },
    )
    expect(items.find(item => item.sessionId === 'keep-one')?.projections?.values.title).toBe('Kept title')
  })
})

describe('cold-row title backfill', () => {
  const metadata = { blank: false, lastPromptAt: null }

  it('names a cold row from its small stored log when the cache served no title', async () => {
    const h = await harness([{ id: 'named', phase: 'cold' }], 1, 8, [], {
      sizes: { named: 4096 },
      titles: { named: 'Folded from the stored log' },
    })

    const items = await h.list.list()

    expect(h.stat).toHaveBeenCalledExactlyOnceWith(SessionId('named'), undefined)
    expect(h.readTitleSnapshots).toHaveBeenCalledExactlyOnceWith(
      [SessionId('named')], undefined, { excludeSubagentSessions: true },
    )
    expect(items[0]?.projections).toEqual({
      kind: 'cached',
      asOfSeq: -1,
      values: { sessionListMetadata: metadata, title: 'Folded from the stored log' },
    })
  })

  it('skips the title reader for large and unknown-size artifacts', async () => {
    const h = await harness([
      { id: 'large', phase: 'cold' },
      { id: 'unknown', phase: 'cold' },
    ], 1, 8, [], {
      sizes: { large: 8 * 1024 * 1024, unknown: undefined },
      titles: { large: 'never read', unknown: 'never read' },
    })

    const items = await h.list.list()

    expect(h.stat).toHaveBeenCalledTimes(2)
    expect(h.readTitleSnapshots).not.toHaveBeenCalled()
    expect(items.map(item => item.projections?.values.title)).toEqual([undefined, undefined])
    expect(items.map(item => item.blank)).toEqual([false, false])
  })

  it('keeps a cached title and never reads the stored log for it', async () => {
    const h = await harness([{ id: 'cached', phase: 'cold' }], 1, 8, [], {
      sizes: { cached: 4096 },
      titles: { cached: 'backfilled competitor' },
      cachedTitles: { cached: 'Cached title' },
    })

    const items = await h.list.list()

    expect(h.stat).not.toHaveBeenCalled()
    expect(h.readTitleSnapshots).not.toHaveBeenCalled()
    expect(items[0]?.projections?.values.title).toBe('Cached title')
  })

  it('isolates a failed size read to its own row', async () => {
    const h = await harness([
      { id: 'broken', phase: 'cold' },
      { id: 'named', phase: 'cold' },
    ], 1, 8, [], { sizes: { named: 4096 }, titles: { named: 'Named title' } })
    h.stat.mockImplementation(async (id) => {
      if (id === SessionId('broken')) throw new Error('metadata unavailable')
      return h.statOf(id)
    })

    const items = await h.list.list()

    expect(items).toHaveLength(2)
    expect(h.readTitleSnapshots).toHaveBeenCalledExactlyOnceWith(
      [SessionId('named')], undefined, { excludeSubagentSessions: true },
    )
    expect(items.map(item => item.projections?.values.title)).toEqual([undefined, 'Named title'])
  })

  it('does not backfill a title the deployment excluded from list hints', async () => {
    const h = await harness([{ id: 'excluded', phase: 'cold' }], 1, 8, [], {
      sizes: { excluded: 4096 },
      titles: { excluded: 'Excluded title' },
    }, ['title'])

    const items = await h.list.list()

    expect(h.stat).not.toHaveBeenCalled()
    expect(h.readTitleSnapshots).not.toHaveBeenCalled()
    expect(items[0]?.projections?.values.title).toBeUndefined()
  })

  it('backs off at most sixteen rows per listing, newest first', async () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({ id: `row-${String(index)}`, phase: 'cold' as const }))
    const h = await harness(rows, 1, 8, [], {
      sizes: Object.fromEntries(rows.map(row => [row.id, 4096])),
      titles: Object.fromEntries(rows.map(row => [row.id, `Title ${row.id}`])),
    })

    await h.list.list()

    expect(h.stat).toHaveBeenCalledTimes(16)
    expect(h.readTitleSnapshots).toHaveBeenCalledTimes(1)
    expect(h.readTitleSnapshots.mock.calls[0]?.[0]).toEqual(rows.slice(0, 16).map(row => SessionId(row.id)))
  })

  it('does not refold a title whose artifact is unchanged, and refolds one that changed', async () => {
    const sizes: Record<string, number> = { stable: 4096, changed: 4096 }
    const h = await harness([
      { id: 'stable', phase: 'cold' },
      { id: 'changed', phase: 'cold' },
    ], 1, 8, [], { sizes, titles: { stable: 'Stable title', changed: 'Changed title' } })

    const first = await h.list.list()
    expect(h.readTitleSnapshots).toHaveBeenCalledTimes(1)
    expect(first.map(item => item.projections?.values.title)).toEqual(['Stable title', 'Changed title'])

    const second = await h.list.list()
    expect(h.stat).toHaveBeenCalledTimes(4)
    expect(h.readTitleSnapshots).toHaveBeenCalledTimes(1)
    expect(second.map(item => item.projections?.values.title)).toEqual(['Stable title', 'Changed title'])

    // The artifact grew, so its memoized fold no longer describes it.
    sizes.changed = 8192
    const third = await h.list.list()
    expect(h.readTitleSnapshots).toHaveBeenCalledTimes(2)
    expect(h.readTitleSnapshots).toHaveBeenLastCalledWith(
      [SessionId('changed')], undefined, { excludeSubagentSessions: true },
    )
    expect(third.map(item => item.projections?.values.title)).toEqual(['Stable title', 'Changed title'])
  })

  it('retries a title read that failed instead of memoizing the failure', async () => {
    const h = await harness([{ id: 'flaky', phase: 'cold' }], 1, 8, [], {
      sizes: { flaky: 4096 },
      titles: { flaky: 'Recovered title' },
    })
    h.readTitleSnapshots.mockImplementationOnce(async (ids: readonly SessionId[]) =>
      ids.map(id => ({ sessionId: id, status: 'rejected' as const, reason: new Error('read failed') })))

    const first = await h.list.list()
    expect(first[0]?.projections?.values.title).toBeUndefined()

    const second = await h.list.list()
    expect(h.readTitleSnapshots).toHaveBeenCalledTimes(2)
    expect(second[0]?.projections?.values.title).toBe('Recovered title')
  })

  it('propagates cancellation raised during the stored title read', async () => {
    const h = await harness([{ id: 'named', phase: 'cold' }], 1, 8, [], {
      sizes: { named: 4096 },
      titles: { named: 'Named title' },
    })
    const controller = new AbortController()
    const reason = new Error('cancel during title read')
    h.readTitleSnapshots.mockImplementation(async () => {
      controller.abort(reason)
      return []
    })

    await expect(h.list.list(controller.signal)).rejects.toBe(reason)
  })
})

describe('Session-list cold rows through the asynchronous cache face', () => {
  /** Rows backed by a cache whose asynchronous reads are held until released. */
  async function asyncHarness(
    ids: readonly string[],
    concurrency: number,
    failing: ReadonlySet<string> = new Set(),
    options: { absent?: boolean; excludeTitle?: boolean } = {},
  ) {
    const ctx = new Context()
    contexts.add(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
    const list = new ApiSessionList(ctx, 8, new Set(options.excludeTitle === true ? ['title'] : []), concurrency)
    await list.initialize()
    const records: SessionRecord[] = []
    for (const id of ids) {
      const session = await createUnpublishedSession(ctx, {
        id: brandString<SessionId>(id),
        meta: { createdAt: 100, cwd: resolve('list-scheduling-fixture') },
      })
      records.push({ header: session.header, live: false, persisted: true })
    }
    ctx.provide('sessionQuery', {
      listSessions: async () => records,
      getListMetadata: () => ({ blank: true, lastPromptAt: null }),
      readTitleSnapshots: async () => [],
    } as never)
    let inFlight = 0
    let maxInFlight = 0
    const pending: (() => void)[] = []
    const started: string[] = []
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: () => { throw new Error('the asynchronous face must serve cold rows') },
      cachedSnapshotAsync: async (header: SessionRecord['header']) => {
        started.push(String(header.id))
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise<void>((resolve) => { pending.push(resolve) })
        inFlight -= 1
        if (failing.has(String(header.id))) throw new Error('unreadable record')
        if (options.absent === true) return undefined
        return { asOfSeq: -1, values: { title: `cached ${String(header.id)}`, sessionListMetadata: { blank: false, lastPromptAt: null } }, meta: {} }
      },
    } as never)
    // A record written under an earlier Session format still lends its title
    // through the projection registry's header-only cache read.
    vi.spyOn(ctx.sessionProjections, 'getProjectionsFromCache').mockImplementation(
      header => ({ asOfSeq: -1, values: { title: `previous ${String(header.id)}` }, meta: {} }),
    )
    const release = async (): Promise<void> => {
      for (;;) {
        await new Promise<void>((resolve) => { setImmediate(resolve) })
        const next = pending.splice(0)
        if (next.length === 0) return
        for (const resolve of next) resolve()
      }
    }
    return { ctx, list, started, release, maxInFlight: () => maxInFlight, pending }
  }

  it('reads cold cache records concurrently up to the configured bound and keeps row order', async () => {
    const h = await asyncHarness(['a', 'b', 'c', 'd', 'e'], 2)
    const listing = h.list.list()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(h.started).toEqual(['a', 'b'])
    await h.release()
    const items = await listing
    expect(h.maxInFlight()).toBe(2)
    expect(items.map(item => item.sessionId)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(items.map(item => item.projections?.values.title)).toEqual(['cached a', 'cached b', 'cached c', 'cached d', 'cached e'])
  })

  it('serves a row whose cache read fails without its projections', async () => {
    const h = await asyncHarness(['good', 'bad'], 4, new Set(['bad']))
    const warn = vi.spyOn(h.ctx.logger, 'warn').mockImplementation(() => {})
    const listing = h.list.list()
    await h.release()
    const items = await listing
    expect(items.find(item => item.sessionId === 'bad')?.projections).toBeUndefined()
    expect(items.find(item => item.sessionId === 'good')?.projections?.values.title).toBe('cached good')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"bad" failed'))
  })

  it('stops reading after cancellation and rejects with its reason', async () => {
    const h = await asyncHarness(['a', 'b', 'c'], 1)
    const controller = new AbortController()
    const reason = new Error('stop the listing')
    const listing = h.list.list(controller.signal)
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    controller.abort(reason)
    const outcome = expect(listing).rejects.toBe(reason)
    await h.release()
    await outcome
    expect(h.started).toEqual(['a'])
  })

  it('falls back to the predecessor title without a current record unless titles are excluded', async () => {
    for (const excludeTitle of [false, true]) {
      const h = await asyncHarness(['older'], 2, new Set(), { absent: true, excludeTitle })
      const listing = h.list.list()
      await h.release()
      const [item] = await listing
      expect(item?.projections?.values.title).toBe(excludeTitle ? undefined : 'previous older')
    }
  })

  it('serves a synchronous cache row whose read throws without its projections', async () => {
    const h = await harness([{ id: 'broken', phase: 'cold' }])
    vi.spyOn(h.ctx.sessionProjectionCache, 'cachedSnapshot').mockImplementation(() => { throw new Error('unreadable record') })
    const warn = vi.spyOn(h.ctx.logger, 'warn').mockImplementation(() => {})
    const [item] = await h.list.list()
    expect(item?.projections).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"broken" failed'))
  })
  it('resolves and validates the read concurrency', () => {
    expect(SessionController.Config({}).listCacheReadConcurrency).toBe(16)
    expect(SessionController.Config({ listCacheReadConcurrency: 4 }).listCacheReadConcurrency).toBe(4)
    for (const listCacheReadConcurrency of [0, -1, 1.5]) {
      expect(() => SessionController.Config({ listCacheReadConcurrency })).toThrow()
    }
  })

  it('memoizes confirmed-untitled cold sessions by artifact size and refolds when size changes', async () => {
    const sizes: Record<string, number> = { untitled: 512 }
    const h = await harness(
      [{ id: 'untitled', phase: 'cold' }],
      10,
      0,
      [],
      { sizes, titles: {} },
    )
    const readTitleSnapshots = vi.spyOn(h.ctx.sessionQuery, 'readTitleSnapshots').mockImplementation(
      async (ids: readonly SessionId[]) => ids.map(sessionId => ({
        sessionId,
        status: 'fulfilled' as const,
        value: { session: buildSessionHeader(sessionId, { createdAt: 100, cwd: resolve('list-scheduling-fixture') }) },
      })),
    )
    await h.list.list()
    expect(readTitleSnapshots).toHaveBeenCalledTimes(1)
    // Second list with unchanged artifact size reuses the memoized absence without re-reading the log.
    await h.list.list()
    expect(readTitleSnapshots).toHaveBeenCalledTimes(1)
    // Once the artifact grows, the title fold runs again.
    sizes.untitled = 1024
    await h.list.list()
    expect(readTitleSnapshots).toHaveBeenCalledTimes(2)
  })
})
