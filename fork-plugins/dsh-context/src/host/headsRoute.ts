import type { Context } from '@deepseek-ai/cordis'
import type { CachedSnapshotFace, ListRecordLike, SessionQueryFace, SnapshotProjectionsFace } from './faces'
import type { FoldBounds } from './config'
import { HEAD_VIEW_KEYS, headViewsOfValues, type HeadViews } from './headViews'
import { resolveBounds } from './config'
import { type ColdReadGate, makeColdReadGate } from './coldRead'
import { foldLog } from './detailShadow'
import { buildTimelineHead } from './foldWire'
import { withCost, type CostSource } from './cost'
import { failure, leaseOf, mountPostRoute, observeOf, readBody, reply } from './postRoute'
import { asRecord } from './record'
import type { OverviewCache } from './overviewCache'
import type { HostSession } from './overviewCorpus'

export const HEADS_ROUTE = '/api/dsh-context/heads'

const MAX_HEAD_IDS = 64

// DeepSeek Harness fork modification: agent heads carry detail views.
const HEAD_KEYS = new Set<string>(['contextTimeline', ...HEAD_VIEW_KEYS])

interface PersistenceStatFace {
  stat?(id: string): Promise<unknown>
}

function wantedIdsOf(body: unknown): string[] {
  const data = asRecord(body)
  if (data === null || !Array.isArray(data.ids)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of data.ids) {
    if (typeof entry !== 'string' || entry === '' || seen.has(entry)) continue
    seen.add(entry)
    ids.push(entry)
    if (ids.length >= MAX_HEAD_IDS) break
  }
  return ids
}

function blockOf(
  block: ReturnType<CachedSnapshotFace['cachedSnapshot']>,
): ({ head: unknown; asOfSeq?: number } & HeadViews) | null {
  const served = asRecord(block?.values)
  const head = served?.contextTimeline
  if (head === undefined) return null
  const asOfSeq = typeof block?.asOfSeq === 'number' && Number.isSafeInteger(block.asOfSeq) ? block.asOfSeq : undefined
  return { head, ...(asOfSeq === undefined ? {} : { asOfSeq }), ...headViewsOfValues(served) }
}

async function storedHeaderOf(stat: NonNullable<PersistenceStatFace['stat']>, id: string): Promise<unknown> {
  try {
    const snapshot = asRecord(await stat(id))
    return asRecord(snapshot?.header) ?? undefined
  } catch {
    return undefined
  }
}

export interface HeadsRouteOptions {
  bounds?: FoldBounds
  coldReads?: ColdReadGate
  cost?: CostSource
  cache?: OverviewCache
}

function materializedHeadOf(
  session: HostSession | undefined,
  cost: CostSource | undefined,
): ({ head: unknown; asOfSeq?: number } & HeadViews) | null {
  const materialization = session?.materialization
  const head = asRecord(materialization?.values.contextTimeline)
  if (materialization === undefined || head === null) return null
  return {
    head: withCost(cost, head),
    asOfSeq: materialization.asOfSeq,
    ...headViewsOfValues(asRecord(materialization.values)),
  }
}

async function coldHeadOf(
  observe: ((id: string, options: unknown) => Promise<unknown>) | undefined,
  coldReads: ColdReadGate,
  bounds: FoldBounds,
  cost: CostSource | undefined,
  id: string,
): Promise<{ head: unknown; asOfSeq?: number } | null> {
  const read = observe
  if (read === undefined) return null
  return await coldReads.admit(async () => {
    const observation = await read(id, { projectionMode: 'none' })
    const release = leaseOf(observation)
    try {
      const events = asRecord(observation)?.events
      if (!Array.isArray(events)) return null
      const folded = await foldLog(events, bounds)
      const head = withCost(cost, buildTimelineHead(folded.state))
      return { head, ...(folded.lastSeq >= 0 ? { asOfSeq: folded.lastSeq } : {}) }
    } finally {
      release()
    }
  }) ?? null
}

