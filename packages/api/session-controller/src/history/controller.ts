/** Independent Session snapshots and passive event subscriptions. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  DEFAULT_MAX_MESSAGES, isSmallStoredSource, paginate, paginateSlice, pageRecords, entryFor, addressId,
  readStoredWindow, validateHistoryWindow, validateAddress, validateWindow, windowReadBounds, windowSessionId,
  rejectNotFound, SESSION_WINDOW_FIRST_EVENTS, paginateLiveSession,
} from '../history.ts'
import { EventListener, ProjectionListener } from './listener.ts'
import { elideRecordDetails } from './details.ts'
import { SessionAssistantStreamsListener } from './assistant-stream.ts'
import type {
  SessionEventFrame, SessionEventsPage, SessionPageRequest,
  SessionObserveEventRequest, SessionProjectionsRequest, SessionProjectionFrame,
  SessionAddress, SessionProjectionBaseline, SessionProjectionValues, SessionProjectionsValue, SessionWaitOutput, SessionHistoryRecord,
  SessionProjectionPageRequest, SessionProjectionPageValue,
} from '../types.ts'
import { SESSION_PROJECTION_PAGE_MAX } from '../types.ts'
import { FoldSlots } from './fold-slots.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'


/** Session identity and projection work for one controller read. */
interface ObservationRequest {
  readonly sessionId: SessionId
  /** Whether the read computes projections. */
  readonly projection: boolean
  /** Keys to compute when `projection` is true; omitted computes every unit. */
  readonly projectionKeys?: readonly Extract<keyof SessionProjectionMap, string>[]
}

/** Session snapshots do not share lifetime with passive subscriptions. */
export class HistoryController {

  /** Reconnect state for this controller's assistant subscriptions. */
  readonly streamsListener: SessionAssistantStreamsListener

  private readonly foldSlots: FoldSlots

  /**
   * Mark one Session opening in progress, so stored paged projection reads wait for it.
   * @returns idempotent end of this opening.
   */
  beginOpening(): () => void {
    return this.foldSlots.beginOpening()
  }

  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param maxPageBytes - history page byte budget; `0` disables it.
   * @param projectionPageFoldConcurrency - log folds paged projection reads may run at once.
   * @param windowFirstEvents - first event count a budgeted stored window read requests.
   */
  constructor(
    private readonly ctx: Context,
    private readonly maxPageBytes = 0,
    projectionPageFoldConcurrency = 1,
    readonly windowFirstEvents = SESSION_WINDOW_FIRST_EVENTS,
  ) {
    this.foldSlots = new FoldSlots(projectionPageFoldConcurrency)
    this.streamsListener = new SessionAssistantStreamsListener(this.ctx)
  }

