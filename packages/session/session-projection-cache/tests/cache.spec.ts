/**
 * SessionProjectionCache behavior: mandatory-point writes (turn/end, detach),
 * count/interval throttling between them, fail-soft durability (a failed
 * write logs and stays stale, never throws into the event path), and the
 * synchronous cached listing read served through the persisted Session data
 * provider and the projection registry. The durable medium is the
 * `session_projcache` storage domain in per-record layout: one
 * version-stamped document per session under the json backend root at
 * `<root>/session_projcache/sessions/<id>.json`. Reads never touch the
 * medium — they come from the domain's in-memory tables, which writes mutate
 * only after durability.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import {
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  type SessionId,
  type SessionResumeState,
  SessionLogOffset,
  SessionSeq,
  type SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { Session as SessionInterface } from '@deepseek-ai/dsh-session'
import { ArraySessionData, ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ProjectionDefinition, ProjectionKeySelection, ProjectionStateMeta } from '@deepseek-ai/dsh-session-projection'
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'
import Storage from '@deepseek-ai/dsh-storage'
import {
  apply as storageJsonApply, Config as storageJsonConfig, inject as storageJsonInject, name as storageJsonName,
} from '@deepseek-ai/dsh-storage-json'
import {
  apply as storageDomainApply, Config as storageDomainConfig, inject as storageDomainInject, name as storageDomainName,
} from '@deepseek-ai/dsh-storage-domain'
import SessionProjectionCache, {
  DEFAULT_COMPACTION_BATCH_SIZE,
  DEFAULT_COMPACTION_INTERVAL_MS,
  DEFAULT_COMPACTION_START_DELAY_MS,
  DEFAULT_MAX_RETAINED_BYTES,
} from '../src/index.ts'
import { checkpointRecord, projectionCacheDomainSpec } from '../src/spec.ts'
import type { CheckpointRecord } from '../src/spec.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import type {} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { createDetachedSession, createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'cache-test/marks': { marks: string[] }
    'cache-test/secondary-marks': { marks: string[] }
    'cache-test/marks3': { marks: string[] }
    'cache-test/summary-excluded': SessionProjectionSummaryExcluded<{ n: number }>
    title: string | null
    sessionListMetadata: ListMetadataState
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'cache-test/mark': { marks: string[] }
  }

  interface OutOfBandSessionEventMap {
    'cache-test/mark': true
  }
}

type MarksState = { marks: string[] } | null
type ListMetadataState = { readonly blank: boolean; readonly lastPromptAt: number | null }
const marksUnit = (stateVersion = 1) => ({
  key: 'cache-test/marks',
  stateSchema: z.object({ marks: z.array(z.string()) }).nullable(),
  init: () => null,
  apply: (state, event) => (event.type === 'cache-test/mark' ? (event).data : state),
  wire: {
    viewSchema: z.object({ marks: z.array(z.string()) }),
    view: state => state ?? { marks: [] },
  },
  stateVersion,
}) satisfies ProjectionDefinition<'cache-test/marks', MarksState>

const marks3Unit = {
  key: 'cache-test/marks3',
  stateSchema: z.object({ marks: z.array(z.string()) }).nullable(),
  init: () => null,
  apply: state => state,
  wire: {
    viewSchema: z.object({ marks: z.array(z.string()) }),
    view: state => state ?? { marks: [] },
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'cache-test/marks3', MarksState>

const secretUnit = {
  key: 'cache-test/secret',
  stateSchema: z.string(),
  init: () => '',
  apply: state => state,
  stateVersion: 1,
} satisfies ProjectionDefinition<'cache-test/secret', string>

const secondaryMarksUnit = {
  key: 'cache-test/secondary-marks',
  stateSchema: z.object({ marks: z.array(z.string()) }).nullable(),
  init: () => null,
  apply: (state, event) => event.type === 'cache-test/mark' ? event.data : state,
  wire: {
    viewSchema: z.object({ marks: z.array(z.string()) }),
    view: state => state ?? { marks: [] },
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'cache-test/secondary-marks', MarksState>

/** A summary-excluded unit: its rows must never reach the summary block. */
const summaryExcludedUnit = {
  key: 'cache-test/summary-excluded',
  stateSchema: z.object({ n: z.number() }),
  init: () => ({ n: 0 }),
  apply: state => state,
  wire: { viewSchema: z.object({ n: z.number() }), view: state => state, summary: false },
  stateVersion: 1,
} satisfies ProjectionDefinition<'cache-test/summary-excluded', { n: number }>

/** Mirrors the shipped title unit's storage face (stateVersion 1, bare-string state) and its latest-wins fold. */
const titleUnit = {
  key: 'title',
  stateSchema: z.string().nullable(),
  init: () => null,
  apply: (state, event) => (event.type === 'session/title' ? event.data.title : state),
  wire: { viewSchema: z.string().nullable(), view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'title', string | null>

/** Mirrors the shipped list-metadata unit's storage face (stateVersion 1). */
const listMetadataUnit = {
  key: 'sessionListMetadata',
  stateSchema: z.object({ blank: z.boolean(), lastPromptAt: z.number().nullable() }),
  init: (): ListMetadataState => ({ blank: true, lastPromptAt: null }),
  apply: state => state,
  wire: {
    viewSchema: z.object({ blank: z.boolean(), lastPromptAt: z.number().nullable() }),
    view: state => state,
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'sessionListMetadata', ListMetadataState>

/** One session's record document on the per-record medium. */
const recordPath = (root: string, id: Session['id']): string =>
  join(root, projectionCacheDomainSpec.name, 'sessions', `${String(id)}.json`)

/** Header shape for cached snapshot calls. */
const headerOf = (id: SessionId, createdAt = 0, cwd?: string): SessionHeader =>
  ({ version: SESSION_FORMAT_VERSION, id, createdAt, isSeeded: false, ...cwd === undefined ? {} : { cwd } })

/** Read-only data over a stored log under `header` with the given inherited cut, as a read open builds it. */
const dataOf = (ctx: Context, header: SessionHeader, events: SessionEvent[], inheritedEventCount: SessionLogOffset) =>
  new ReadonlyArraySessionData(checkSessionLog(header.id, header, events, inheritedEventCount, 'detached'), ctx.sessionData)

/** A restored Session over a complete log, as a stored read open builds one. */
const restoredSession = (
  ctx: Context,
  header: SessionHeader,
  events: readonly SessionEvent[],
  inheritedEventCount = SessionLogOffset(0),
): SessionInterface => Session.fromData(new ArraySessionData(
  checkSessionLog(header.id, header, events, inheritedEventCount, 'shared-frozen'),
  ctx.sessionData,
), { mode: 'restore' })

/**
 * A window-restored Session whose in-memory window starts at `floor`: earlier
 * events load on demand from the supplied prefix, as a windowed write open
 * builds one.
 */
const windowSession = (
  ctx: Context,
  header: SessionHeader,
  events: readonly SessionEvent[],
  floor: SessionLogOffset,
  resume: SessionResumeState,
): SessionInterface => Session.fromData(new ArraySessionData(
  { header, events: [...events.slice(floor)], inheritedEventCount: SessionLogOffset(0) },
  ctx.sessionData,
  { base: floor, resume, loadPrefix: () => ({ events: events.slice(0, floor), eventState: 'shared-frozen' }) },
), { mode: 'restore' })

/** The zero-I/O listing read: the stored rows the cache accepts for `header`, decoded and viewed. */
const cachedSnapshot = (
  ctx: Context, header: SessionHeader, keys?: ProjectionKeySelection, options?: { acceptLowerFormatVersion?: boolean },
) => ctx.sessionProjections.getProjectionsFromCache(header, keys, options)

/** The meta a cached block reports for one served row: the row's own seq and version, never failed. */
const rowMeta = (seq: number, stateVersion = 1): ProjectionStateMeta =>
  ({ seq: seq as SessionSeqCursor, stateVersion, registered: true, error: false })

interface HarnessOptions {
  root?: string
  config?: {
    writeEveryEvents: number
    writeIntervalMs: number
    auditChunkSize?: number
    liveTrimMinResidentEvents?: number
    liveTrimMinReclaimEvents?: number
  }
  stateVersion?: number
  /** Register no projection unit. */
  noUnits?: boolean
  /** Mount the JSONL persistence backend under `<root>/sessions`, so Sessions can be stored and reopened. */
  persistence?: boolean
}

const contexts: Context[] = []
const roots: string[] = []

async function harness(options: HarnessOptions = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  // The cache opens its domain through the storage stack; the json backend
  // lands the per-record tree under this tmp root.
  await ctx.plugin(Storage)
  await ctx.plugin({ name: storageJsonName, inject: storageJsonInject, apply: storageJsonApply, Config: storageJsonConfig }, { root })
  await ctx.plugin({ name: storageDomainName, inject: storageDomainInject, apply: storageDomainApply, Config: storageDomainConfig }, { backend: 'json' })
  await ctx.plugin(SessionStore)
  if (options.persistence === true) await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  if (options.noUnits !== true) await ctx.sessionProjections.register(marksUnit(options.stateVersion))
  const fiber = await ctx.plugin(SessionProjectionCache, options.config ?? { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  return { ctx, root, fiber, cache: ctx.sessionProjectionCache }
}

const mark = (session: SessionInterface, marks: string[]): SessionEvent =>
  session.append('cache-test/mark', { marks })

const endTurn = (session: SessionInterface): SessionEvent =>
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

/** Resolve after this Session's next durable cache replacement. */
function whenWritten(ctx: Context, id: SessionId): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('domain/changed', (change) => {
      if (change.domain !== projectionCacheDomainSpec.name
        || change.table !== 'sessions' || change.key !== id || change.operation !== 'put') return
      dispose()
      resolve()
    })
  })
}

/** Register the secondary unit on its own fiber, so a test can release it before a Session detaches. */
function releasableSecondaryUnit(ctx: Context) {
  return ctx.plugin(Object.assign(async (inner: Context) => {
    await inner.sessionProjections.register(secondaryMarksUnit)
  }, { inject: ['sessionProjections'] }))
}

/** Create a Session owned by its own fiber; disposing `owner` detaches it. */
async function ownedSession(ctx: Context, id: SessionId) {
  let session: SessionInterface | undefined
  const owner = await ctx.plugin(Object.assign(async (inner: Context) => {
    session = await createLiveSession(inner, { id })
  }, { inject: ['sessions'] }))
  if (session === undefined) throw new Error('session was not created')
  return { session, owner }
}

/** The stored record for one session id (undefined = absent or unreadable). */
async function storedRecord(root: string, id: Session['id']): Promise<CheckpointRecord | undefined> {
  try {
    const document = JSON.parse(await readFile(recordPath(root, id), 'utf8')) as { record: unknown }
    return checkpointRecord.parse(document.record)
  } catch {
    return undefined
  }
}

/** The stored rows for one session id (undefined = absent or unreadable). */
async function storedRows(root: string, id: Session['id']): Promise<CheckpointRecord['rows'] | undefined> {
  return (await storedRecord(root, id))?.rows
}

/** Pre-seed one session's record document with a stored checkpoint record. */
async function seedRecord(
  root: string,
  id: string,
  rows: CheckpointRecord['rows'],
  identity: CheckpointRecord['identity'] = {
    formatVersion: SESSION_FORMAT_VERSION,
    createdAt: 0,
    isSeeded: false,
    inheritedEventCount: SessionLogOffset(0),
  },
): Promise<void> {
  const path = recordPath(root, brandString<SessionId>(id))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ version: projectionCacheDomainSpec.version, record: { identity, rows } }))
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })))
})

