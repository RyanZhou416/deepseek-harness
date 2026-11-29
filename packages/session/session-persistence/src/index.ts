/**
 * Durable session-persistence Service Definition (`ctx.sessionPersistence`). Backends store
 * {@link SessionEvent}s as the event-sourced log and carry non-replayable
 * {@link SessionHeader} metadata separately; callers address one stored
 * session through a {@link SessionHandle} obtained from `create`/`open`.
 * @module @deepseek-ai/dsh-session-persistence
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionAccess, SessionHandleReadResult } from './handle.ts'
import type { SessionLocation } from './errors.ts'
import type { SessionPersistenceRevision } from './revision.ts'

// Re-export the metadata vocabulary so Consumers import it from the Service Definition.
export type { SessionHeader } from '@deepseek-ai/dsh-session'
export { SessionPersistenceRevision } from './revision.ts'
export type {
  SessionAccess,
  SessionHandle,
  SessionHandleAppendOptions,
  SessionHandleFlushOptions,
  SessionHandleReadOptions,
  SessionHandleReadResult,
} from './handle.ts'
export {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  sessionFormatVersionRefusal,
} from './errors.ts'
export type { SessionLocation } from './errors.ts'
export {
  adoptStoredEvent,
  assertContiguous,
  assertStoredEventTypes,
  assertStoredId,
  assertVersion,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from './storage-contract.ts'

/**
 * Lightweight stored-session observation returned by {@link SessionPersistence.stat}
 * and {@link SessionPersistence.list} without reading the full event log.
 */
export interface SessionPersistenceSnapshot {
  /** Detached metadata for one stored session. */
  readonly header: SessionHeader
  /** Header-only format classification; absent without versioned artifact metadata. */
  readonly formatStatus?: 'current' | 'migration-required'
  /** Opaque change token; see {@link SessionPersistence.stat}. */
  readonly revision: SessionPersistenceRevision
  /** Logical event count, when the backend can provide it cheaply from metadata; otherwise absent. */
  readonly eventCount?: number
  /** Physical artifact byte size, when the backend can provide it cheaply (JSONL); otherwise absent. */
  readonly sizeBytes?: number
  /**
   * Backend-resolved location of the selected materialized per-Session
   * artifact, for diagnostics and export. Absent when the backend has no
   * materialized per-Session file, including an unmaterialized pending Session.
   */
  readonly location?: SessionLocation
}

/**
 * Header-level stored-Session observation returned by
 * {@link SessionPersistence.listHeaders}: what a caller that indexes headers
 * needs, without the change token `list` computes for it.
 */
export interface SessionPersistenceHeader {
  /** Detached metadata for one stored session. */
  readonly header: SessionHeader
  /** Header-only format classification; absent without versioned artifact metadata. */
  readonly formatStatus?: 'current' | 'migration-required'
}

/** Options for {@link SessionPersistence.create}. */
export interface SessionPersistenceCreateOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
  /**
   * Exact fork-inherited prefix length. Required when `header.isSeeded` is
   * true and must be omitted (or `0`) otherwise; the backend refuses a
   * mismatch at create.
   */
  readonly inheritedEventCount?: SessionLogOffset
  /**
   * Fork history durably stored before creation resolves; omission creates an
   * empty stored session. A backend that shares the parent's stored prefix
   * requires the parent to exist with at least `endSeq` persisted events and
   * writes only the events from `endSeq`; a copying backend writes all of
   * them. When `header.isSeeded` is true, the events include an inherited
   * `session/end-seed` marker at `inheritedEventCount`.
   */
  readonly parentSource?: {
    /** Parent Session identity. */
    readonly sessionId: SessionId
    /** Exclusive end of the parent prefix within `events`. */
    readonly endSeq: SessionLogOffset
    /** Complete child history from seq 0: the parent's stored prefix through `endSeq`, then the child's events. */
    readonly events: readonly SessionEvent[]
  }
}

/**
 * Logical Session header paired with its exact inherited cut for body-bearing
 * storage operations. `isSeeded` marks fork lineage on the header; the
 * numeric cut travels beside it, never inside the replayable event log.
 */
export interface SessionStorageMetadata {
  /** Validated immutable Session header. */
  readonly meta: SessionHeader
  /** Number of leading events inherited from the Session's fork parent. */
  readonly inheritedEventCount: SessionLogOffset
}

/** Immutable logical session read: storage metadata plus the complete validated event log. */
export interface SessionInspection extends SessionStorageMetadata {
  /** Contiguous validated events from seq 0. */
  readonly events: readonly SessionEvent[]
}