export function watchHeadsChannel(ctx: Context, options: HeadsRouteOptions = {}): void {
  const bounds = options.bounds ?? resolveBounds(undefined)
  const coldReads = options.coldReads ?? makeColdReadGate()
  const cost = options.cost
  mountPostRoute({
    ctx,
    deps: ['connection', 'sessionQuery', 'sessions', 'sessionProjectionCache', 'sessionProjections'],
    path: HEADS_ROUTE,
    label: 'dsh-context: heads route',
    handler: (c) => {
      const observe = observeOf(c)
      const query = c.get('sessionQuery') as SessionQueryFace
      const cache = c.get('sessionProjectionCache') as CachedSnapshotFace
      const projections = c.get('sessionProjections') as SnapshotProjectionsFace
      const sessions = c.get('sessions') as { get(id: string): unknown }
      const persistence = asRecord(c.get('sessionPersistence')) as PersistenceStatFace | null
      const stat = persistence !== null && typeof persistence.stat === 'function'
        ? persistence.stat.bind(persistence)
        : undefined
      const listSessions = query.listSessions.bind(query)
      const snapshotOf = projections.snapshot.bind(projections)
      const cachedOf = cache.cachedSnapshot.bind(cache)
      const getSession = sessions.get.bind(sessions)

      return async (request: Request): Promise<Response> => {
        const read = await readBody(request)
        if (!read.ok) return read.response
        const ids = wantedIdsOf(read.body)
        if (ids.length === 0) return failure('dsh-context/bad-request', 'missing ids')
        try {
          let headersPromise: Promise<Map<string, unknown>> | undefined
          const headerOf = async (id: string): Promise<unknown> => {
            if (stat !== undefined) return await storedHeaderOf(stat, id)
            headersPromise ??= (async () => {
              const map = new Map<string, unknown>()
              const records = await listSessions()
              for (const record of (Array.isArray(records) ? records : []) as (ListRecordLike | null)[]) {
                const header = asRecord(record?.header)
                if (typeof header?.id === 'string') map.set(header.id, header)
              }
              return map
            })()
            return (await headersPromise).get(id)
          }
          const values: Record<string, { head: unknown; asOfSeq?: number } & HeadViews> = {}
          let materialized = new Map<string, HostSession>()
          let materializedStale = new Set<string>()
          if (options.cache !== undefined) {
            try {
              const loaded = await options.cache.load(new Set(ids))
              materialized = loaded.sessions
              materializedStale = loaded.rebuild
            } catch {}
          }
          const needsHeader: string[] = []
          const needsCold: string[] = []
          for (const id of ids) {
            let picked: ({ head: unknown; asOfSeq?: number } & HeadViews) | null = null
            let session: unknown
            try {
              session = getSession(id)
            } catch {
              session = undefined
            }
            if (session !== undefined) {
              try {
                picked = blockOf(snapshotOf(session, HEAD_KEYS))
              } catch {
                picked = null
              }
            }
            if (picked === null) picked = materializedHeadOf(materialized.get(id), cost)
            if (picked !== null) {
              values[id] = picked
            } else if (!materializedStale.has(id)) {
              needsHeader.push(id)
            } else {
              needsCold.push(id)
            }
          }
          if (needsHeader.length > 0) {
            const headerEntries = await Promise.all(
              needsHeader.map(async id => [id, await headerOf(id)] as const),
            )
            for (const [id, header] of headerEntries) {
              let picked: ({ head: unknown; asOfSeq?: number } & HeadViews) | null = null
              if (header !== undefined) {
                try {
                  picked = blockOf(cachedOf(header, HEAD_KEYS))
                } catch {
                  picked = null
                }
              }
              if (picked !== null) values[id] = picked
              else needsCold.push(id)
            }
          }
          for (const id of needsCold) {
            let picked: ({ head: unknown; asOfSeq?: number } & HeadViews) | null = null
            try {
              picked = await coldHeadOf(observe, coldReads, bounds, cost, id)
            } catch {
              picked = null
            }
            if (picked !== null) values[id] = picked
          }
          return reply({ ok: true, value: values })
        } catch (err) {
          return failure('gateway/internal', err instanceof Error ? err.message : String(err))
        }
      }
    },
  })
}