describe('SessionProjectionCache write policy', () => {
  it('writes a durable checkpoint at turn/end (mandatory point)', async () => {
    const { ctx, root } = await harness()
    // The interval cannot substitute for the mandatory turn/end trigger.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const id = brandString<SessionId>('turn-end')
    const created = whenWritten(ctx, id)
    const session = await createLiveSession(ctx, { id })
    mark(session, ['a'])
    // The mark is throttled, so the creation cut has no marks folded.
    await created
    expect((await storedRows(root, session.id))?.['cache-test/marks']?.seq).toBe(-1)
    const written = whenWritten(ctx, id)
    const end = endTurn(session)
    await written
    expect((await storedRows(root, session.id))?.['cache-test/marks'])
      .toEqual({ ver: 1, seq: end.seq, val: { marks: ['a'] } })
  })

  it('writes a checkpoint at session creation, capturing the seed-derived cut', async () => {
    const { ctx, root } = await harness()
    // A forked child seeded with its ancestor's title-like event: no
    // conversation follows, yet the creation write must capture the fold so
    // a crash or a live-held fork still lists the derived value.
    const id = brandString<SessionId>('seeded')
    const created = whenWritten(ctx, id)
    const session = await createLiveSession(ctx, {
      id,
      seed: [{ type: 'cache-test/mark', seq: 0, time: 1, data: { marks: ['seed'] } }] as SessionEvent[],
    })
    await created
    expect((await storedRows(root, session.id))?.['cache-test/marks']?.val)
      .toEqual({ marks: ['seed'] })
  })

  it('writes at session disposal (detach, the live-to-cold moment)', async () => {
    const { ctx, root } = await harness()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const id = brandString<SessionId>('detach')
    const created = whenWritten(ctx, id)
    // Sessions dispose with their owning fiber: create in a child plugin.
    let session: SessionInterface | undefined
    const owner = await ctx.plugin(Object.assign(async (inner: Context) => {
      session = await createLiveSession(inner, { id })
    }, { inject: ['sessions'] }))
    if (session === undefined) throw new Error('session was not created')
    await created
    mark(session, ['live'])
    const written = whenWritten(ctx, id)
    await owner.dispose()
    await written
    expect((await storedRows(root, id))?.['cache-test/marks']?.val).toEqual({ marks: ['live'] })
  })

  it('writes the last state of a unit released before the detach write', async () => {
    const { ctx, root } = await harness()
    const unitOwner = await releasableSecondaryUnit(ctx)
    const id = brandString<SessionId>('released-exact')
    const created = whenWritten(ctx, id)
    const { session, owner } = await ownedSession(ctx, id)
    await created
    mark(session, ['a'])
    const ended = whenWritten(ctx, id)
    const end = endTurn(session)
    await ended
    // A plugin unloading ahead of the Sessions it describes releases its unit first.
    await unitOwner.dispose()
    const detached = whenWritten(ctx, id)
    await owner.dispose()
    await detached
    expect(await storedRows(root, id)).toEqual({
      'cache-test/marks': { ver: 1, seq: end.seq, val: { marks: ['a'] } },
      'cache-test/secondary-marks': { ver: 1, seq: end.seq, val: { marks: ['a'] } },
      '$resume': expect.objectContaining({ ver: 1 }),
    })
  })

  it('writes the live Session resume state and plans a window restore from it', async () => {
    const { ctx } = await harness()
    const id = brandString<SessionId>('window-plan')
    const created = whenWritten(ctx, id)
    const { session, owner } = await ownedSession(ctx, id)
    await created
    mark(session, ['before the series'])
    session.append('request/header', { reason: 'initial', header: { config: { provider: 'test', model: 'test' } } })
    mark(session, ['a'])
    const ended = whenWritten(ctx, id)
    const end = endTurn(session)
    await ended
    const plan = ctx.sessionProjectionCache.windowResume(id)
    expect(plan?.floor).toBeGreaterThan(0)
    expect(plan?.resume).toEqual(session.resumeState())
    expect(plan?.resume.throughSeq).toBe(end.seq)
    // Every unit row sits at the end cut, so the unit anchor is the end itself.
    expect(plan?.floor).toBe(Math.min(Session.resumeWindowFloor(session.resumeState()), end.seq))
    expect(plan?.matches(session.header, session.inheritedEventCount)).toBe(true)
    expect(plan?.matches({ ...session.header, createdAt: session.header.createdAt + 1 }, session.inheritedEventCount)).toBe(false)
    const events = await session.readEvents()
    const floor = plan!.floor
    const restored = windowSession(ctx, session.header, events, floor, plan!.resume)
    expect(ctx.sessionProjectionCache.hydratePrepared(restored, events.slice(floor), floor).values)
      .toEqual(ctx.sessionProjectionCache.hydratePrepared(
        restoredSession(ctx, session.header, events), events,
      ).values)
    const unknownId = brandString<SessionId>('unknown')
    expect(() => ctx.sessionProjectionCache.hydratePrepared(
      restoredSession(ctx, { ...session.header, id: unknownId }, events),
      events.slice(1), SessionLogOffset(1),
    )).toThrow('re-read from seq 0')
    await owner.dispose()
  })

  it('plans a window from the resume state alone when no projection unit is live', async () => {
    const { ctx } = await harness({ noUnits: true })
    const id = brandString<SessionId>('window-plan-no-units')
    const created = whenWritten(ctx, id)
    const { session, owner } = await ownedSession(ctx, id)
    await created
    session.append('request/header', { reason: 'initial', header: { config: { provider: 'test', model: 'test' } } })
    const ended = whenWritten(ctx, id)
    endTurn(session)
    await ended
    expect(ctx.sessionProjectionCache.windowResume(id)?.floor).toBe(Session.resumeWindowFloor(session.resumeState()))
    await owner.dispose()
  })

  it('plans no window restore while a registered checkpoint extension has no row', async () => {
    const { ctx } = await harness()
    const id = brandString<SessionId>('window-plan-extension')
    const created = whenWritten(ctx, id)
    const { session, owner } = await ownedSession(ctx, id)
    await created
    session.append('request/header', { reason: 'initial', header: { config: { provider: 'test', model: 'test' } } })
    const ended = whenWritten(ctx, id)
    endTurn(session)
    await ended
    expect(ctx.sessionProjectionCache.windowResume(id)).toBeDefined()
    const unregister = ctx.sessionProjections.registerCheckpointExtension('later-plugin', { version: 1, export: () => 1 })
    expect(ctx.sessionProjectionCache.windowResume(id)).toBeUndefined()
    unregister()
    await owner.dispose()
  })
  it('plans no window restore without a usable resume row', async () => {
    const first = await harness()
    const id = brandString<SessionId>('window-plan-refused')
    expect(first.ctx.sessionProjectionCache.windowResume(id)).toBeUndefined()
    const created = whenWritten(first.ctx, id)
    const { session, owner } = await ownedSession(first.ctx, id)
    await created
    mark(session, ['a'])
    const detached = whenWritten(first.ctx, id)
    await owner.dispose()
    await detached
    const record = await storedRecord(first.root, id)
    const row = record!.rows['$resume']!
    const unitRows = Object.fromEntries(Object.entries(record!.rows).filter(([key]) => key !== '$resume'))
    for (const resumeRow of [undefined, { ...row, ver: 2 }, { ...row, val: { version: 9 } }, { ...row, seq: SessionSeq(row.seq + 1) }]) {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      await seedRecord(root, id, resumeRow === undefined ? unitRows : { ...unitRows, '$resume': resumeRow }, record!.identity)
      const { ctx } = await harness({ root })
      expect(ctx.sessionProjectionCache.windowResume(id)).toBeUndefined()
    }
  })

  it('keeps a released unit at the event it reached while later events advance the live units', async () => {
    const { ctx, root } = await harness()
    const unitOwner = await releasableSecondaryUnit(ctx)
    const id = brandString<SessionId>('released-behind')
    const created = whenWritten(ctx, id)
    const { session, owner } = await ownedSession(ctx, id)
    await created
    mark(session, ['a'])
    const ended = whenWritten(ctx, id)
    const end = endTurn(session)
    await ended
    await unitOwner.dispose()
    const later = mark(session, ['b'])
    const detached = whenWritten(ctx, id)
    await owner.dispose()
    await detached
    expect(await storedRows(root, id)).toEqual({
      'cache-test/marks': { ver: 1, seq: later.seq, val: { marks: ['b'] } },
      'cache-test/secondary-marks': { ver: 1, seq: end.seq, val: { marks: ['a'] } },
      '$resume': expect.objectContaining({ ver: 1 }),
    })
  })

  it('drops a stored row whose unit this process never registered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const meta = headerOf(brandString<SessionId>('carried'), 9)
    await seedRecord(root, meta.id, {
      'cache-test/marks': { ver: 1, seq: -1, val: null },
      'cache-test/secret': { ver: 1, seq: -1, val: 'written by another composition' },
    }, {
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: 9,
      isSeeded: false,
      inheritedEventCount: SessionLogOffset(0),
    })
    const { ctx } = await harness({ root })
    const events: SessionEvent[] = [{ type: 'cache-test/mark', seq: SessionSeq(0), time: 0, data: { marks: ['cold'] } }]
    const written = whenWritten(ctx, meta.id)
    // A seeded creation closes the seed with its `session/end-seed` marker, so the creation cut sits at seq 1.
    await createLiveSession(ctx, { id: meta.id, seed: events, meta: { createdAt: 9 } })
    await written
    expect(await storedRows(root, meta.id)).toEqual({
      'cache-test/marks': { ver: 1, seq: 1, val: { marks: ['cold'] } },
      '$resume': expect.objectContaining({ ver: 1 }),
    })
  })

  it('never keeps a stored row of another lifecycle under the same Session id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const id = brandString<SessionId>('recreated')
    // Same id and cut as the Session created below, but another creation time.
    await seedRecord(root, id, {
      'cache-test/secondary-marks': { ver: 1, seq: -1, val: { marks: ['foreign'] } },
    }, {
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: 1,
      isSeeded: false,
      inheritedEventCount: SessionLogOffset(0),
    })
    const { ctx } = await harness({ root })
    const created = whenWritten(ctx, id)
    await createLiveSession(ctx, { id })
    await created
    expect(await storedRows(root, id)).toEqual({
      'cache-test/marks': { ver: 1, seq: -1, val: null },
    })
  })

  it('flushes when the in-turn event count reaches the configured threshold', async () => {
    const { ctx, root } = await harness({ config: { writeEveryEvents: 3, writeIntervalMs: 60_000 } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const id = brandString<SessionId>('count')
    const created = whenWritten(ctx, id)
    const session = await createLiveSession(ctx, { id })
    mark(session, ['1'])
    mark(session, ['2'])
    await created
    expect((await storedRows(root, id))?.['cache-test/marks'])
      .toEqual({ ver: 1, seq: -1, val: null }) // still the creation cut
    const written = whenWritten(ctx, id)
    mark(session, ['3'])
    await written
    expect((await storedRows(root, id))?.['cache-test/marks']?.val).toEqual({ marks: ['3'] })
  })

  it('flushes on the configured interval when the count threshold is not reached', async () => {
    const { ctx, cache } = await harness({ config: { writeEveryEvents: 100, writeIntervalMs: 20 } })
    const write = vi.spyOn(cache, 'write').mockResolvedValue()
    vi.useFakeTimers()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('interval') })
    write.mockClear()
    mark(session, ['slow'])
    await vi.advanceTimersByTimeAsync(19)
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(write).toHaveBeenCalledExactlyOnceWith(session)
  })

  it('write() on a never-dirty session checkpoints directly and rejects a non-JSON unit state', async () => {
    const { ctx, root } = await harness()
    // Never dirtied: no events — write() still lands the init-derived cut.
    const clean = await createLiveSession(ctx, { id: brandString<SessionId>('clean-write') })
    await ctx.sessionProjectionCache.write(clean)
    expect((await storedRows(root, clean.id))?.['cache-test/marks']).toEqual({ ver: 1, seq: -1, val: null })
    // A unit whose state violates the plain-JSON contract fails the write loud.
    await ctx.sessionProjections.register({
      key: 'cache-test/marks2',
      stateSchema: z.custom<Map<string, string>>(() => true),
      init: () => new Map<string, string>(),
      apply: state => state,
      stateVersion: 1,
    })
    await expect(ctx.sessionProjectionCache.write(clean)).rejects.toThrow('not losslessly JSON-serializable')
  })

  it('keeps the captured live cut detached while waiting for log durability', async () => {
    const { ctx, root, cache } = await harness()
    const state = { marks: [] as string[] }
    void ctx.sessionProjections.register({
      key: 'cache-test/mutable',
      stateSchema: z.object({ marks: z.array(z.string()) }),
      init: () => state,
      apply(current, event) {
        if (event.type === 'cache-test/mark') current.marks.push(...event.data.marks)
        return current
      },
      stateVersion: 1,
    })
    const id = brandString<SessionId>('captured-before-flush')
    const created = whenWritten(ctx, id)
    const session = await createLiveSession(ctx, { id })
    await created
    mark(session, ['captured'])
    const capturedSeq = session.seq - 1
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = vi.spyOn(ctx.sessions, 'flush').mockImplementationOnce(async () => {
      entered.resolve(undefined)
      await release.promise
      return true
    })
    const writing = cache.write(session)
    try {
      await entered.promise
      mark(session, ['later'])
      expect(state.marks).toEqual(['captured', 'later'])
      expect((await storedRows(root, id))?.['cache-test/mutable']?.val).toEqual({ marks: [] })
      release.resolve(undefined)
      await writing
      expect((await storedRows(root, id))?.['cache-test/mutable']).toEqual({
        ver: 1, seq: capturedSeq, val: { marks: ['captured'] },
      })
    } finally {
      release.resolve(undefined)
      await writing
      flush.mockRestore()
    }
  })

  it('detaches cold write-back before returning control to the log owner', async () => {
    const { ctx, root, cache } = await harness()
    const header = headerOf(brandString<SessionId>('cold-owned-input'), 20)
    const marks = ['captured']
    const events: SessionEvent[] = [{
      type: 'cache-test/mark', seq: SessionSeq(0), time: 20, data: { marks },
    }]
    const written = whenWritten(ctx, header.id)
    cache.coldSnapshot(header, SessionLogOffset(0), events)
    marks.push('caller-change')
    await written
    expect((await storedRows(root, header.id))?.['cache-test/marks']).toEqual({
      ver: 1, seq: 0, val: { marks: ['captured'] },
    })
  })

  it('rejects a non-JSON cold checkpoint without failing the synchronous cold read', async () => {
    const { ctx, root, cache } = await harness()
    void ctx.sessionProjections.register({
      key: 'cache-test/marks2',
      stateSchema: z.custom<Map<string, string>>(() => true),
      init: () => new Map<string, string>(),
      apply: state => state,
      stateVersion: 1,
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const header = headerOf(brandString<SessionId>('invalid-cold-checkpoint'), 30)
    expect(cache.coldSnapshot(header, SessionLogOffset(0), [])).toBeDefined()
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not losslessly JSON-serializable'))
    })
    expect(await storedRecord(root, header.id)).toBeUndefined()
  })

  it('plugin disposal clears armed interval timers and leaves cleaned sessions alone', async () => {
    vi.useFakeTimers()
    const { ctx, root, fiber } = await harness({ config: { writeEveryEvents: 100, writeIntervalMs: 5000 } })
    const armed = await createLiveSession(ctx, { id: brandString<SessionId>('armed') })
    const cleaned = await createLiveSession(ctx, { id: brandString<SessionId>('cleaned') })
    mark(armed, ['pending']) // timer armed, no write yet
    mark(cleaned, ['done'])
    endTurn(cleaned) // mandatory write; markClean leaves {pending: 0, timer: undefined} in the map
    await vi.advanceTimersByTimeAsync(0)
    await fiber.dispose()
    // The armed timer died with the plugin: advancing time writes nothing.
    await vi.advanceTimersByTimeAsync(10_000)
    // Only the creation cut exists: the armed mark never wrote.
    expect((await storedRows(root, armed.id))?.['cache-test/marks']?.seq).toBe(-1)
  })

  it('contains a durable write failure: logs a warning, event path unharmed, next write self-heals', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin({ name: storageJsonName, inject: storageJsonInject, apply: storageJsonApply, Config: storageJsonConfig }, { root })
    await ctx.plugin({ name: storageDomainName, inject: storageDomainInject, apply: storageDomainApply, Config: storageDomainConfig }, { backend: 'json' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.sessionProjections.register(marksUnit())
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    // A directory where the record document must land makes the atomic
    // rename fail — including the creation write, so no row ever lands.
    const blocker = recordPath(root, brandString<SessionId>('fail-soft'))
    await mkdir(blocker, { recursive: true })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('fail-soft') })
    mark(session, ['x'])
    endTurn(session)
    // The failed creation/turn-end writes are fire-and-forget: wait for the
    // warn (the write actually failed), then assert no row landed — the
    // property under test is that a failed write leaves no partial row.
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('turn/end write for "fail-soft" failed'))
    }, { timeout: 5_000 })
    expect(await storedRows(root, session.id)).toBeUndefined()
    // Self-heal: once the blocker clears, the next mandatory point writes.
    await rm(recordPath(root, session.id), { recursive: true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    mark(session, ['y'])
    const written = whenWritten(ctx, session.id)
    endTurn(session)
    await written
    expect((await storedRows(root, session.id))?.['cache-test/marks']?.val).toEqual({ marks: ['y'] })
  })
})