/** Options for {@link SessionPersistence.open}. */
export interface SessionPersistenceOpenOptions {
  /** Optional cancellation observed before backend work starts. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.stat}. */
export interface SessionPersistenceStatOptions {
  /** Optional cancellation for backend metadata reads. */
  readonly signal?: AbortSignal
}

/** Options for {@link SessionPersistence.list}. */
export interface SessionPersistenceListOptions {
  /** Optional cancellation for backend listing work. */
  readonly signal?: AbortSignal
  /**
   * Session ids to exclude from this listing before any per-session read. The
   * Host passes the archived set so a catalogue pull never stats or decodes
   * archived logs; `stat` and `open` still address those Sessions by id.
   */
  readonly excludeSessionIds?: ReadonlySet<SessionId>
  /**
   * Drop subagent-origin Sessions from this listing. The Workspace bootstrap
   * indexes ordinary Sessions only: subagent rows are reached through their
   * parent's catalog, so their headers are not needed there.
   */
  readonly excludeSubagentSessions?: boolean
}

/**
 * One contiguous history window read from a stored generation without
 * materializing the complete Session.
 *
 * The window is intended for read-only history opening and backwards paging.
 * It validates the selected frames and each returned row, not the complete
 * log's cross-event relationships; callers that need exact replay validation
 * (resume, write, export) keep using `open` and the full read path.
 */
export interface SessionWindow {
  /** Detached header of the generation the window came from. */
  readonly header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  readonly inheritedEventCount: SessionLogOffset
  /** Contiguous durable events, oldest first. */
  readonly events: readonly SessionEvent[]
  /** Last durable seq represented by {@link events}; `-1` for an empty window. */
  readonly cursor: number
  /** Whether events with a seq below the first returned event still exist. */
  readonly hasMore: boolean
}

/** Options for {@link SessionPersistence.readWindow}. */
export interface SessionWindowRequest {
  /** Optional cancellation for index and frame reads. */
  readonly signal?: AbortSignal
  /**
   * Return events ending below this seq; omitted reads the newest window.
   * A window never includes the `beforeSeq` event itself.
   */
  readonly beforeSeq?: number
  /** Upper bound on returned events; the backend applies its own default. */
  readonly maxEvents?: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionPersistence: SessionPersistence
  }
}

/**
 * Durable append-only session storage addressed through per-session handles.
 *
 * Storage semantics shared by every backend: events are contiguous from seq 0
 * and never rewritten; a torn physical tail is never returned to a reader and
 * is truncated by the write path before its first append; reads validate
 * current-format records only and refuse unknown vocabulary fail-closed.
 * `append` persists best-effort; `flush` — per handle or service-wide — is
 * the durability barrier.
 *
 * Visibility: a created session is observable through `stat`/`list`/`open`
 * in this process from the moment `create` resolves, even while a backend
 * defers physical materialization (a pure optimization); other processes see
 * the session only once it materializes, and a session that never
 * materialized before a crash never existed. `SessionHandle.flush` forces
 * materialization.
 *
 * Freshness: once an `append` or `flush` resolves, reads started afterwards
 * on this backend instance observe at least that prefix.
 */
export abstract class SessionPersistence extends Service {
  /** Process-local instance identity, stable through Context proxies and distinct after service replacement. */
  readonly identity: symbol = Symbol('sessionPersistence')

  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  /**
   * Create a new stored session and take its write ownership.
   * With `parentSource`, store the complete fork history before resolving; a
   * backend may share the parent's stored prefix or copy it. A failed creation
   * releases acquired write ownership; already committed history remains stored.
   * @param header - the immutable header (id, version, cwd, lineage) to store.
   * @param options - cancellation, inherited-prefix count, and optional fork source.
   * @returns a `write` handle owned by the caller; close it to release ownership.
   * @throws {SessionAlreadyExistsError} when the id already exists.
   * @throws {SessionPersistenceNotFoundError} when a sharing backend cannot find the fork parent.
   * @throws {HarnessError} with `SESSION_FORK_PREFIX_NOT_PERSISTED` when a sharing backend finds the parent prefix not durable.
   */
  abstract create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>

  /**
   * Open an existing stored session.
   *
   * Returned `read` handles retain no write ownership and work while another
   * handle (or process) holds write ownership. A first legacy read open may
   * acquire ownership temporarily to import history into the selected backend.
   * `write` atomically claims single-writer ownership;
   * an existing active owner rejects.
   * @param id - the stored session to open.
   * @param access - `read` or `write`.
   * @param options - optional cancellation.
   * @returns the open handle.
   * @throws {SessionPersistenceNotFoundError} when the session does not exist.
   * @throws {SessionAlreadyOwnedError} for `write` when ownership is taken.
   */
  abstract open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle>

