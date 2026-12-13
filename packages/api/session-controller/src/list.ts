/** Cold-safe Session list and search projection. */

import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionHeader, SessionId, SessionOrigin } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionProjectionMap, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  SessionQueryError,
  type SessionRecord,
  type SessionSearchCursor,
  type SessionTitleObservationResult,
} from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  SessionListMetadata, SessionProjectionHints, SessionSearchItem,
  SessionSearchValue, SessionSummary,
} from './types.ts'
import type { SessionActiveWorkTracker } from './active-work.ts'

const SEARCH_PROVIDER_CALL_LIMIT = 100
const SESSION_SEARCH_QUERY_MAX_CHARS = 500
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * Largest stored artifact a listing may fold only to name its row. A title
 * read decodes the complete log, so this bound keeps that work off the list
 * path for every large history; such a row stays unnamed.
 */
const COLD_TITLE_BACKFILL_MAX_BYTES = 2 * 1024 * 1024

/**
 * Most cold rows one listing may name this way, newest first in query order.
 * Each candidate costs one bounded full-log fold, so a listing pays a fixed
 * ceiling instead of one read per unnamed row.
 */
const COLD_TITLE_BACKFILL_ROW_LIMIT = 16

/**
 * Titles retained per listing instance, keyed by Session. A repeat listing of
 * the same unchanged artifact then costs its stat but no fold; the bound keeps
 * the memo proportional to the rows a deployment can show, never to history.
 */
const COLD_TITLE_MEMO_LIMIT = 64

/** Concurrent metadata reads while judging which candidates are small enough. */
const COLD_TITLE_BACKFILL_STAT_CONCURRENCY = 4

const imageLimitsSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

/**
 * Return the longest prefix containing at most `maximum` Unicode code points.
 * @param value - source text.
 * @param maximum - maximum number of Unicode code points.
 * @returns the source text or its longest allowed prefix.
 */
export function truncateUnicodeCodePoints(value: string, maximum: number): string {
  let count = 0
  let end = 0
  for (const codePoint of value) {
    if (count === maximum) return value.slice(0, end)
    count++
    end += codePoint.length
  }
  return value
}

/** Owns list projection registration, bounded cold summaries, and authorized search. */
export class ApiSessionList {
  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param workSliceMs - Resolved positive integral list-work budget in milliseconds.
   * @param excludedProjectionKeys - deployment-selected keys omitted before rendering catalog hints.
   * @param cacheReadConcurrency - cold rows whose projection-cache records are read at once.
   */
  constructor(
    private readonly ctx: Context,
    private readonly workSliceMs: number,
    private readonly excludedProjectionKeys: ReadonlySet<string> = new Set(),
    private readonly cacheReadConcurrency = 16,
    private readonly activeWork?: SessionActiveWorkTracker,
  ) {}