describe('SessionProjectionCache listing read', () => {
  it('rejects a nonzero inherited cut for an unseeded header on the fold face', async () => {
    const { ctx, cache } = await harness()
    const header = headerOf(brandString<SessionId>('invalid-unseeded-cut'))
    // The identity is projected from the data's header and cut; an unseeded header with a cut is contradictory.
    const data = new ReadonlyArraySessionData({ header, inheritedEventCount: SessionLogOffset(1), events: [] }, ctx.sessionData)
    expect(() => cache.checkpointRowsFor(data))
      .toThrow('unseeded projection-cache identity inherited event count must be 0')
  })

  it('serves rows with differing watermarks as one block at the lowest served watermark', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'watermark-lower', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(4), val: { marks: ['primary'] } },
      'cache-test/secondary-marks': { ver: 1, seq: SessionSeq(2), val: { marks: ['secondary'] } },
    })
    await seedRecord(root, 'watermark-higher', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(4), val: { marks: ['primary'] } },
      'cache-test/secondary-marks': { ver: 1, seq: SessionSeq(6), val: { marks: ['secondary'] } },
    })
    const { ctx } = await harness({ root })
    await ctx.sessionProjections.register(secondaryMarksUnit)

    // The block carries one watermark: the seq every served value has folded
    // through at least, so the lower of the two rows names the block.
    for (const [id, asOfSeq] of [['watermark-lower', 2], ['watermark-higher', 4]] as const) {
      expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>(id)))).toEqual({
        asOfSeq,
        values: {
          'cache-test/marks': { marks: ['primary'] },
          'cache-test/secondary-marks': { marks: ['secondary'] },
        },
        meta: {
          'cache-test/marks': rowMeta(4),
          'cache-test/secondary-marks': rowMeta(id === 'watermark-lower' ? 2 : 6),
        },
      })
    }
  })

  it('serves a seeded lifecycle by header alone while the fold face serves only the exact cut', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const id = brandString<SessionId>('cut-identity')
    await seedRecord(
      root,
      id,
      { 'cache-test/marks': { ver: 1, seq: SessionSeq(1), val: { marks: ['seed'] } } },
      {
        formatVersion: SESSION_FORMAT_VERSION,
        createdAt: 0,
        isSeeded: true,
        inheritedEventCount: SessionLogOffset(2),
      },
    )
    const { ctx, cache } = await harness({ root })
    const seededHeader = { ...headerOf(id), isSeeded: true }
    const log: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } },
      { type: 'cache-test/mark', seq: SessionSeq(1), time: 1, data: { marks: ['logged'] } },
    ]

    // The listing knows only the header: the record's lifecycle matches, so
    // its rows are viewed without any cut.
    expect(cachedSnapshot(ctx, seededHeader))
      .toEqual({ asOfSeq: 1, values: { 'cache-test/marks': { marks: ['seed'] } }, meta: { 'cache-test/marks': rowMeta(1) } })
    // An unseeded header names another lifecycle even though the id matches.
    expect(cachedSnapshot(ctx, headerOf(id))).toBeUndefined()
    // The fold face holds the exact cut: only data at the matching cut receives the rows.
    expect(cache.checkpointRowsFor(dataOf(ctx, seededHeader, log, SessionLogOffset(2))))
      .toEqual({ 'cache-test/marks': { ver: 1, seq: 1, val: { marks: ['seed'] } } })
    expect(cache.checkpointRowsFor(dataOf(ctx, seededHeader, log, SessionLogOffset(1)))).toBeUndefined()
  })

  it('serves a seeded lifecycle\'s lower-format rows by header alone with acceptLowerFormatVersion', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const id = brandString<SessionId>('seeded-predecessor')
    await seedRecord(
      root,
      id,
      {
        'cache-test/marks': { ver: 1, seq: SessionSeq(3), val: { marks: ['fork'] } },
        title: { ver: 1, seq: SessionSeq(3), val: 'forked title' },
      },
      {
        formatVersion: SESSION_FORMAT_VERSION - 1,
        createdAt: 0,
        isSeeded: true,
        inheritedEventCount: SessionLogOffset(5),
      },
    )
    const { ctx } = await harness({ root })
    await ctx.sessionProjections.register(titleUnit)
    const seededHeader = { ...headerOf(id), isSeeded: true }

    // An older format generation never serves the current-format block; the
    // keys the caller selects survive the format edge, for a seeded lifecycle
    // as for an unseeded one.
    expect(cachedSnapshot(ctx, seededHeader)).toBeUndefined()
    expect(cachedSnapshot(ctx, seededHeader, ['title'], { acceptLowerFormatVersion: true }))
      .toEqual({ asOfSeq: 3, values: { title: 'forked title' }, meta: { title: rowMeta(3) } })
    // An unseeded header names another lifecycle: no rows either.
    expect(cachedSnapshot(ctx, headerOf(id), ['title'], { acceptLowerFormatVersion: true })).toBeUndefined()
  })

  it('serves a creation-time checkpoint at the before-first-event cursor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'before-first-event', {
      'cache-test/marks': { ver: 1, seq: -1, val: null },
    })
    const { ctx } = await harness({ root })

    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('before-first-event'))))
      .toEqual({ asOfSeq: -1, values: { 'cache-test/marks': { marks: [] } }, meta: { 'cache-test/marks': rowMeta(-1) } })
  })

  it.each([
    ['a lower', SESSION_FORMAT_VERSION - 1, false, true],
    ['the current', SESSION_FORMAT_VERSION, true, true],
    ['a higher', SESSION_FORMAT_VERSION + 1, false, false],
  ])('serves a record written under %s Session format version as acceptLowerFormatVersion allows', async (_name, formatVersion, current, lowerAccepted) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const id = brandString<SessionId>('format-identity')
    await seedRecord(
      root,
      id,
      { 'cache-test/marks': { ver: 1, seq: SessionSeq(0), val: { marks: ['stored'] } } },
      {
        formatVersion,
        createdAt: 0,
        isSeeded: false,
        inheritedEventCount: SessionLogOffset(0),
      },
    )
    const { ctx } = await harness({ root })
    const block = { asOfSeq: 0, values: { 'cache-test/marks': { marks: ['stored'] } }, meta: { 'cache-test/marks': rowMeta(0) } }

    // Omitted or `false` accepts only the header's format version; `true` also accepts a lower one; a higher one is never served.
    expect(cachedSnapshot(ctx, headerOf(id))).toEqual(current ? block : undefined)
    expect(cachedSnapshot(ctx, headerOf(id), undefined, { acceptLowerFormatVersion: false })).toEqual(current ? block : undefined)
    expect(cachedSnapshot(ctx, headerOf(id), undefined, { acceptLowerFormatVersion: true })).toEqual(lowerAccepted ? block : undefined)
    // A lifecycle mismatch refuses the record under either setting.
    expect(cachedSnapshot(ctx, headerOf(id, 777), undefined, { acceptLowerFormatVersion: false })).toBeUndefined()
    expect(cachedSnapshot(ctx, headerOf(id, 777), undefined, { acceptLowerFormatVersion: true })).toBeUndefined()
  })

  it('keeps host-only checkpoint state out of cached wire snapshots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'host-state', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(4), val: { marks: ['wire'] } },
      'cache-test/secret': { ver: 1, seq: SessionSeq(4), val: 'private prompt text' },
    })
    const { ctx } = await harness({ root })
    await ctx.sessionProjections.register(secretUnit)
    const header = headerOf(brandString<SessionId>('host-state'))

    // The host-only row reaches `meta` only: its position is reported, its state never viewed.
    expect(cachedSnapshot(ctx, header)).toEqual({
      asOfSeq: 4,
      values: { 'cache-test/marks': { marks: ['wire'] } },
      meta: { 'cache-test/marks': rowMeta(4), 'cache-test/secret': rowMeta(4) },
    })
    expect(JSON.stringify(cachedSnapshot(ctx, header)))
      .not.toContain('private prompt text')
  })

  it('serves lifecycle-matching rows as a cached block and refuses unrelated ones', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'listed', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(4), val: { marks: ['t'] } },
    })
    const { ctx } = await harness({ root })
    const id = brandString<SessionId>('listed')
    // Matching header: the values at the stored row's own watermark.
    expect(cachedSnapshot(ctx, headerOf(id)))
      .toEqual({ asOfSeq: 4, values: { 'cache-test/marks': { marks: ['t'] } }, meta: { 'cache-test/marks': rowMeta(4) } })
    // A recreated id (different createdAt): the record is unrelated — no block.
    expect(cachedSnapshot(ctx, headerOf(id, 777))).toBeUndefined()
    // Unknown id: no block.
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('never-cached'))))
      .toBeUndefined()
  })

  it('views every served wire row of one record in one cached block', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'multi-row', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(4), val: { marks: ['a'] } },
      'cache-test/marks3': { ver: 1, seq: SessionSeq(4), val: { marks: ['b'] } },
    })
    const { ctx } = await harness({ root })
    await ctx.sessionProjections.register(marks3Unit)
    const block = cachedSnapshot(ctx, headerOf(brandString<SessionId>('multi-row')))
    expect(block?.values).toEqual({
      'cache-test/marks': { marks: ['a'] },
      'cache-test/marks3': { marks: ['b'] },
    })
    expect(block?.asOfSeq).toBe(4)
  })

  it('excludes cached detail keys without losing their persisted values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'filtered-hints', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(2), val: { marks: ['detail'] } },
      'cache-test/marks3': { ver: 1, seq: SessionSeq(7), val: { marks: ['summary'] } },
    })
    const { ctx, cache } = await harness({ root })
    void ctx.sessionProjections.register(marks3Unit)
    const header = headerOf(brandString<SessionId>('filtered-hints'))
    const excluded = new Set(['cache-test/marks'])
    expect(cache.cachedSnapshot(header, undefined, excluded)).toEqual({
      asOfSeq: 7, values: { 'cache-test/marks3': { marks: ['summary'] } }, meta: {},
    })
    expect(cache.cachedSnapshot(header, ['cache-test/marks'], excluded)).toBeUndefined()
    expect(cache.cachedSnapshot(header, ['cache-test/marks'])).toEqual({
      asOfSeq: 2, values: { 'cache-test/marks': { marks: ['detail'] } }, meta: {},
    })
  })

  it('returns undefined when the stored record version is not accepted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    // Version 2 is neither current nor declared compatible, so the document
    // is discarded at open and the record reads as absent.
    const path = recordPath(root, brandString<SessionId>('all-stale'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({
      version: 2,
      record: {
        identity: {
          formatVersion: SESSION_FORMAT_VERSION,
          createdAt: 0,
          isSeeded: false,
          inheritedEventCount: 0,
        },
        rows: { 'cache-test/marks': { ver: 1, seq: 4, val: { marks: ['old'] } } },
      },
    }))
    const { ctx } = await harness({ root })
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('all-stale'))))
      .toBeUndefined()
  })

  it('serves a pre-lineage record (accepted old version) to an unseeded caller only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    // A document stamped with an accepted older version whose identity
    // predates the lineage fields: absent lineage reads as unseeded.
    const path = recordPath(root, brandString<SessionId>('pre-lineage'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({
      version: 4,
      record: {
        identity: { formatVersion: SESSION_FORMAT_VERSION, createdAt: 0 },
        rows: { 'cache-test/marks': { ver: 1, seq: 4, val: { marks: ['kept'] } } },
      },
    }))
    const { ctx, cache } = await harness({ root })
    const id = brandString<SessionId>('pre-lineage')
    // Unseeded caller: the absent lineage is exactly its identity — served.
    expect(cachedSnapshot(ctx, headerOf(id)))
      .toEqual({ asOfSeq: 4, values: { 'cache-test/marks': { marks: ['kept'] } }, meta: { 'cache-test/marks': rowMeta(4) } })
    // Seeded caller: the lineage-less record cannot vouch for a seeded lifecycle — refused.
    expect(cachedSnapshot(ctx, { ...headerOf(id), isSeeded: true }))
      .toBeUndefined()
    // The fold face reads the absent lineage as the unseeded cut 0: unseeded data
    // at cut 0 receives the row, seeded data at another cut does not.
    const log: SessionEvent[] = [0, 1, 2, 3, 4].map(seq => ({
      type: 'cache-test/mark', seq: SessionSeq(seq), time: seq, data: { marks: [`m${seq}`] },
    }))
    expect(cache.checkpointRowsFor(dataOf(ctx, headerOf(id), log, SessionLogOffset(0))))
      .toEqual({ 'cache-test/marks': { ver: 1, seq: 4, val: { marks: ['kept'] } } })
    expect(cache.checkpointRowsFor(dataOf(ctx, { ...headerOf(id), isSeeded: true }, log, SessionLogOffset(1))))
      .toBeUndefined()
  })

  it('refuses an accepted predecessor record without a Session format generation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const id = brandString<SessionId>('pre-format-identity')
    const path = recordPath(root, id)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({
      version: 6,
      record: {
        identity: { createdAt: 0, isSeeded: false, inheritedEventCount: 0 },
        rows: { 'cache-test/marks': { ver: 1, seq: 4, val: { marks: ['unbound'] } } },
      },
    }))
    const { ctx } = await harness({ root })

    expect(cachedSnapshot(ctx, headerOf(id))).toBeUndefined()
  })

  it('returns undefined when every stored row is version-mismatched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    // A current document whose rows all fail the live unit's stateVersion:
    // the listing view is empty, so no block is served.
    await seedRecord(root, 'row-stale', {
      'cache-test/marks': { ver: 99, seq: SessionSeq(4), val: { marks: ['old'] } },
    })
    const { ctx } = await harness({ root })
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('row-stale'))))
      .toBeUndefined()
  })

  it('binds identity on cwd too: a matching cwd serves, a moved session does not', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'homed', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(2), val: { marks: ['w'] } },
    }, {
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: 0,
      cwd: '/work',
      isSeeded: false,
      inheritedEventCount: SessionLogOffset(0),
    })
    const { ctx } = await harness({ root })
    const id = brandString<SessionId>('homed')
    expect(cachedSnapshot(ctx, headerOf(id, 0, '/work'))?.values['cache-test/marks'])
      .toEqual({ marks: ['w'] })
    expect(cachedSnapshot(ctx, headerOf(id, 0, '/elsewhere'))).toBeUndefined()
    expect(cachedSnapshot(ctx, headerOf(id, 0))).toBeUndefined()
  })

  it('returns undefined for a malformed record document (refold from the log on the caller side)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const path = recordPath(root, brandString<SessionId>('malformed'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'not json at all')
    const { ctx } = await harness({ root })
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('malformed'))))
      .toBeUndefined()
  })

  it('serves a window header the last checkpoint cut, never the live log end', async () => {
    const { ctx, cache } = await harness()
    const id = brandString<SessionId>('window-opening-cut')
    const created = whenWritten(ctx, id)
    const session = await createLiveSession(ctx, { id })
    await created
    mark(session, ['checkpointed'])
    const written = whenWritten(ctx, id)
    const checkpointSeq = endTurn(session).seq
    await written
    // Throttled behind the checkpoint: folded live, never written.
    mark(session, ['after-checkpoint'])
    // A window read holds a detached header parsed from the stored generation,
    // not the live Session.
    const storedHeader: SessionHeader = structuredClone(session.header)

    const baseline = cache.cachedSnapshot(storedHeader)

    // The opening baseline is the checkpoint's own fold cut — the durable
    // cursor when it was written — and stays below the live log end. History
    // forwards this number unchanged: a checkpoint baseline, not the window's
    // cut.
    expect(baseline).toEqual({
      asOfSeq: checkpointSeq,
      values: { 'cache-test/marks': { marks: ['checkpointed'] } },
      meta: {},
    })
    expect(baseline?.asOfSeq).toBeLessThan(session.seq - 1)
  })

  it('serves only state-validated rows and sets the watermark from served rows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'window-partial', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(2), val: { marks: ['usable'] } },
      'cache-test/marks3': { ver: 99, seq: SessionSeq(7), val: { marks: ['other-version'] } },
    })
    const { ctx, cache } = await harness({ root })
    void ctx.sessionProjections.register(marks3Unit)

    // A row written under another unit stateVersion is not served, and the
    // returned watermark covers only served rows. A consumer that reads an
    // omitted key as absence at the cut misreads this block.
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('window-partial')))).toEqual({
      asOfSeq: 2,
      values: { 'cache-test/marks': { marks: ['usable'] } },
      meta: {},
    })
  })
})