  /**
   * Flush every active write handle owned by this service instance in one
   * durability barrier: each handle's routed live events drain durably and
   * its session materializes, exactly as that handle's own
   * `SessionHandle.flush` would. Read handles buffer nothing and are
   * untouched. A handle closed concurrently counts as flushed — close itself
   * drains durably.
   * @returns resolution once every write handle active at the call has flushed.
   * @throws {AggregateError} naming each session whose flush failed; the
   *   remaining handles still flush.
   */
  abstract flush(): Promise<void>

  /**
   * Observe one stored session without reading its event log or taking
   * ownership.
   *
   * The snapshot's `revision` is an opaque change token comparable only
   * against revisions from the same service instance and session id: equal
   * revisions may be treated as an unchanged log; unequal revisions promise
   * nothing. Write-ownership churn does not change a revision. It exists for
   * derived read-model caches keyed off `stat`/`list`; it plays no part in
   * open, read, or resume.
   * @param id - the stored session to observe.
   * @param options - optional cancellation.
   * @returns the snapshot, or `undefined` when the session does not exist.
   */
  abstract stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined>

  /**
   * List every stored session visible to this process, in no promised order.
   *
   * A snapshot revision may require work proportional to the stored corpus:
   * the shipped JSONL backend folds the identities of a historical session's
   * related artifacts into its revision, so its logical events invalidate
   * when any of them changes. A caller that only reads headers therefore
   * uses {@link listHeaders} instead.
   * @param options - optional cancellation.
   * @returns one snapshot per stored session.
   */
  abstract list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>

  /**
   * List every stored session visible to this process as header observations.
   *
   * Selection matches {@link list}: the same exclusions, the same
   * created-but-unmaterialized visibility, and no promised order. No revision
   * is returned, so a backend may skip revision work — including a
   * corpus-wide scan — that only a compared change token justifies.
   *
   * The default delegates to {@link list} and drops revisions; a backend
   * whose revisions are cheap keeps this implementation.
   * @param options - optional cancellation and listing exclusions.
   * @returns one header observation per stored session.
   */
  async listHeaders(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceHeader[]> {
    return (await this.list(options)).map(({ header, formatStatus }) => formatStatus === undefined
      ? { header }
      : { header, formatStatus })
  }

  /**
   * Read one bounded history window from a stored generation.
   *
   * Optional capability: backends without a random-access generation index
   * omit it, and consumers must fall back to `open` plus a full read. An
   * implementation returns `undefined` when it cannot establish a validated
   * window (missing or stale index, unsupported format, concurrent change),
   * never a partially validated guess.
   * @param id - the stored session to read.
   * @param request - optional cancellation, upper bound, and backwards cursor.
   * @returns the contiguous window, or `undefined` when the backend cannot serve one.
   */
  readWindow?(id: SessionId, request?: SessionWindowRequest): Promise<SessionWindow | undefined>

  /**
   * Open the write handle of an unseeded current-format Session and read only its events from `fromSeq` to the log
   * end, as a resume that already holds the state of the earlier events requires.
   *
   * Optional capability. An implementation returns `undefined`, holding no write claim, whenever only the complete
   * `open` can serve the Session: a seeded header, an older format, a torn tail, a log that ends before `fromSeq`, or
   * any read it cannot validate. The handle serves reads at or after `fromSeq` from the window and every append like a
   * handle from `open`.
   * @param id - the stored session to open.
   * @param request - first sequence to read and an estimate of the log end.
   * @param options - optional cancellation.
   * @returns the handle, the window, and a synchronous reader of the earlier events, or `undefined`.
   */
  openWindow?(
    id: SessionId,
    request: SessionWindowOpenRequest,
    options?: SessionPersistenceOpenOptions,
  ): Promise<SessionWindowOpen | undefined>
}

/** First sequence and expected end of a {@link SessionPersistence.openWindow} read. */
export interface SessionWindowOpenRequest {
  /** First sequence the window must contain. */
  readonly fromSeq: number
  /** Expected sequence after the last stored event; a longer log costs one more read. */
  readonly endHint: number
}

/** A write handle opened with only the trailing events read. */
export interface SessionWindowOpen {
  /** Write handle whose stored log starts before the window. */
  readonly handle: SessionHandle
  /** Stored events from the requested first sequence to the log end. */
  readonly window: SessionHandleReadResult
  /**
   * Synchronously read the stored events below the window.
   * @returns exactly the events from sequence 0 up to the window's first sequence.
   * @throws when the stored bytes no longer hold them.
   */
  readonly readPrefix: () => SessionHandleReadResult
}


export default SessionPersistence