  /**
   * Acquire projection readers before exposing dependent operations.
   * @returns when all required registrations are ready.
   */
  async initialize(): Promise<void> {
    await this.ctx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      stateSchema: z.null(),
      init: () => null,
      apply: state => state,
      wire: {
        viewSchema: imageLimitsSchema,
        view: () => this.ctx.attachments.imageLimits,
        summary: false,
      },
      stateVersion: 1,
    })
  }

  /**
   * Cold title observations keyed by Session, guarded by the artifact size that
   * produced them. Both found titles and confirmed-untitled logs are memoized so
   * unchanged untitled artifacts do not re-decompress on every listing; a grown
   * or replaced log changes size and is refolded.
   */
  private readonly coldTitles = new Map<SessionId, { readonly sizeBytes: number; readonly hint: SessionProjectionHints | undefined }>()

  /**
   * Build one current attached-Session summary.
   * Blankness and recency come from `sessionQuery.getListMetadata`; projection
   * hints carry every summary key computed through `snapshot`. The first call
   * for a Session computes these projections over its whole in-memory log, and
   * later calls advance them incrementally. The metadata read and the hint with
   * the same key come from one cell; the metadata read does not depend on any
   * other unit's view.
   * @param session - attached Session to summarize.
   * @returns current list metadata and available projections.
   */
  summaryFor(session: Session): SessionSummary {
    const metadata = this.ctx.sessionQuery.getListMetadata(session)
    const projections = this.projectionsFor(session.header, session)
    const work = this.activeWork?.forSession(session.id)
    return {
      sessionId: session.id,
      updatedAt: updatedAt(session.header, metadata),
      agentAvailable: this.ctx.agents.get(session.id)?.session === session,
      formatStatus: 'current',
      running: this.ctx.agents.get(session.id)?.status === 'running',
      ...(work !== undefined && work.runningSubagents > 0 ? { runningSubagents: work.runningSubagents } : {}),
      ...(work !== undefined && work.runningJobs > 0 ? { runningJobs: work.runningJobs } : {}),
      blank: metadata.blank,
      ...listFields(session.header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Read every visible attached and persisted Session without activating an Agent.
   * @param signal - optional cancellation for persistence reads and summary generation.
   * @param options - when `includeArchived` is true, archived Sessions are listed too.
   * @returns visible Session summaries ordered by activity.
   */  async list(signal?: AbortSignal, options?: { readonly includeArchived?: boolean }): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const registry = options?.includeArchived === true ? undefined : this.ctx.get('workspaceRegistry')
    const archived = registry?.archivedSessionIds
    const excludeSessionIds = archived === undefined || archived.length === 0 ? undefined : new Set(archived)
    // Subagent rows are reached through their parent's catalog, never through
    // this list; excluding them there keeps the pull to ordinary Sessions.
    const records = await this.ctx.sessionQuery.listSessions(signal, {
      ...(excludeSessionIds === undefined ? {} : { excludeSessionIds }),
      excludeSubagentSessions: true,
    })
    signal?.throwIfAborted()
    const items: SessionSummary[] = []
    const cold: SessionRecord[] = []
    const coldBlocks = new Map<SessionId, SessionProjectionHints | undefined>()
    let yieldDeadline = performance.now() + this.workSliceMs
    for (const record of records) {
      signal?.throwIfAborted()
      const live = this.ctx.sessions.get(record.header.id)
      if (live !== undefined) {
        items.push(this.summaryFor(live))
      } else if (record.header.cwd !== undefined) {
        cold.push(record)
      }
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    if (this.ctx.get('sessionProjectionCache')?.cachedSnapshotAsync !== undefined) {
      // Cold rows read their cache records from disk concurrently, off the event loop.
      let nextCold = 0
      const readCold = async (): Promise<void> => {
        for (let index = nextCold++; index < cold.length; index = nextCold++) {
          signal?.throwIfAborted()
          const { header } = cold[index] as SessionRecord
          coldBlocks.set(header.id, await this.coldProjections(header))
        }
      }
      await Promise.all(Array.from({ length: Math.min(this.cacheReadConcurrency, cold.length) }, readCold))
      signal?.throwIfAborted()
      yieldDeadline = performance.now() + this.workSliceMs
    } else {
      for (const record of cold) {
        signal?.throwIfAborted()
        coldBlocks.set(record.header.id, this.cachedProjections(record.header))
        if (performance.now() >= yieldDeadline) {
          await scheduler.yield()
          signal?.throwIfAborted()
          yieldDeadline = performance.now() + this.workSliceMs
        }
      }
    }
    // Cache first: only rows the cache could not name pay the bounded title read.
    const backfilledTitles = await this.coldTitleHints(cold, coldBlocks, signal, {
      ...(excludeSessionIds === undefined ? {} : { excludeSessionIds }),
      excludeSubagentSessions: true,
    })
    for (const record of cold) {
      signal?.throwIfAborted()
      const projections = withBackfilledTitle(
        coldBlocks.get(record.header.id),
        backfilledTitles.get(record.header.id),
      )
      items.push(this.summarizeCold(record, projections))
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    signal?.throwIfAborted()
    items.sort((left, right) => right.updatedAt - left.updatedAt)
    return items
  }

  /**
   * Fold the latest logged title for cold rows the cache served no title for.
   *
   * The listing never decodes a large Session: a candidate first proves its
   * artifact small through persistence metadata, and only then pays one
   * bounded full-log fold. Candidates and their reads are bounded, one
   * unreadable row never fails the listing, and cancellation stays fatal.
   * @param cold - cold rows in list order (newest first).
   * @param blocks - the cache block already resolved for each cold row.
   * @param signal - cancellation for metadata and log reads.
   * @param exclusions - the listing's own archived and subagent exclusions, so
   *   the title fold never pulls the rows this listing already hid.
   * @returns title hints keyed by Session id; empty when nothing was read.
   */
  private async coldTitleHints(
    cold: readonly SessionRecord[],
    blocks: ReadonlyMap<SessionId, SessionProjectionHints | undefined>,
    signal: AbortSignal | undefined,
    exclusions: { readonly excludeSessionIds?: ReadonlySet<SessionId>; readonly excludeSubagentSessions: boolean },
  ): Promise<ReadonlyMap<SessionId, SessionProjectionHints>> {
    const hints = new Map<SessionId, SessionProjectionHints>()
    // The deployment removed title from list hints; a backfilled one would
    // re-introduce exactly the value it excluded.
    if (this.excludedProjectionKeys.has('title')) return hints
    const query = this.ctx.get('sessionQuery')
    const persistence = this.ctx.get('sessionPersistence')
    if (query === undefined || persistence === undefined) return hints
    const candidates: SessionRecord[] = []
    for (const record of cold) {
      if (candidates.length === COLD_TITLE_BACKFILL_ROW_LIMIT) break
      const block = blocks.get(record.header.id)
      // A present key is the cache's answer, including an explicit "no title".
      if (block !== undefined && Object.hasOwn(block.values, 'title')) continue
      candidates.push(record)
    }
    if (candidates.length === 0) return hints
    const sizes = new Map<SessionId, number>()
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        signal?.throwIfAborted()
        const record = candidates[cursor]
        cursor += 1
        if (record === undefined) return
        try {
          const stored = await persistence.stat(record.header.id, signal === undefined ? undefined : { signal })
          const sizeBytes = stored?.sizeBytes
          // An unknown size keeps the row unnamed: the fold's cost is unproven.
          if (sizeBytes !== undefined && sizeBytes <= COLD_TITLE_BACKFILL_MAX_BYTES) sizes.set(record.header.id, sizeBytes)
        } catch (error: unknown) {
          if (signal?.aborted) signal.throwIfAborted()
          this.ctx.logger.warn(
            `api-session.list: title source size for "${record.header.id}" is unavailable; serving the row without it: ${String(error)}`,
          )
        }
      }
    }
    await Promise.allSettled(
      Array.from({ length: Math.min(COLD_TITLE_BACKFILL_STAT_CONCURRENCY, candidates.length) }, worker),
    )
    signal?.throwIfAborted()
    const unmemoized: SessionId[] = []
    for (const record of candidates) {
      const sizeBytes = sizes.get(record.header.id)
      if (sizeBytes === undefined) continue
      const memo = this.coldTitles.get(record.header.id)
      if (memo !== undefined && memo.sizeBytes === sizeBytes) {
        if (memo.hint !== undefined) hints.set(record.header.id, memo.hint)
        continue
      }
      // An artifact that changed since the fold keeps no reusable title.
      if (memo !== undefined) this.coldTitles.delete(record.header.id)
      unmemoized.push(record.header.id)
    }
    if (unmemoized.length === 0) return hints
    let observations: readonly SessionTitleObservationResult[]
    try {
      observations = await query.readTitleSnapshots(unmemoized, signal, exclusions)
    } catch (error: unknown) {
      if (signal?.aborted) signal.throwIfAborted()
      this.ctx.logger.warn(
        `api-session.list: title backfill failed; serving the listed rows without it: ${String(error)}`,
      )
      return hints
    }
    for (const observation of observations) {
      if (observation.status === 'rejected') continue
      const title = observation.value.title
      if (title === undefined) {
        this.rememberColdTitle(observation.sessionId, sizes.get(observation.sessionId), undefined)
        continue
      }
      const hint = {
        kind: 'cached' as const,
        asOfSeq: title.eventSeq,
        values: { title: title.title },
      }
      hints.set(observation.sessionId, hint)
      this.rememberColdTitle(observation.sessionId, sizes.get(observation.sessionId), hint)
    }
    return hints
  }

  /**
   * Retain one cold title fold outcome for the artifact size that produced it.
   * @param sessionId - Session the title was folded for.
   * @param sizeBytes - artifact size that produced the observation, when known.
   * @param hint - the title-only cached hint, or `undefined` when the log carried no title.
   */
  private rememberColdTitle(
    sessionId: SessionId,
    sizeBytes: number | undefined,
    hint: SessionProjectionHints | undefined,
  ): void {
    if (sizeBytes === undefined) return
    this.coldTitles.delete(sessionId)
    if (this.coldTitles.size >= COLD_TITLE_MEMO_LIMIT) {
      const oldest = this.coldTitles.keys().next()
      if (!oldest.done) this.coldTitles.delete(oldest.value)
    }
    this.coldTitles.set(sessionId, { sizeBytes, hint })
  }

  /**
   * Build one cold-Session summary from already resolved projection hints.
   * @param record - listed record for the unattached Session.
   * @param projections - cache block plus any backfilled title hint.
   * @returns the list row.
   */
  private summarizeCold({ header, formatStatus }: SessionRecord, projections: SessionProjectionHints | undefined): SessionSummary {
    const metadata = projections?.values.sessionListMetadata
    const work = this.activeWork?.forSession(header.id)
    return {
      sessionId: header.id,
      updatedAt: updatedAt(header, metadata),
      agentAvailable: false,
      ...(formatStatus === undefined ? {} : { formatStatus }),
      running: false,
      ...(work !== undefined && work.runningSubagents > 0 ? { runningSubagents: work.runningSubagents } : {}),
      ...(work !== undefined && work.runningJobs > 0 ? { runningJobs: work.runningJobs } : {}),
      // A large, metadata-less, or inaccessible cache miss remains unknown and visible.
      blank: metadata?.blank ?? false,
      ...listFields(header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Search current visible message content without activating any matching Session.
   * @param query - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  async search(query: string, signal: AbortSignal): Promise<SessionSearchValue> {
    const normalizedQuery = normalizeSearchQuery(query)
    signal.throwIfAborted()
    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }
    try {
      const isVisible = this.searchVisibility(signal)
      const authorized: SessionSearchItem[] = []
      const acceptedIds = new Set<SessionId>()
      const seenCursors = new Set<SessionSearchCursor>()
      let cursor: SessionSearchCursor | undefined
      let providerCalls = 0
      let pageLimit = SESSION_SEARCH_RESULT_LIMIT
      while (authorized.length <= SESSION_SEARCH_RESULT_LIMIT) {
        signal.throwIfAborted()
        if (providerCalls >= SEARCH_PROVIDER_CALL_LIMIT) {
          throw new Error(`session search provider exceeded the ${SEARCH_PROVIDER_CALL_LIMIT}-call work budget`)
        }
        providerCalls++
        const requestedCursor = cursor
        const requestedLimit = pageLimit
        let page
        try {
          page = await provider.searchSessions({
            query: normalizedQuery,
            eventFilters: [
              { kind: 'type', values: ['user/message', 'assistant/message'] },
              { kind: 'surface', values: ['current'] },
            ],
            limit: requestedLimit,
            ...(requestedCursor === undefined ? {} : { cursor: requestedCursor }),
          }, { signal })
          signal.throwIfAborted()
        } catch (error: unknown) {
          signal.throwIfAborted()
          if (requestedCursor === undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_INVALID_LIMIT'
            && requestedLimit > 1) {
            pageLimit = Math.max(1, Math.floor(requestedLimit / 2))
            continue
          }
          if (requestedCursor !== undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_STALE_CURSOR') {
            authorized.length = 0
            acceptedIds.clear()
            seenCursors.clear()
            cursor = undefined
            continue
          }
          throw error
        }
        if (page.items.length > requestedLimit) {
          throw new Error(`session search provider returned ${String(page.items.length)} items; maximum is ${String(requestedLimit)}`)
        }
        for (const hit of page.items) {
          if (authorized.length > SESSION_SEARCH_RESULT_LIMIT) continue
          if (hit.bestMatch.sessionId !== hit.header.id
            || hit.bestMatch.surface !== 'current'
            || !MESSAGE_TYPES.has(hit.bestMatch.type)
            || acceptedIds.has(hit.header.id)) continue
          const visible = await isVisible(hit.header.id)
          signal.throwIfAborted()
          if (!visible) continue
          acceptedIds.add(hit.header.id)
          authorized.push({
            sessionId: hit.header.id,
            snippet: truncateUnicodeCodePoints(hit.bestMatch.snippet, SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS),
          })
        }
        if (page.nextCursor !== undefined) {
          if (seenCursors.has(page.nextCursor)) {
            throw new Error('session search provider repeated a continuation cursor')
          }
          seenCursors.add(page.nextCursor)
        }
        if (authorized.length > SESSION_SEARCH_RESULT_LIMIT || page.nextCursor === undefined) break
        cursor = page.nextCursor
      }
      return {
        items: authorized.slice(0, SESSION_SEARCH_RESULT_LIMIT),
        hasMore: authorized.length > SESSION_SEARCH_RESULT_LIMIT,
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
  }

  /**
   * Decide search visibility one hit at a time: a hit is shown when its Session
   * is attached or stored and its current header names a working directory,
   * which is the visibility a complete `listSessions` gives. A search returns a
   * bounded page, so checking its hits reads a few stored headers instead of
   * listing every stored Session; a stored header that cannot be read hides the hit.
   * @param signal - cancellation for stored-header reads.
   * @returns a per-search check that reads each Session at most once.
   */
  private searchVisibility(signal: AbortSignal): (sessionId: SessionId) => Promise<boolean> {
    const decided = new Map<SessionId, boolean>()
    return async (sessionId) => {
      const known = decided.get(sessionId)
      if (known !== undefined) return known
      let header = this.ctx.sessions.get(sessionId)?.header
      if (header === undefined) {
        try {
          header = (await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal }))?.header
        } catch (_unreadableStoredHeader) {
          // The hit stays hidden; cancellation still ends the search.
          signal.throwIfAborted()
        }
      }
      // Subagent children and side conversations are not sidebar rows, so they take no result slot; a rewind
      // child is one.
      const visible = header?.cwd !== undefined && header.origin !== 'subagent' && header.origin !== 'side'
      decided.set(sessionId, visible)
      return visible
    }
  }

  private projectionsFor(
    header: SessionHeader,
    session: Session,
  ): SessionProjectionHints | undefined {
    try {
      // The live registry computes the block for this Session: its watermark
      // shares the sequence space of the Session's baselines and frames.
      const snapshot = this.ctx.sessionProjections.getProjections(session, this.listedKeys())
      // A unit stopped by a failed transition drops the column as its own fold did.
      if ('error' in snapshot) throw snapshot.error
      return hintsOf('sequenced', snapshot, this.hintValues)
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`,
      )
      return undefined
    }
  }

  /**
   * The summary keys a list row serves: the registry's summary key set minus the
   * deployment exclusions. The registry derives that set from its registrations
   * and hands back one stable set until the key table changes, so a row cannot
   * carry a unit that declares itself summary-excluded.
   * @returns the keys both projection faces serve.
   */
  private listedKeys(): ReadonlySet<Extract<keyof SessionProjectionMap, string>> {
    const summary = this.ctx.sessionProjections.summaryKeys()
    return this.excludedProjectionKeys.size === 0
      ? summary
      : new Set([...summary].filter(key => !this.excludedProjectionKeys.has(key)))
  }

  /**
   * The cached block of one cold row through the synchronous cache face, for a
   * cache without `cachedSnapshotAsync`. A failing read serves the row without it.
   * @param header - the cold row's stored header.
   * @returns the row's cached hints, or `undefined` without a usable record.
   */
  private cachedProjections(header: SessionHeader): SessionProjectionHints | undefined {
    const cache = this.ctx.get('sessionProjectionCache')
    try {
      const listed = this.listedKeys()
      const current = cache !== undefined
        ? cache.cachedSnapshot(header, listed, this.excludedProjectionKeys)
        : this.ctx.get('sessionProjections')?.getProjectionsFromCache(header, listed)
      return hintsOf('cached', current
        ?? this.predecessorTitle(header), this.hintValues)
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`)
      return undefined
    }
  }

  /**
   * The cached block of one cold row, read from disk without blocking the event
   * loop. A cold row reads the persisted cache by header alone; the cache serves
   * seeded and unseeded lifecycles alike because a listing never seeds a fold,
   * and the watermark is the stored record's own. Like {@link projectionsFor}, a
   * failing read serves the row without it.
   * @param header - the cold row's stored header.
   * @returns the row's cached hints, or `undefined` without a usable record.
   */
  private async coldProjections(header: SessionHeader): Promise<SessionProjectionHints | undefined> {
    const cache = this.ctx.get('sessionProjectionCache')
    try {
      const block = await cache?.cachedSnapshotAsync?.(
        header,
        this.listedKeys(),
        this.excludedProjectionKeys,
        { hint: true },
      )
      return hintsOf('cached', block ?? this.predecessorTitle(header), this.hintValues)
    } catch (error) {
      this.ctx.logger.warn(`api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`)
      return undefined
    }
  }

  /**
   * The title a cold row still lends from a record written under an earlier
   * Session format, through the projection registry's header-only cache read.
   * A deployment that removed `title` from its list hints re-introduces nothing.
   * @param header - the cold row's stored header.
   * @returns the title-only cached hints, or `undefined` without a usable record.
   */
  private predecessorTitle(header: SessionHeader): ProjectionSnapshot | undefined {
    if (this.excludedProjectionKeys.has('title')) return undefined
    return this.ctx.sessionProjections.getProjectionsFromCache(
      header,
      ['title'],
      { acceptLowerFormatVersion: true },
    )
  }

  /**
   * Narrow one pushed block to the values its units allow in a listing.
   * @param values - the block's complete summary values.
   * @returns the narrowed block, or the same reference when no unit declares a bound.
   */
  private readonly hintValues = (
    values: Partial<SessionProjectionSummaryValues>,
  ): Partial<SessionProjectionSummaryValues> =>
    // A hintView is typed to return its unit's own wire view, so the narrowed
    // block carries the same values the complete block did.
    this.ctx.sessionProjections.hintValues(values)
}

/**
 * Wrap one summary projection block as Session-list hints of the named sequence space.
 * The block is the summary key set's values, not every value the source holds,
 * narrowed to the values each unit allows in a pushed listing.
 * @param kind - which sequence space the block's watermark belongs to.
 * @param block - the block, or `undefined` when no source served one.
 * @param narrow - unit-declared narrowing applied to every value the block carries.
 * @returns the hints, or `undefined` when the block is absent or carries no value.
 */
function hintsOf(
  kind: SessionProjectionHints['kind'],
  block: ProjectionSnapshot | undefined,
  narrow: (
    values: Partial<SessionProjectionSummaryValues>,
  ) => Partial<SessionProjectionSummaryValues>,
): SessionProjectionHints | undefined {
  if (block === undefined || Object.keys(block.values).length === 0) return undefined
  // Listing hints contain every summary wire value the source holds, bounded to
  // what a listing needs; cached hints remain partial because missing cache rows
  // are never folded here.
  return { kind, asOfSeq: block.asOfSeq, values: narrow(block.values) }
}

/**
 * Add one backfilled title to the cache block a cold row already carries.
 * @param block - block served by the projection cache, possibly `undefined`.
 * @param title - title-only hint read from the stored log, possibly `undefined`.
 * @returns the merged block, the one side that exists, or `undefined` for neither.
 */
function withBackfilledTitle(
  block: SessionProjectionHints | undefined,
  title: SessionProjectionHints | undefined,
): SessionProjectionHints | undefined {
  if (title === undefined) return block
  if (block === undefined) return title
  // Both sides are cached hints; the lowest served watermark keeps the block's
  // promise that every value folded through at least `asOfSeq`.
  return {
    kind: block.kind,
    asOfSeq: Math.min(block.asOfSeq, title.asOfSeq),
    values: { ...block.values, ...title.values },
  }
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length === 0) {
    throw new RemoteError('gateway/bad-request', 'session search query must not be empty', {})
  }
  if (normalized.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search query must contain at most ${SESSION_SEARCH_QUERY_MAX_CHARS} UTF-16 code units`,
      {},
    )
  }
  if (normalized.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'session search query must not contain NUL', {})
  }
  return normalized
}

function updatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

function listFields(header: SessionHeader): {
  readonly parentSessionId?: SessionId
  readonly origin?: SessionOrigin
  readonly cwd?: string
} {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}