describe('SessionProjectionCache cold-read seeding', () => {
  /** A stored-log-safe title event: `session/title` is log-only and admitted by the persistence format. */
  const titleEvent = (seq: number, title: string): SessionEvent =>
    ({ type: 'session/title', seq: SessionSeq(seq), time: seq, data: { title, messageSeqs: [], source: { kind: 'user' } } })

  /** One session's event log: turn/start, one title per entry, turn/end. */
  const storedLog = (titles: string[]): SessionEvent[] => {
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } },
    ]
    for (const title of titles) events.push(titleEvent(events.length, title))
    events.push({
      type: 'turn/end',
      seq: SessionSeq(events.length),
      time: events.length,
      data: { turn: 1, reason: { kind: 'completed' } },
    })
    return events
  }

  /** Store `events` under `header` through the persistence backend without any cache write. */
  async function storeLog(ctx: Context, header: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
    const handle = await ctx.sessionPersistence.create(header, { inheritedEventCount: SessionLogOffset(0) })
    try {
      await handle.append(events)
    } finally {
      await handle.close()
    }
  }

  it('a read open seeds the data from matching rows and refolds a malformed row from the exact log', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    // Records land on disk before the domain opens, so the in-memory table
    // picks them up at init.
    await seedRecord(root, 'prepared-seeded', {
      title: { ver: 1, seq: SessionSeq(1), val: 'cached' },
    })
    await seedRecord(root, 'prepared-fallback', {
      title: { ver: 1, seq: SessionSeq(1), val: { not: 'a title' } },
      'cache-test/secondary-marks': { ver: 1, seq: SessionSeq(1), val: { marks: ['cached secondary'] } },
    })
    const { ctx } = await harness({ root, persistence: true })
    await ctx.sessionProjections.register(titleUnit)
    await ctx.sessionProjections.register(secondaryMarksUnit)
    const events = storedLog(['fresh'])

    // A matching row seeds the read-open data: the logged title stays unseen.
    const seeded = headerOf(brandString<SessionId>('prepared-seeded'))
    await storeLog(ctx, seeded, events)
    const seededData = await ctx.sessionData.open(seeded.id, { mode: 'read' })
    expect(ctx.sessionProjections.getProjections(seededData, ['title', 'cache-test/secondary-marks'])).toEqual({
      asOfSeq: 2,
      values: { title: 'cached', 'cache-test/secondary-marks': { marks: [] } },
      meta: { title: rowMeta(2), 'cache-test/secondary-marks': rowMeta(2) },
    })

    // A malformed row cannot seed its key, which refolds from init over the
    // exact log; the other key still seeds from its row.
    const fallback = headerOf(brandString<SessionId>('prepared-fallback'))
    await storeLog(ctx, fallback, events)
    const fallbackData = await ctx.sessionData.open(fallback.id, { mode: 'read' })
    expect(ctx.sessionProjections.getProjections(fallbackData, ['title', 'cache-test/secondary-marks'])).toEqual({
      asOfSeq: 2,
      values: { title: 'fresh', 'cache-test/secondary-marks': { marks: ['cached secondary'] } },
      meta: { title: rowMeta(2), 'cache-test/secondary-marks': rowMeta(2) },
    })

    // No row at all: fold from init over the exact log.
    const bare = headerOf(brandString<SessionId>('prepared-bare'))
    await storeLog(ctx, bare, events)
    const bareData = await ctx.sessionData.open(bare.id, { mode: 'read' })
    expect(ctx.sessionProjections.getProjections(bareData, ['title', 'cache-test/secondary-marks'])).toEqual({
      asOfSeq: 2,
      values: { title: 'fresh', 'cache-test/secondary-marks': { marks: [] } },
      meta: { title: rowMeta(2), 'cache-test/secondary-marks': rowMeta(2) },
    })
  })

  it('a read open applies only the events after each cached watermark', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    // A cached row covering the prefix through seq 2 (three applies folded).
    await seedRecord(root, 'cold-snap', {
      'cache-test/count': { ver: 1, seq: SessionSeq(2), val: 3 },
    }, {
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: 9,
      isSeeded: false,
      inheritedEventCount: SessionLogOffset(0),
    })
    const { ctx } = await harness({ root, persistence: true })
    const apply = vi.fn((_state: number, _event: SessionEvent) => 1)
    const count = {
      key: 'cache-test/count' as const,
      stateSchema: z.number().int().nonnegative(),
      init: () => 0,
      apply,
      stateVersion: 1,
    } satisfies ProjectionDefinition<'cache-test/count', number>
    await ctx.sessionProjections.register(count)
    const meta = headerOf(brandString<SessionId>('cold-snap'), 9)
    const events = Array.from({ length: 5 }, (_, seq) => titleEvent(seq, `t${seq}`))
    await storeLog(ctx, meta, events)
    const data = await ctx.sessionData.open(meta.id, { mode: 'read' })
    // The read open validates the seeded row by folding it to the log end: only seqs 3 and 4 on top of the row.
    expect(apply.mock.calls.map(call => call[1].seq)).toEqual([3, 4])
    const snapshot = ctx.sessionProjections.getProjections(data)
    // Host-only unit: reported in `meta` but not served; no further apply.
    expect(Object.keys(snapshot.values)).not.toContain('cache-test/count')
    expect(snapshot.meta['cache-test/count']).toEqual(rowMeta(4))
    expect(data.getState(count.key)?.value).toBe(1)
    expect(apply).toHaveBeenCalledTimes(2)
    expect(snapshot.asOfSeq).toBe(4)
    // No cached row yet: the open folds nothing; the first read folds from init over the full log.
    const fresh = headerOf(brandString<SessionId>('cold-fresh'), 10)
    await storeLog(ctx, fresh, events)
    const freshData = await ctx.sessionData.open(fresh.id, { mode: 'read' })
    expect(apply).toHaveBeenCalledTimes(2)
    expect(freshData.getState(count.key)?.value).toBe(1)
    expect(apply).toHaveBeenCalledTimes(7) // 2 tail + 5 full
  })
})