  /**
   * Read a passive page of Session events at an exact cut.
   * @param request - Session identity and optional cut and page window.
   * @param signal - read cancellation.
   * @returns a page at the supplied cut, or the observed log end when omitted.
   */
  async events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const page = await this.completeEvents(request, signal)
    return request.elideDetails === true ? { ...page, records: elideRecordDetails(page.records) } : page
  }

  private async completeEvents(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const spec = resolveHistoryRequest(request)
    const windowId = windowSessionId(this.ctx, request.address)
    // Only the empty tail cut and older pages use a bounded stored window: a
    // page above the stored cursor needs the complete log's interrupted-Turn
    // closers, and a tail page without an explicit cut names no window row.
    if (windowId !== undefined && (spec.throughSeq !== undefined)
      && (spec.throughSeq === -1 || spec.beforeSeq !== undefined)
      && !await isSmallStoredSource(this.ctx, windowId, signal)) {
      const page = await this.pageFromWindow(windowId, spec, signal)
      if (page !== undefined) return page
    }
    const sessionId = addressId(request.address)
    try {
      return await this.usingObservation(
        { sessionId, projection: request.address.kind === 'subagent' },
        signal,
        async (observation) => {
          validateObservationAddress(request.address, observation)
          const live = observation.source === 'live' ? this.ctx.sessions.get(sessionId) : undefined
          if (live !== undefined
            && live.header.createdAt === observation.header.createdAt
            && live.seq >= observation.cursor + 1) {
            const page = await paginateLiveSession(
              this.ctx, live, spec, this.maxPageBytes, this.windowFirstEvents, observation.cursor, signal,
            )
            if (page !== undefined) return page
          }
          return history(observation, spec, this.maxPageBytes)
        },
      )
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    }
  }

  /**
   * Serve one page from a bounded stored window when the Session is not live.
   *
   * Only the empty tail cut (`throughSeq === -1`) and older pages (`beforeSeq`)
   * take this path: those cuts need no dense-array probe of the complete log.
   * An older-page window ends at the page's own cut, so its tail proves the
   * dense anchor directly below that cut while the rows above it — already held
   * by the caller — are never decoded. A window whose tail does not reach that
   * anchor falls back, because an opening balances an interrupted Turn with
   * synthetic closers that the stored window does not contain. A configured
   * byte budget grows the requested row bound from `windowFirstEvents` until the page is
   * decided, so a budget-trimmed page does not decode the alignment bound.
   * @param sessionId - non-live Session addressed by the request.
   * @param request - validated page request.
   * @param signal - caller cancellation for the window read.
   * @returns the message-aligned page, or undefined to use the complete source.
   */
  private async pageFromWindow(
    sessionId: SessionId,
    request: SessionPageRequest & { readonly maxMessages: number },
    signal: AbortSignal,
  ): Promise<SessionEventsPage | undefined> {
    const throughSeq = request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq as number)
    if (throughSeq === -1) {
      const read = await readStoredWindow(this.ctx, sessionId, { signal, maxEvents: 1 })
      if (read === undefined) return undefined
      validateWindow(request.address, read.window, read.projections)
      // A negative cut ends before every event, so the validated page is empty.
      return { cursor: -1, records: [], hasMore: false }
    }
    const beforeSeq = request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq)
    const end = SessionLogOffset(Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1))
    for (const maxEvents of windowReadBounds(request, this.maxPageBytes, this.windowFirstEvents)) {
      signal.throwIfAborted()
      // The page cut is the window end: the read decodes exactly the page's own
      // span instead of every stored row between the cut and the cursor.
      const read = await readStoredWindow(this.ctx, sessionId, { beforeSeq: end, signal, maxEvents })
      if (read === undefined) return undefined
      validateWindow(request.address, read.window, read.projections)
      // A positive cut needs the stored row immediately below it; a cut at seq 0
      // is the real empty page. Anything else needs the complete log.
      if (end > 0 && read.window.events.at(-1)?.seq !== end - 1) return undefined
      const windowBase = SessionLogOffset(read.window.events[0]?.seq ?? read.window.cursor + 1)
      const page = paginateSlice(
        read.window.events,
        windowBase,
        SessionLogOffset(end),
        request.maxMessages,
        request.turnWindow,
        this.maxPageBytes,
      )
      if (page === undefined) continue
      return { cursor: SessionSeq(throughSeq), records: pageRecords(page.events), hasMore: page.hasMore }
    }
    return undefined
  }

  /**
   * Subscribe to Session events without reading or activating the Session.
   * @param request - Session address to subscribe.
   * @param signal - stream cancellation.
   * @returns subscription readiness followed by event frames; readiness does not establish existence.
   */
  async *observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    using listener = new EventListener(this.ctx, addressId(request.address), signal)
    yield { type: 'ready' }
    yield* listener.events()
  }

  /**
   * Read exact projections or migration cache hints without activating the Session.
   * @param request - Session identity whose exact projection baseline is required.
   * @param signal - read cancellation.
   * @returns exact sequenced values, migration cache hints, or null when absent.
   */
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const snapshot = this.ctx.sessionProjections.getProjections(live)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if ('error' in snapshot) throw snapshot.error
        return { kind: 'sequenced', asOfSeq: snapshot.asOfSeq, values: this.ctx.sessionProjections.hintValues(snapshot.values) as SessionProjectionValues }
      } else {
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (stored?.formatStatus === 'migration-required') {
          const cached = this.ctx.sessionProjections.getProjectionsFromCache(stored.header)
          return { kind: 'migration-required', values: this.ctx.sessionProjections.hintValues({ ...cached?.values }) as SessionProjectionValues }
        }
        return await this.usingObservation({ sessionId: request.sessionId, projection: true }, signal, (observation) => {
          const baseline = projections(observation)
          return { kind: 'sequenced' as const, asOfSeq: baseline.asOfSeq, values: this.ctx.sessionProjections.hintValues(baseline.values) }
        })
      }
    } catch (error: unknown) {
      return projectionReadFailure(error, signal)
    }
  }

  /**
   * Read one older slice of a paged projection key without activating the
   * Session. A live Session slices its current value; a stored one slices its
   * newest durable checkpoint when that holds the key, and otherwise its folded log.
   * @param request - Session, paged key, exclusive end index, and item count.
   * @param signal - read cancellation.
   * @returns the items `[start, end)` of the complete array and its length, or null when the Session is absent.
   */
  async projectionPage(request: SessionProjectionPageRequest, signal: AbortSignal): Promise<SessionProjectionPageValue> {
    const { sessionId, key, end, limit } = request
    if (sessionId.length === 0) throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    if (!this.ctx.sessionProjections.pagedKey(key)) {
      throw new RemoteError('gateway/bad-request', `projection key "${key}" is not paged`, {})
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_PROJECTION_PAGE_MAX) {
      throw new RemoteError('gateway/bad-request', `limit must be an integer from 1 through ${String(SESSION_PROJECTION_PAGE_MAX)}`, {})
    }
    if (end !== undefined && (!Number.isSafeInteger(end) || end < 0)) {
      throw new RemoteError('gateway/bad-request', 'end must be a non-negative integer', {})
    }
    const slice = (complete: unknown): SessionProjectionPageValue => {
      const items = Array.isArray(complete) ? complete as JsonValue[] : []
      const stop = Math.min(end ?? items.length, items.length)
      const start = Math.max(0, stop - limit)
      return { items: items.slice(start, stop), start, total: items.length }
    }
    const pagedKey = key as Extract<keyof SessionProjectionMap, string>
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) return slice(this.ctx.sessionProjections.getProjections(live, [pagedKey]).values[pagedKey])
      // A page is decoration beside an opening: stored reads start once no opening is in progress.
      await this.foldSlots.afterOpenings(signal)
      const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
      signal.throwIfAborted()
      // A stored Session's page comes from its newest durable checkpoint when one
      // holds the key: a paged view only appends, so its older items equal the
      // log's, and the pushed window carries the newer ones. Only a Session
      // without such a checkpoint folds its log.
      const cache = this.ctx.get('sessionProjectionCache')
      const partial: Partial<Pick<NonNullable<typeof cache>, 'cachedSnapshotAsync'>> | undefined = cache
      const cached = stored === undefined || cache === undefined ? undefined
        : (typeof partial?.cachedSnapshotAsync === 'function'
          ? await cache.cachedSnapshotAsync(stored.header, [pagedKey])
          : cache.cachedSnapshot(stored.header, [pagedKey]))?.values[pagedKey]
      signal.throwIfAborted()
      if (cached !== undefined || stored?.formatStatus === 'migration-required') return slice(cached)
      // Such folds run in bounded slots, so a level that reads many child pages
      // leaves the main thread to the opening beside it.
      return await this.foldSlots.run(signal, async () => await this.usingObservation(
        { sessionId, projection: true, projectionKeys: [pagedKey] }, signal,
        observation => slice(projections(observation).values[pagedKey]),
      ))
    } catch (error: unknown) {
      return projectionReadFailure(error, signal)
    }
  }

  /**
   * Subscribe to projection changes without reading a baseline.
   * @param request - Session identity to subscribe without reading a baseline.
   * @param signal - stream cancellation.
   * @returns readiness followed by one change frame per driven event, listing every key it published.
   */
  async *observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    using listener = new ProjectionListener(this.ctx, request.sessionId, signal)
    yield { type: 'ready' }
    yield* listener.changes()
  }

  /**
   * Read bounded committed assistant messages through a stopping cursor.
   * @param sessionId - Session whose committed assistant messages are requested.
   * @param afterSeq - exclusive lower bound.
   * @param throughSeq - inclusive stopping-state cursor.
   * @param maxMessages - positive assistant record limit.
   * @param signal - caller cancellation, independent of a completed wait deadline.
   * @returns newest-first assistant messages and whether further matching records were omitted.
   */
  async assistantOutput(
    sessionId: SessionId, afterSeq: number, throughSeq: number, maxMessages: number, signal: AbortSignal,
  ): Promise<SessionWaitOutput> {
    return this.usingObservation({ sessionId, projection: false }, signal, (observation) => {
      if (throughSeq > observation.cursor) {
        throw new RemoteError('gateway/internal', 'Session history no longer covers the wait cursor', {})
      }
      const records: SessionHistoryRecord[] = []
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = observation.events
      for (let index = throughSeq; index > afterSeq; index--) {
        const event = events[index] as SessionEvent
        if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
        if (records.length === maxMessages) return { records, truncated: true }
        records.push(entryFor(event))
      }
      return { records, truncated: false }
    })
  }

  /**
   * Acquire a read without activating a Session; projections are opt-in.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - omitted to transfer lease ownership to the caller.
   * @returns a lease the caller must dispose.
   */
  usingObservation(
    request: ObservationRequest, signal: AbortSignal, callback?: undefined,
  ): Promise<SessionObservation>
  /**
   * Keep the borrowed lease alive until the callback settles, then dispose it.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - synchronous or asynchronous computation; retain a separate lease if it must escape.
   * @returns the callback result; read and callback failures propagate.
   */
  usingObservation<T>(
    request: ObservationRequest, signal: AbortSignal,
    callback: (observation: SessionObservation) => T,
  ): Promise<Awaited<T>>
  async usingObservation<T>(
    { sessionId, projection, projectionKeys }: ObservationRequest, signal: AbortSignal,
    callback?: (observation: SessionObservation) => T,
  ): Promise<SessionObservation | Awaited<T>> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        signal,
        projectionMode: projection ? 'all' : 'none',
        ...projectionKeys === undefined ? {} : { projectionKeys },
      })
    } catch (error: unknown) {
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      if (code === 'SESSION_QUERY_ABORTED') {
        // Keep the query's own message: cancellation detail was visible before this mapping.
        throw new RemoteError('gateway/cancelled',
          error instanceof Error ? error.message : 'Session read was cancelled', {}, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    if (callback === undefined) return observation
    using ownedObservation = observation
    return await callback(ownedObservation)
  }
}

/**
 * Validate an Address against the exact read used by a Controller.
 * @param address - caller-supplied Session address.
 * @param observation - borrowed read; subagent addresses require projections.
 */
export function validateObservationAddress(address: SessionAddress, observation: SessionObservation): void {
  if (observation.header.cwd === undefined) rejectNotFound(address)
  validateAddress(address, observation.header, observation.inheritedEventCount, observation.projections)
}

/**
 * Convert a borrowed observation to one page without acquiring or retaining it.
 * @param observation - exact read cut owned by the caller.
 * @param request - validated page window and optional inclusive cut.
 * @param maxPageBytes - serialized-record byte budget; `0` keeps the message/Turn limits alone.
 * @returns a chronological page at the requested cut.
 */
export function history(
  observation: SessionObservation,
  request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number },
  maxPageBytes = 0,
): SessionEventsPage {
  const cursor = request.throughSeq === undefined ? observation.cursor
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  if (cursor > observation.cursor) {
    throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`, {})
  }
  const page = paginate(
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    observation.events,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
    maxPageBytes,
  )
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Map one projection read failure to its Remote answer.
 * @param error - the read failure.
 * @param signal - the read's cancellation.
 * @returns null when the Session is absent; every other failure throws a Remote error.
 */
function projectionReadFailure(error: unknown, signal: AbortSignal): null {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') return null
  if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
    throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
  }
  if (remoteErrorOf(error) !== undefined) throw error
  throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
}

/**
 * Convert the projection baseline without acquiring or retaining its observation.
 * @param observation - projected read cut owned by the caller.
 * @returns the exact baseline; missing projection support fails explicitly.
 */
export function projections(observation: SessionObservation): SessionProjectionBaseline {
  const snapshot = observation.projections
  if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
  return { asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
}

/**
 * Validate and resolve the history page window.
 * @param request - external history window.
 * @returns the validated request with an explicit message budget.
 */
export function resolveHistoryRequest(request: SessionPageRequest): SessionPageRequest & { readonly maxMessages: number } {
  if (request.throughSeq !== undefined
    && (!Number.isSafeInteger(request.throughSeq) || request.throughSeq < -1 || Object.is(request.throughSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0 || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  validateHistoryWindow(request)
  return { ...request, maxMessages: request.maxMessages ?? DEFAULT_MAX_MESSAGES }
}