describe('SessionProjectionCache record budget', () => {
  /** One heavy client-only row; a resident record must keep it byte-identical. */
  const heavyRow = (seq: number, label: string): CheckpointRecord['rows'][string] => ({
    ver: 1,
    seq: SessionSeq(seq),
    val: { items: Array.from({ length: 40 }, (_, index) => `${label}-${String(index)}-${'x'.repeat(40)}`) },
  })
  const rowsFor = (seq: number, label: string): CheckpointRecord['rows'] => ({
    contextTimeline: heavyRow(seq, label),
    'cache-test/marks': { ver: 1, seq: SessionSeq(seq), val: { marks: [label] } },
  })
  const titleRow = (seq: number, title: string): CheckpointRecord['rows'][string] =>
    ({ ver: 1, seq: SessionSeq(seq), val: title })
  const listMetadataRow = (seq: number): CheckpointRecord['rows'][string] =>
    ({ ver: 1, seq: SessionSeq(seq), val: { blank: false, lastPromptAt: null } })
  /** The budget's unit as the store charges it: compact JSON bytes of the record. */
  const rowBytes = (rows: CheckpointRecord['rows']): number => Buffer.byteLength(JSON.stringify(rows))

  /** Boot the storage/domain/cache composition with a logger spy installed before init. */
  async function budgetHarness(
    root: string,
    maxRetainedBytes: number,
    timing: { batchSize?: number; startDelayMs?: number; intervalMs?: number } = {},
  ) {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin({ name: storageJsonName, inject: storageJsonInject, apply: storageJsonApply, Config: storageJsonConfig }, { root })
    await ctx.plugin({ name: storageDomainName, inject: storageDomainInject, apply: storageDomainApply, Config: storageDomainConfig }, { backend: 'json' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    void ctx.sessionProjections.register(marksUnit())
    void ctx.sessionProjections.register(titleUnit)
    void ctx.sessionProjections.register(listMetadataUnit)
    const info = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    await ctx.plugin(SessionProjectionCache, {
      writeEveryEvents: 100,
      writeIntervalMs: 60_000,
      maxRetainedBytes,
      compactionBatchSize: timing.batchSize ?? 1,
      // Tests that do not exercise the pass keep it beyond the suite's lifetime;
      // the dispose in afterEach clears the timer.
      compactionStartDelayMs: timing.startDelayMs ?? 60_000,
      ...(timing.intervalMs === undefined ? {} : { compactionIntervalMs: timing.intervalMs }),
    })
    const table = ctx.storageDomain.get(projectionCacheDomainSpec.name)!.table('sessions')
    return { ctx, cache: ctx.sessionProjectionCache, table, info, warn }
  }

  it('validates the budget and pass timing with defaults and rejects invalid values', () => {
    const resolved = SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1 })
    expect(resolved.maxRetainedBytes).toBe(DEFAULT_MAX_RETAINED_BYTES)
    expect(resolved.compactionBatchSize).toBe(DEFAULT_COMPACTION_BATCH_SIZE)
    expect(resolved.compactionStartDelayMs).toBe(DEFAULT_COMPACTION_START_DELAY_MS)
    expect(resolved.compactionIntervalMs).toBe(DEFAULT_COMPACTION_INTERVAL_MS)
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, maxRetainedBytes: 0 }))
      .toThrow()
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, maxRetainedBytes: 1.5 }))
      .toThrow()
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, compactionBatchSize: 0 }))
      .toThrow()
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, compactionBatchSize: 1.5 }))
      .toThrow()
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, compactionStartDelayMs: -1 }))
      .toThrow()
    expect(() => SessionProjectionCache.Config({ writeEveryEvents: 1, writeIntervalMs: 1, compactionIntervalMs: -1 }))
      .toThrow()
  })

  it('re-runs retention compaction on compactionIntervalMs only after new writes and skips idle repeats', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-repeat-'))
    roots.push(root)
    await seedRecord(root, 'initial-a', rowsFor(1, 'a'.repeat(300)))
    const { ctx, cache, info } = await budgetHarness(root, 350, { batchSize: 4, startDelayMs: 15, intervalMs: 30 })
    // Startup pass runs once.
    await vi.waitFor(() => { expect(info).toHaveBeenCalledTimes(1) }, { timeout: 2000 })
    // Idle repeat skips scan when no new writes landed.
    await new Promise(resolve => setTimeout(resolve, 75))
    expect(info).toHaveBeenCalledTimes(1)

    // New write advances writeGeneration -> next interval pass compacts again.
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('later-b') })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'b'.repeat(300) }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
    await cache.write(session)
    await vi.waitFor(() => { expect(info).toHaveBeenCalledTimes(2) }, { timeout: 2000 })

    // compactionIntervalMs: 0 stops scheduling further repeat passes.
    cache.config.compactionIntervalMs = 0
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(info).toHaveBeenCalledTimes(2)
  })

  it('opens from the key index and reads a record only when a listing needs it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'cold', rowsFor(9, 'cold'))
    const { cache, table } = await budgetHarness(root, 1024 * 1024)
    // The open listed the record without reading it: nothing is resident yet.
    expect(table.size).toBe(1)
    expect([...table.entries()]).toEqual([])
    // Rewriting the document after the open proves the listing reads the
    // medium then, not an open-time copy.
    await seedRecord(root, 'cold', rowsFor(11, 'rewritten'))
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('cold')))?.values['cache-test/marks'])
      .toEqual({ marks: ['rewritten'] })
    expect([...table.entries()].map(([id]) => id)).toEqual(['cold'])
  })

  it('serves an asynchronous view without retaining the record, matching the synchronous view', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'async', rowsFor(7, 'async'))
    const { cache, table } = await budgetHarness(root, 1024 * 1024)
    const header = headerOf(brandString<SessionId>('async'))
    expect((await cache.cachedSnapshotAsync(header))?.values['cache-test/marks']).toEqual({ marks: ['async'] })
    expect([...table.entries()]).toEqual([])
    expect(await cache.cachedSnapshotAsync({ ...header, cwd: '/elsewhere' })).toBeUndefined()
    expect(await cache.cachedSnapshotAsync(headerOf(brandString<SessionId>('missing')))).toBeUndefined()
    // A resident record serves the same view.
    expect(await cache.cachedSnapshotAsync(header)).toEqual(cache.cachedSnapshot(header))
    // An eagerly loaded table (a backend without on-demand reads) has no peek and serves from memory.
    const requireTable: () => { get(id: SessionId): unknown } = Reflect.get(cache, 'requireTable')
    const eager = { get: (id: SessionId) => requireTable.call(cache).get(id) }
    Reflect.set(cache, 'requireTable', () => eager)
    expect(await cache.cachedSnapshotAsync(header)).toEqual(cache.cachedSnapshot(header))
  })

  it('reuses compact listing hints across repeated key-filtered cachedSnapshotAsync reads and invalidates on writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-hints-'))
    roots.push(root)
    const id1 = brandString<SessionId>('hint-1')
    const id2 = brandString<SessionId>('hint-2')
    const idBig = brandString<SessionId>('hint-big')
    await seedRecord(root, id1, {
      ...rowsFor(5, 'one'),
      title: titleRow(3, 'First'),
      sessionListMetadata: listMetadataRow(2),
    })
    await seedRecord(root, id2, {
      ...rowsFor(4, 'two'),
      title: titleRow(4, 'Second'),
      sessionListMetadata: listMetadataRow(4),
    })
    await seedRecord(root, idBig, {
      'cache-test/marks': { ver: 1, seq: SessionSeq(5), val: { marks: ['x'.repeat(20_000)] } },
      title: titleRow(5, 'Big'),
    })
    // Budget of 1_440 -> listingHintBudgetBytes = 90 bytes: fits one hint entry, evicts on a second.
    const { ctx, cache, table } = await budgetHarness(root, 1_440)
    const peekSpy = vi.spyOn(table as { peek: (id: SessionId) => Promise<CheckpointRecord | undefined> }, 'peek')
    const h1 = headerOf(id1)
    const h2 = headerOf(id2)
    const hBig = headerOf(idBig)

    // First filtered read peeks once and populates compact hints without retaining full records in table.
    const first = await cache.cachedSnapshotAsync(h1, ['title', 'cache-test/marks'], new Set(['title']))
    expect(first?.values['cache-test/marks']).toEqual({ marks: ['one'] })
    expect(peekSpy).toHaveBeenCalledTimes(1)
    expect([...table.entries()]).toEqual([])

    // Second identical filtered read hits compact listing hints with zero peek I/O.
    const second = await cache.cachedSnapshotAsync(h1, ['title', 'cache-test/marks'], new Set(['title']))
    expect(second).toEqual(first)
    expect(peekSpy).toHaveBeenCalledTimes(1)

    // Lifecycle mismatch on a cached hint returns undefined without re-reading disk.
    expect(await cache.cachedSnapshotAsync({ ...h1, cwd: '/other' }, ['cache-test/marks'])).toBeUndefined()
    expect(peekSpy).toHaveBeenCalledTimes(1)

    // Requesting a key outside coveredKeys (including a key absent from the stored record) misses and peeks once.
    const expanded = await cache.cachedSnapshotAsync(h1, ['cache-test/marks', 'sessionListMetadata', 'absentKey' as never])
    expect(expanded?.values['cache-test/marks']).toEqual({ marks: ['one'] })
    expect(peekSpy).toHaveBeenCalledTimes(2)

    // Oversized requested row (>16KB) is not retained in compact hints; second read peeks again.
    expect((await cache.cachedSnapshotAsync(hBig, ['cache-test/marks']))?.values['cache-test/marks']).toBeDefined()
    const peeksBeforeRepeatBig = peekSpy.mock.calls.length
    expect((await cache.cachedSnapshotAsync(hBig, ['cache-test/marks']))?.values['cache-test/marks']).toBeDefined()
    expect(peekSpy.mock.calls.length).toBe(peeksBeforeRepeatBig + 1)

    // Missing session returns undefined cleanly, including when a concurrent write advances writeGeneration mid-peek.
    expect(await cache.cachedSnapshotAsync(headerOf(brandString<SessionId>('absent')), ['cache-test/marks'])).toBeUndefined()
    const racedId = brandString<SessionId>('raced-absent')
    const racedHeader = headerOf(racedId)
    let resolvePeek!: (value: undefined) => void
    peekSpy.mockImplementationOnce(() => new Promise<undefined>((resolve) => { resolvePeek = resolve }))
    const racedRead = cache.cachedSnapshotAsync(racedHeader, ['cache-test/marks'])
    await cache.write(restoredSession(ctx, racedHeader, []))
    resolvePeek(undefined)
    expect(await racedRead).toBeUndefined()

    // Reading id2 under a tight listing-hint budget evicts id1's hint cleanly.
    expect((await cache.cachedSnapshotAsync(h2, ['cache-test/marks']))?.values['cache-test/marks']).toEqual({ marks: ['two'] })
    const peeksBeforeId1 = peekSpy.mock.calls.length
    expect((await cache.cachedSnapshotAsync(h1, ['cache-test/marks']))?.values['cache-test/marks']).toEqual({ marks: ['one'] })
    expect(peekSpy.mock.calls.length).toBe(peeksBeforeId1 + 1)

    // A write invalidates the cached listing hint so the next read observes the new value.
    const live = restoredSession(ctx, h1, [])
    live.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'updated' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await cache.write(live)
    const afterWrite = await cache.cachedSnapshotAsync(h1, ['cache-test/marks'])
    expect(afterWrite?.values['cache-test/marks']).toEqual({ marks: [] })
  })

  it('persists compact viewed listing hints across restarts, narrows hintView units, and invalidates on version or write changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-viewed-hints-'))
    roots.push(root)
    const id1 = brandString<SessionId>('vh-1')
    const id2 = brandString<SessionId>('vh-2')
    const idEmpty = brandString<SessionId>('vh-empty')
    const idBig = brandString<SessionId>('vh-big')
    await seedRecord(root, id1, {
      ...rowsFor(5, 'one'),
      title: titleRow(3, 'First'),
      sessionListMetadata: listMetadataRow(2),
    })
    await seedRecord(root, id2, {
      ...rowsFor(4, 'two'),
      title: titleRow(4, 'Second'),
      sessionListMetadata: listMetadataRow(4),
    })
    await seedRecord(root, idEmpty, {
      $resume: { ver: 1, seq: SessionSeq(1), val: { marker: 'no-summary-keys' } },
    })
    await seedRecord(root, idBig, {
      'cache-test/marks': { ver: 1, seq: SessionSeq(5), val: { marks: ['x'.repeat(40_000)] } },
      title: titleRow(5, 'Big'),
    })

    // First instance: populate viewed hints and persist on dispose.
    const first = await budgetHarness(root, 1024 * 1024)
    const firstPeek = vi.spyOn(
      first.table as { peek: (id: SessionId) => Promise<CheckpointRecord | undefined> },
      'peek',
    )
    const h1 = headerOf(id1)
    const h2 = headerOf(id2)
    const hEmpty = headerOf(idEmpty)
    const hBig = headerOf(idBig)
    const keys = ['title', 'sessionListMetadata', 'cache-test/marks'] as const

    expect(await first.cache.cachedSnapshotAsync(h1, keys, undefined, { hint: true })).toEqual({
      asOfSeq: SessionSeq(2),
      values: {
        title: 'First',
        sessionListMetadata: { blank: false, lastPromptAt: null },
        'cache-test/marks': { marks: ['one'] },
      },
      meta: {},
    })
    expect(await first.cache.cachedSnapshotAsync(h2, keys, undefined, { hint: true })).toEqual({
      asOfSeq: SessionSeq(4),
      values: {
        title: 'Second',
        sessionListMetadata: { blank: false, lastPromptAt: null },
        'cache-test/marks': { marks: ['two'] },
      },
      meta: {},
    })
    // Rowless checkpoint and oversized viewed hint both resolve accurately.
    expect(await first.cache.cachedSnapshotAsync(hEmpty, keys, undefined, { hint: true })).toBeUndefined()
    expect(await first.cache.cachedSnapshotAsync(hBig, keys, undefined, { hint: true })).toBeDefined()
    // Missing record & lifecycle mismatch paths (both cold miss on hBig and warm hit on h1).
    expect(await first.cache.cachedSnapshotAsync(headerOf(brandString<SessionId>('vh-missing')), keys, undefined, { hint: true }))
      .toBeUndefined()
    expect(await first.cache.cachedSnapshotAsync({ ...hBig, cwd: '/wrong' }, keys, undefined, { hint: true }))
      .toBeUndefined()
    expect(await first.cache.cachedSnapshotAsync({ ...h1, cwd: '/wrong' }, keys, undefined, { hint: true }))
      .toBeUndefined()
    // Repeated hinted reads hit memory without peeking disk again.
    const peeksAfterPopulate = firstPeek.mock.calls.length
    expect((await first.cache.cachedSnapshotAsync(h1, keys, undefined, { hint: true }))?.values.title).toBe('First')
    expect(await first.cache.cachedSnapshotAsync(hEmpty, keys, undefined, { hint: true })).toBeUndefined()
    expect(firstPeek.mock.calls.length).toBe(peeksAfterPopulate)
    // Eager table fallback with hint:true and unfiltered hint:true (keys omitted).
    expect((await first.cache.cachedSnapshotAsync(h1, undefined, undefined, { hint: true }))?.values.title).toBe('First')

    // Dispose flushes the pending debounced hints write to `session_projcache_hints.json`.
    await first.ctx.fiber.dispose()

    // Second cold instance: loads persisted viewed hints at init and serves h1, h2, hEmpty with ZERO peeks!
    const second = await budgetHarness(root, 1024 * 1024)
    const secondPeek = vi.spyOn(
      second.table as { peek: (id: SessionId) => Promise<CheckpointRecord | undefined> },
      'peek',
    )
    expect((await second.cache.cachedSnapshotAsync(h1, keys, undefined, { hint: true }))?.values.title).toBe('First')
    expect((await second.cache.cachedSnapshotAsync(h2, keys, undefined, { hint: true }))?.values.title).toBe('Second')
    expect(await second.cache.cachedSnapshotAsync(hEmpty, keys, undefined, { hint: true })).toBeUndefined()
    // Lifecycle mismatch on a persisted viewed hint returns undefined without peeking disk.
    expect(await second.cache.cachedSnapshotAsync({ ...h1, cwd: '/wrong' }, keys, undefined, { hint: true })).toBeUndefined()
    expect(secondPeek).toHaveBeenCalledTimes(0)

    // Requesting an uncovered key misses and re-reads from disk once.
    expect((await second.cache.cachedSnapshotAsync(h1, [...keys, 'unregisteredKey' as never], undefined, { hint: true }))?.values.title)
      .toBe('First')
    expect(secondPeek).toHaveBeenCalledTimes(1)

    // Write invalidation removes id1 from viewedHints so next read observes fresh data.
    const live = restoredSession(second.ctx, h1, [])
    live.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'fresh' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await second.cache.write(live)
    expect((await second.cache.cachedSnapshotAsync(h1, keys, undefined, { hint: true }))?.values['cache-test/marks'])
      .toEqual({ marks: [] })

    // Re-open with a tight budget (~468 bytes: fits 1 entry, evicts 1st when 2nd is seeded or inserted).
    await second.ctx.fiber.dispose()
    const tight = await budgetHarness(root, 7_500)
    expect((await tight.cache.cachedSnapshotAsync(h2, keys, undefined, { hint: true }))?.values.title).toBe('Second')
    expect((await tight.cache.cachedSnapshotAsync(h1, keys, undefined, { hint: true }))?.values.title).toBeNull()
    // Raced write during peek (both missing and present record paths) skips stale hint updates.
    const tightPeek = vi.spyOn(
      tight.table as { peek: (id: SessionId) => Promise<CheckpointRecord | undefined> },
      'peek',
    )
    const racedMissingId = brandString<SessionId>('vh-raced-miss')
    const racedMissingHeader = headerOf(racedMissingId)
    let resolveMiss!: (value: undefined) => void
    tightPeek.mockImplementationOnce(() => new Promise<undefined>((resolve) => { resolveMiss = resolve }))
    const racedMissRead = tight.cache.cachedSnapshotAsync(racedMissingHeader, ['title'], undefined, { hint: true })
    await tight.cache.write(restoredSession(tight.ctx, racedMissingHeader, []))
    resolveMiss(undefined)
    expect(await racedMissRead).toBeUndefined()

    const racedHitId = brandString<SessionId>('vh-raced-hit')
    const racedHitHeader = headerOf(racedHitId)
    let resolveHit!: (value: CheckpointRecord) => void
    tightPeek.mockImplementationOnce(() => new Promise<CheckpointRecord>((resolve) => { resolveHit = resolve }))
    const racedHitRead = tight.cache.cachedSnapshotAsync(racedHitHeader, ['title'], undefined, { hint: true })
    await tight.cache.write(restoredSession(tight.ctx, racedHitHeader, []))
    resolveHit({
      identity: {
        formatVersion: 4,
        createdAt: racedHitHeader.createdAt,
        cwd: racedHitHeader.cwd,
        isSeeded: false,
        inheritedEventCount: SessionLogOffset(0),
      },
      rows: { title: titleRow(1, 'Stale') },
    })
    expect((await racedHitRead)?.values.title).toBe('Stale')

    // Eager table (no peek) + hint:true fallback.
    const requireTable = Reflect.get(tight.cache, 'requireTable') as () => { get(id: SessionId): unknown }
    const eager = { get: (id: SessionId) => requireTable.call(tight.cache).get(id) }
    Reflect.set(tight.cache, 'requireTable', () => eager)
    expect((await tight.cache.cachedSnapshotAsync(hBig, keys, undefined, { hint: true }))?.values.title).toBe('Big')

    // Opening with a tiny budget skips persisted hint entries larger than the budget during seeding.
    await tight.ctx.fiber.dispose()
    const tiny = await budgetHarness(root, 1_000)
    expect((await tiny.cache.cachedSnapshotAsync(h2, keys, undefined, { hint: true }))?.values.title).toBe('Second')
    await tiny.ctx.fiber.dispose()

    // Corrupt persisted hints file fails soft: cache still works in-memory and disposes cleanly without hintsDomain.
    await writeFile(join(root, 'session_projcache_hints.json'), '{not-valid-json')
    const fallback = await budgetHarness(root, 1024 * 1024)
    expect(fallback.warn).toHaveBeenCalledWith(expect.stringContaining('listing-hints index unavailable'))
    expect((await fallback.cache.cachedSnapshotAsync(h2, keys, undefined, { hint: true }))?.values.title).toBe('Second')
    await fallback.ctx.fiber.dispose()
  })

  it('invalidates viewed hints when a projection unit changes stateVersion and flushes via timer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-vh-ver-'))
    roots.push(root)
    const id = brandString<SessionId>('vh-ver')
    await seedRecord(root, id, { title: titleRow(2, 'Versioned') })

    const { ctx, cache, table } = await budgetHarness(root, 1024 * 1024)
    const peekSpy = vi.spyOn(table as { peek: (id: SessionId) => Promise<CheckpointRecord | undefined> }, 'peek')
    const h = headerOf(id)
    expect((await cache.cachedSnapshotAsync(h, ['title'], undefined, { hint: true }))?.values.title).toBe('Versioned')
    expect(peekSpy).toHaveBeenCalledTimes(1)

    // Register a new unit under an extra key after caching an entry that saw it as unregistered (-1) -> version mismatch misses.
    const extraKey = 'cache-test/marks3' as const
    expect((await cache.cachedSnapshotAsync(h, ['title', extraKey], undefined, { hint: true }))?.values.title).toBe('Versioned')
    // Second read while extraKey is still unregistered hits viewedHints with liveVersion = -1.
    expect((await cache.cachedSnapshotAsync(h, ['title', extraKey], undefined, { hint: true }))?.values.title).toBe('Versioned')
    expect(peekSpy).toHaveBeenCalledTimes(2)
    await ctx.sessionProjections.register({
      key: extraKey,
      stateSchema: z.object({ marks: z.array(z.string()) }),
      init: () => ({ marks: [] }),
      apply: (state: { marks: string[] }) => state,
      wire: { viewSchema: z.object({ marks: z.array(z.string()) }), view: (state: { marks: string[] }) => state },
      stateVersion: 2,
    })
    expect((await cache.cachedSnapshotAsync(h, ['title', extraKey], undefined, { hint: true }))?.values.title).toBe('Versioned')
    expect(peekSpy).toHaveBeenCalledTimes(3)

    // Wait for debounced flush timer (>1000ms) so the timer callback path runs cleanly.
    await new Promise<void>((resolve) => { setTimeout(resolve, 1_150) })
  })
  it('releases records beyond the resident budget and serves them again from the medium', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'first', rowsFor(1, 'first'))
    await seedRecord(root, 'second', rowsFor(2, 'second'))
    // A one-byte budget cannot hold any record: each read replaces the last one.
    const { cache, table } = await budgetHarness(root, 1)
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('first')))?.values['cache-test/marks'])
      .toEqual({ marks: ['first'] })
    expect([...table.entries()].map(([id]) => id)).toEqual(['first'])
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('second')))?.values['cache-test/marks'])
      .toEqual({ marks: ['second'] })
    expect([...table.entries()].map(([id]) => id)).toEqual(['second'])
    // A released record is read again from the medium, never lost.
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('first')))?.values['cache-test/marks'])
      .toEqual({ marks: ['first'] })
    expect([...table.entries()].map(([id]) => id)).toEqual(['first'])
    expect(table.size).toBe(2)
  })

  it('leaves the stored record complete when the resident set releases it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const rows = { ...rowsFor(5, 'complete'), title: titleRow(5, 'Title'), sessionListMetadata: listMetadataRow(5) }
    await seedRecord(root, 'complete', rows)
    const { cache } = await budgetHarness(root, 1)
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('complete')))?.values['cache-test/marks'])
      .toEqual({ marks: ['complete'] })
    // Releasing a record is a memory decision: the medium keeps every row.
    expect(await storedRows(root, brandString<SessionId>('complete'))).toEqual(rows)
  })

  it('bounds the resident set of a history larger than the budget', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    for (let index = 0; index < 70; index += 1) {
      await seedRecord(root, `resident-${String(index)}`, rowsFor(index + 1, `resident-${String(index)}`))
    }
    const { cache, table } = await budgetHarness(root, rowBytes(rowsFor(1, 'resident-0')) + 16)
    // Every record serves through the listing face, from the medium once the
    // budget forced it out of memory.
    for (let index = 0; index < 70; index += 1) {
      const label = `resident-${String(index)}`
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>(label)))?.values['cache-test/marks'])
        .toEqual({ marks: [label] })
    }
    expect(table.size).toBe(70)
    expect([...table.entries()].length).toBeGreaterThan(0)
    expect([...table.entries()].length).toBeLessThan(70)
  })

  it('leaves an empty cache silent and throws nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    const { cache, info, warn } = await budgetHarness(root, 1024)
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('absent')))).toBeUndefined()
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
  describe('retention pass', () => {
    /** Start the pass immediately so a test can wait for its result. */
    const passTiming = { batchSize: 1, startDelayMs: 0 }

    it('keeps the newest complete records within the budget and prunes the rest', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      const middle = rowsFor(6, 'middle')
      const oldest = rowsFor(2, 'oldest')
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'middle', middle)
      await seedRecord(root, 'oldest', oldest)
      // Room for the two newest records and nothing else.
      const { cache, info } = await budgetHarness(root, rowBytes(newest) + rowBytes(middle) + 16, passTiming)
      await vi.waitFor(async () => {
        expect(await storedRecord(root, brandString<SessionId>('oldest'))).toBeUndefined()
      }, { timeout: 5_000 })
      // Retained records are complete: no wire row was dropped, including the heavy one.
      expect(await storedRows(root, brandString<SessionId>('newest'))).toEqual(newest)
      expect(await storedRows(root, brandString<SessionId>('middle'))).toEqual(middle)
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('newest')))?.values['cache-test/marks'])
        .toEqual({ marks: ['newest'] })
      // Bytes accounting: the pass reports exactly what it retained and pruned.
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining(
          `retained 2 records (${String(rowBytes(newest) + rowBytes(middle))} bytes)`,
        ))
      }, { timeout: 5_000 })
      expect(info).toHaveBeenCalledWith(expect.stringContaining(
        `pruned 1 records (${String(rowBytes(oldest))} bytes)`,
      ))
    })

    it('keeps the newest record even when it alone exceeds the budget', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'huge')
      await seedRecord(root, 'huge', newest)
      const { cache, info } = await budgetHarness(root, 16, passTiming)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('retained 1 records'))
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('huge'))).toEqual(newest)
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('huge')))?.values['cache-test/marks'])
        .toEqual({ marks: ['huge'] })
    })

    it('bounds a history larger than one scan chunk and keeps the newest records', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      for (let index = 0; index < 70; index += 1) {
        await seedRecord(root, `chunk-${String(index)}`, rowsFor(index + 1, `chunk-${String(index)}`))
      }
      const newest = rowsFor(70, 'chunk-69')
      const { cache, info } = await budgetHarness(root, rowBytes(newest) + 16, { batchSize: 4, startDelayMs: 0 })
      await vi.waitFor(async () => {
        expect(await storedRecord(root, brandString<SessionId>('chunk-0'))).toBeUndefined()
        expect(await storedRecord(root, brandString<SessionId>('chunk-68'))).toBeUndefined()
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('chunk-69'))).toEqual(newest)
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('chunk-69')))?.values['cache-test/marks'])
        .toEqual({ marks: ['chunk-69'] })
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('pruned 69 records'))
      }, { timeout: 5_000 })
    })

    it('replaces an out-of-budget record with its listing hint rows', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      const identity = {
        formatVersion: SESSION_FORMAT_VERSION,
        createdAt: 7,
        cwd: '/work',
        isSeeded: false,
        inheritedEventCount: SessionLogOffset(0),
      }
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'oldest', {
        contextTimeline: heavyRow(4, 'oldest'),
        title: titleRow(4, 'Old title'),
        sessionListMetadata: listMetadataRow(4),
      }, identity)
      const { cache, info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      // Only the two cheap rows survive; the heavy fold state is gone.
      await vi.waitFor(async () => {
        expect(await storedRows(root, brandString<SessionId>('oldest'))).toEqual({
          title: titleRow(4, 'Old title'),
          sessionListMetadata: listMetadataRow(4),
        })
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('newest'))).toEqual(newest)
      // The lifecycle identity survives, so the listing read still serves the hints.
      expect((await storedRecord(root, brandString<SessionId>('oldest')))?.identity).toEqual(identity)
      const block = cache.cachedSnapshot(headerOf(brandString<SessionId>('oldest'), 7, '/work'))
      expect(block?.values).toEqual({
        title: 'Old title',
        sessionListMetadata: { blank: false, lastPromptAt: null },
      })
      expect(block?.asOfSeq).toBe(4)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('kept lightweight list rows for 1 records'))
      }, { timeout: 5_000 })
    })

    it('deletes an out-of-budget record that has no listing hint rows', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'empty', {})
      await seedRecord(root, 'heavy-only', { contextTimeline: heavyRow(2, 'heavy') })
      const { cache, info, warn } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      await vi.waitFor(async () => {
        expect(await storedRecord(root, brandString<SessionId>('empty'))).toBeUndefined()
        expect(await storedRecord(root, brandString<SessionId>('heavy-only'))).toBeUndefined()
      }, { timeout: 5_000 })
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('empty')))).toBeUndefined()
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('heavy-only')))).toBeUndefined()
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('pruned 2 records'))
      }, { timeout: 5_000 })
      expect(warn).not.toHaveBeenCalled()
    })

    it('accounts an already-lightweight record without rewriting it', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      const light: CheckpointRecord['rows'] = { title: titleRow(3, 'Kept title'), sessionListMetadata: listMetadataRow(3) }
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'light', light)
      const { cache, info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('kept lightweight list rows for 1 records'))
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('light'))).toEqual(light)
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('light')))?.values.title).toBe('Kept title')
    })

    it('keeps listing hints across a scan larger than one chunk', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      for (let index = 0; index < 70; index += 1) {
        const seq = index + 1
        await seedRecord(root, `hint-${String(index)}`, {
          ...rowsFor(seq, `hint-${String(index)}`),
          title: titleRow(seq, `title-${String(index)}`),
          sessionListMetadata: listMetadataRow(seq),
        })
      }
      const complete = {
        ...rowsFor(70, 'hint-69'),
        title: titleRow(70, 'title-69'),
        sessionListMetadata: listMetadataRow(70),
      }
      const { cache } = await budgetHarness(root, rowBytes(complete) + 16, { batchSize: 4, startDelayMs: 0 })
      await vi.waitFor(async () => {
        expect(await storedRows(root, brandString<SessionId>('hint-0'))).toEqual({
          title: titleRow(1, 'title-0'),
          sessionListMetadata: listMetadataRow(1),
        })
        expect(await storedRows(root, brandString<SessionId>('hint-68'))).toEqual({
          title: titleRow(69, 'title-68'),
          sessionListMetadata: listMetadataRow(69),
        })
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('hint-69'))).toEqual(complete)
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('hint-0')))?.values.title).toBe('title-0')
    })

    it('retains modelSelection alongside title and sessionListMetadata when lightening records', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      const modelSelection = { ver: 3, seq: SessionSeq(4), val: { lastUsed: null, next: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } }
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'older', {
        ...rowsFor(4, 'older'),
        title: titleRow(4, 'Kept title'),
        sessionListMetadata: listMetadataRow(4),
        modelSelection,
      })
      const { info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('kept lightweight list rows for 1 records'))
      }, { timeout: 5_000 })
      expect(await storedRows(root, brandString<SessionId>('older'))).toEqual({
        title: titleRow(4, 'Kept title'),
        sessionListMetadata: listMetadataRow(4),
        modelSelection,
      })
    })

    it('prunes records that share a watermark by key order', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(9, 'newest')
      await seedRecord(root, 'newest', newest)
      // Two records at the same watermark: the sort's key tie-break decides.
      await seedRecord(root, 'tie-a', rowsFor(5, 'tie-a'))
      await seedRecord(root, 'tie-b', rowsFor(5, 'tie-b'))
      const { info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('pruned 2 records'))
      }, { timeout: 5_000 })
      expect(await storedRecord(root, brandString<SessionId>('tie-a'))).toBeUndefined()
      expect(await storedRecord(root, brandString<SessionId>('tie-b'))).toBeUndefined()
      expect(await storedRows(root, brandString<SessionId>('newest'))).toEqual(newest)
    })

    it('stays silent when a running pass has nothing to retain or prune', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const { info, warn } = await budgetHarness(root, 1024, passTiming)
      // Give the scheduled pass its turn: an empty inventory reports nothing.
      await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      expect(info).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    })

    it('serves a listing read while the pass runs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      for (let index = 0; index < 70; index += 1) {
        await seedRecord(root, `live-${String(index)}`, rowsFor(index + 1, `live-${String(index)}`))
      }
      const newest = rowsFor(70, 'live-69')
      const { cache, info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      // Let the pass start, then serve a listing row synchronously while it streams.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      const started = Date.now()
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('live-69')))?.values['cache-test/marks'])
        .toEqual({ marks: ['live-69'] })
      expect(Date.now() - started).toBeLessThan(1_000)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('retained 1 records'))
      }, { timeout: 5_000 })
      // The pass and the listing face agree afterwards.
      expect(cache.cachedSnapshot(headerOf(brandString<SessionId>('live-69')))?.values['cache-test/marks'])
        .toEqual({ marks: ['live-69'] })
    })

    it('never replaces a checkpoint written while the pass runs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const target = brandString<SessionId>('live-target')
      await seedRecord(root, 'live-target', rowsFor(1, 'seeded'))
      for (let index = 0; index < 70; index += 1) {
        await seedRecord(root, `other-${String(index)}`, rowsFor(index + 10, `other-${String(index)}`))
      }
      const newest = rowsFor(80, 'other-69')
      const { cache, ctx, info } = await budgetHarness(root, rowBytes(newest) + 16, passTiming)
      // Write a live checkpoint while the pass is scanning: the fresh cut must
      // survive even though the pass ranked the older record for pruning.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      const session = await createLiveSession(ctx, { id: target })
      mark(session, ['live-mark'])
      await cache.write(session)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('pruned'))
      }, { timeout: 5_000 })
      const rows = await storedRows(root, target)
      expect(rows?.['cache-test/marks']?.val).toEqual({ marks: ['live-mark'] })
      expect(rows?.['contextTimeline']).toBeUndefined()
    })

    it('preserves small subagentCatalog rows alongside listing hints while stripping oversized catalogs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
      roots.push(root)
      const newest = rowsFor(20, 'newest')
      const emptyLeafCatalog = { ver: 1, seq: SessionSeq(5), val: { count: 0 } }
      const largeCatalog = {
        ver: 1,
        seq: SessionSeq(4),
        val: { entries: Array.from({ length: 30 }, (_, index) => ({ id: `child-${String(index)}`, label: 'x'.repeat(30) })) },
      }
      await seedRecord(root, 'newest', newest)
      await seedRecord(root, 'leaf-child', {
        ...rowsFor(5, 'leaf-heavy'),
        title: titleRow(5, 'Leaf'),
        subagentCatalog: emptyLeafCatalog,
      })
      await seedRecord(root, 'huge-parent', {
        ...rowsFor(4, 'parent-heavy'),
        title: titleRow(4, 'Huge'),
        subagentCatalog: largeCatalog,
      })
      const { info } = await budgetHarness(root, 1, passTiming)
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('retained 1 records'))
      }, { timeout: 5_000 })
      // Empty leaf keeps its small subagentCatalog row; heavy fold rows are dropped.
      expect(await storedRows(root, brandString<SessionId>('leaf-child'))).toEqual({
        title: titleRow(5, 'Leaf'),
        subagentCatalog: emptyLeafCatalog,
      })
      // Oversized catalog (> 512 bytes) is dropped while title remains.
      expect(await storedRows(root, brandString<SessionId>('huge-parent'))).toEqual({
        title: titleRow(4, 'Huge'),
      })
    })
  })
})

describe('SessionProjectionCache summary reads', () => {
  it('serves the summary block from stored rows and excludes the marked unit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projcache-'))
    roots.push(root)
    await seedRecord(root, 'summary-watermark', {
      'cache-test/marks': { ver: 1, seq: SessionSeq(5), val: { marks: ['primary'] } },
      'cache-test/summary-excluded': { ver: 1, seq: SessionSeq(1), val: { n: 3 } },
    })
    const { ctx } = await harness({ root })
    await ctx.sessionProjections.register(summaryExcludedUnit)
    const summaryKeys = ctx.sessionProjections.summaryKeys()

    // The summary watermark follows the served rows only: the marked row sits
    // at seq 1, and its absence must not drag the summary block down.
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('summary-watermark')), summaryKeys)).toEqual({
      asOfSeq: 5,
      values: { 'cache-test/marks': { marks: ['primary'] } },
      meta: { 'cache-test/marks': rowMeta(5) },
    })
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('summary-watermark')))).toEqual({
      asOfSeq: 1,
      values: {
        'cache-test/marks': { marks: ['primary'] },
        'cache-test/summary-excluded': { n: 3 },
      },
      meta: {
        'cache-test/marks': rowMeta(5),
        'cache-test/summary-excluded': rowMeta(1),
      },
    })
    // No record for this id: a key-subset read reports absence like the complete face.
    expect(cachedSnapshot(ctx, headerOf(brandString<SessionId>('summary-absent')), summaryKeys)).toBeUndefined()
  })
})

describe('resume-row audit', () => {
  it('writes the resume row for a state that covers its log', async () => {
    const { ctx, root } = await harness()
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('resume-audit-ok') })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessionProjectionCache.write(session)
    expect((await storedRows(root, session.id))?.['$resume']).toBeDefined()
    expect(ctx.sessionProjectionCache.windowResume(session.id)).toBeDefined()
  })

  it('omits the resume row when the exported state omits a surface event it covers', async () => {
    const { ctx, root } = await harness()
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('resume-audit-bad') })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const healthy = session.resumeState()
    expect(healthy.surface.nodes.length).toBeGreaterThan(0)
    const tampered = { ...healthy, surface: { ...healthy.surface, nodes: healthy.surface.nodes.slice(0, -1) } }
    const spy = vi.spyOn(session, 'resumeState').mockReturnValue(tampered)
    await ctx.sessionProjectionCache.write(session)
    spy.mockRestore()
    expect((await storedRows(root, session.id))?.['$resume']).toBeUndefined()
    expect(ctx.sessionProjectionCache.windowResume(session.id)).toBeUndefined()
  })

  it('coldSnapshot preserves valid $resume and $ext:* rows and drops rows ahead of the observed log', async () => {
    const { ctx, root } = await harness()
    ctx.sessionProjections.registerCheckpointExtension('testExt', {
      version: 2,
      export: () => ({ ok: true }),
    })
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('cold-preserve-resume') })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessionProjectionCache.write(session)
    const before = await storedRows(root, session.id)
    expect(before?.['$resume']).toBeDefined()
    expect(before?.['$ext:testExt']).toBeDefined()

    // Cold read covering at least the resume cut keeps $resume and $ext:* intact.
    const writtenSame = whenWritten(ctx, session.id)
    ctx.sessionProjectionCache.coldSnapshot(session.header, SessionLogOffset(0), session.snapshotEvents())
    await writtenSame
    const afterSame = await storedRows(root, session.id)
    expect(afterSame?.['$resume']).toEqual(before?.['$resume'])
    expect(afterSame?.['$ext:testExt']).toEqual(before?.['$ext:testExt'])
    expect(ctx.sessionProjectionCache.windowResume(session.id)).toBeDefined()

    // Cold read over a shorter log drops $resume and $ext:* whose cut leads the log end.
    const writtenShort = whenWritten(ctx, session.id)
    ctx.sessionProjectionCache.coldSnapshot(session.header, SessionLogOffset(0), session.snapshotEvents().slice(0, 1))
    await writtenShort
    const afterShort = await storedRows(root, session.id)
    expect(afterShort?.['$resume']).toBeUndefined()
    expect(afterShort?.['$ext:testExt']).toBeUndefined()
    expect(ctx.sessionProjectionCache.windowResume(session.id)).toBeUndefined()
  })

  it('audits large unverified ranges asynchronously across multiple chunks and omits mismatched cuts', async () => {
    const { ctx, root } = await harness({ config: { writeEveryEvents: 100, writeIntervalMs: 60_000, auditChunkSize: 2 } })
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('chunked-audit') })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'three' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await ctx.sessionProjectionCache.write(session)
    expect((await storedRows(root, session.id))?.['$resume']).toBeDefined()

    // Mismatched resume cuts omit $resume and report once.
    const healthy = session.resumeState()
    const badThrough = vi.spyOn(session, 'resumeState').mockReturnValueOnce({ ...healthy, throughSeq: SessionSeq(0) })
    await ctx.sessionProjectionCache.write(session)
    badThrough.mockRestore()
    expect((await storedRows(root, session.id))?.['$resume']).toBeUndefined()

    const badSurface = vi.spyOn(session, 'resumeState').mockReturnValueOnce({
      ...healthy,
      surface: { ...healthy.surface, throughSeq: SessionSeq(0) },
    })
    await ctx.sessionProjectionCache.write(session)
    badSurface.mockRestore()
    expect((await storedRows(root, session.id))?.['$resume']).toBeUndefined()
  })

  it('trims live resident prefix in place after a durable post-compaction checkpoint and honors config thresholds', async () => {
    const { ctx } = await harness({
      config: {
        writeEveryEvents: 1000,
        writeIntervalMs: 60_000,
        liveTrimMinResidentEvents: 6,
        liveTrimMinReclaimEvents: 2,
      },
    })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-trim-cache') })
    const u1 = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'old 1' }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
    const u2 = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'old 2' }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
    session.append('request/header', { reason: 'initial', header: { config: { provider: 'mock', model: 'mock' } } })
    const summary = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'summary' }], source: { kind: 'user' } }), {
      surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u2.seq },
      sourceEventSeqs: [u1.seq, u2.seq],
    })
    session.append('request/header', { reason: 'series', header: { config: { provider: 'mock', model: 'mock' } } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'new' }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
    const trimSpy = vi.fn(() => true)
    Object.defineProperty(session, 'trimResidentPrefix', { value: trimSpy, configurable: true })
    await ctx.sessionProjectionCache.write(session)
    expect(trimSpy).toHaveBeenCalledTimes(1)
    expect(trimSpy).toHaveBeenCalledWith(SessionLogOffset(summary.seq), undefined)

    // Below threshold or disabled (`0`) never calls trimResidentPrefix.
    trimSpy.mockClear()
    ctx.sessionProjectionCache.config.liveTrimMinReclaimEvents = 100
    await ctx.sessionProjectionCache.write(session)
    expect(trimSpy).not.toHaveBeenCalled()

    ctx.sessionProjectionCache.config.liveTrimMinReclaimEvents = 1
    ctx.sessionProjectionCache.config.liveTrimMinResidentEvents = 100
    await ctx.sessionProjectionCache.write(session)
    expect(trimSpy).not.toHaveBeenCalled()

    ctx.sessionProjectionCache.config.liveTrimMinResidentEvents = 0
    await ctx.sessionProjectionCache.write(session)
    expect(trimSpy).not.toHaveBeenCalled()
  })
})
