/**
 * Persisted projection cache (`ctx.sessionProjectionCache`): durable
 * checkpoints of every persisted Session state, one record per session on
 * the `session_projcache` domain (`per-record` layout — the shipped json
 * backend stores one document per session under its root). Reads and writes
 * share ONE coherent state: the domain's in-memory tables serve every read
 * synchronously, and each write lands on the domain's write chain (durability
 * first, then memory), so a read can never observe a disk write the memory
 * has not applied, or a memory value the disk does not hold. The cache is a
 * fold shortcut, never an authority: a row
 * is possibly stale (its `seq` says how stale) but never wrong, so every
 * write path is fail-soft (a lost write costs a longer tail replay on the
 * next cold read) and a `ver` mismatch discards the row instead of migrating
 * it. The `sessionData` provider reads the rows back through the service's two
 * identity-checked reads: {@link SessionProjectionCache.checkpointRowsFor} for
 * the data view it opens and {@link SessionProjectionCache.checkpointRowsForHeader}
 * for zero-I/O snapshots. Design authority: the session-projection RFC
 * (.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
 * @module @deepseek-ai/dsh-session-projection-cache
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isJsonValue, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  parseSessionResumeState, resumeWindowFloor, SessionLogOffset, SessionSeq, windowResumeMismatch, windowResumeMismatchAsync,
} from '@deepseek-ai/dsh-session'
import type {
  Session,
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionResumeState,
} from '@deepseek-ai/dsh-session'
import type {
  CheckpointReuseEntry,
  ProjectionCheckpoint,
  ProjectionKeySelection,
  ProjectionSnapshot,
} from '@deepseek-ai/dsh-session-projection'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { projectionCacheDomainSpec, projectionCacheHintsDomainSpec } from './spec.ts'
import type { CheckpointIdentity, CheckpointRecord, ViewedHintRecord } from './spec.ts'
import type { ReadonlySessionData, SessionStoredStateRows } from '@deepseek-ai/dsh-session-data'

/**
 * The identity a Session header alone witnesses: the format generation the
 * fold must have run under and the fields that distinguish one lifecycle
 * stored under a session id. The read-only listing face matches exactly this.
 */
type LifecycleIdentity = Omit<CurrentCheckpointIdentity, 'inheritedEventCount'>

/**
 * Complete identity written by the current cache generation: the lifecycle
 * identity plus the exact inherited cut, which only a caller holding the
 * Session or its body knows. The fold face (hydration, checkpoint writes)
 * matches this.
 */
type CurrentCheckpointIdentity = CheckpointIdentity & {
  formatVersion: number
  isSeeded: boolean
  inheritedEventCount: SessionLogOffset
}

/**
 * The rows of one checkpoint, `key → {ver, seq, val}`: a write's rows before
 * JSON validation, and a stored record's rows as the reads serve them to the
 * `sessionData` State Map.
 */
export type CheckpointRows = SessionStoredStateRows

/**
 * Default ceiling on the serialized checkpoint bytes the cache keeps resident.
 * Loaded records stay in memory only until this budget needs the space; the
 * medium keeps every record, so a released one is simply read again when a
 * later listing or fold needs it.
 */
export const DEFAULT_MAX_RETAINED_BYTES = 256 * 1024 * 1024

/** Default records one background retention pass reads between event-loop yields. */
export const DEFAULT_COMPACTION_BATCH_SIZE = 16

/** Default delay before the background retention pass starts, so startup traffic lands first. */
export const DEFAULT_COMPACTION_START_DELAY_MS = 10_000

/**
 * Default interval (30 minutes) between repeated retention passes on long-lived
 * Hosts when new writes landed since the previous pass. `0` disables repeats.
 */
export const DEFAULT_COMPACTION_INTERVAL_MS = 30 * 60 * 1000

/** Consecutive per-record replace failures allowed before aborting one retention pass. */
const MAX_CONSECUTIVE_REPLACE_ERRORS = 5

/** Default minimum resident events before a post-checkpoint live trim reclaims pre-compaction history. */
export const DEFAULT_LIVE_TRIM_MIN_RESIDENT_EVENTS = 4096

/** Default minimum reclaimable prefix events required to justify splicing a live Session log. */
export const DEFAULT_LIVE_TRIM_MIN_RECLAIM_EVENTS = 1024

/**
 * Rows a record outside the retention budget keeps on the medium. They are the
 * compact listing hints the Session list and opening composer read without
 * folding the full log; every other row is fold state that only an opened
 * Session reads. Keys contributed by other packages are matched by their stored
 * names rather than through this package's projection-map declaration.
 */
const LIST_HINT_KEYS = ['title', 'sessionListMetadata', 'modelSelection'] as const
/**
 * Subagent catalog rows small enough (typically empty leaf children, ~55 bytes)
 * to keep alongside listing hints after retention compaction so subagent tree
 * discovery and UI catalog paging do not decompress thousands of cold leaf logs
 * just to verify they have no grandchildren.
 */
const SMALL_SUBAGENT_CATALOG_KEY = 'subagentCatalog'
const SMALL_SUBAGENT_CATALOG_MAX_BYTES = 512

/** Checkpoint row holding the live Session's {@link SessionResumeState}; no projection unit uses this key. */
const RESUME_ROW = '$resume'
/** Prefix for checkpoint extension rows persisted alongside projection units. */
const EXTENSION_ROW_PREFIX = '$ext:'
/** Version of the {@link RESUME_ROW} record. */
const RESUME_ROW_VERSION = 1

/** Default maximum events audited synchronously in one turn before chunked yielding prevents main-thread stalls. */
const DEFAULT_AUDIT_CHUNK_SIZE = 8_192
/** Per-session serialized byte ceiling for retaining compact listing-hint rows in memory. */
const LISTING_HINT_MAX_RECORD_BYTES = 32 * 1024
/** Hard ceiling on total compact listing-hint bytes kept in memory across cold sessions. */
const LISTING_HINT_MAX_TOTAL_BYTES = 16 * 1024 * 1024
/** Coalescing delay before persisting updated viewed listing hints in one atomic document write. */
const VIEWED_HINT_FLUSH_DELAY_MS = 1_000

/** Compact subset of a cold session's checkpoint retained for repeated key-filtered listings. */
interface ListingHintEntry {
  readonly record: CheckpointRecord
  readonly coveredKeys: ReadonlySet<string>
  readonly bytes: number
}

/** Compact viewed and hint-narrowed summary entry retained in memory and mirrored to the hints index. */
interface ViewedHintEntry {
  readonly record: ViewedHintRecord
  readonly bytes: number
}

/** Optional behavior flags for {@link SessionProjectionCache.cachedSnapshotAsync}. */
export interface CachedSnapshotAsyncOptions {
  /**
   * When true, narrow values through each unit's declared `wire.hintView` and serve from the
   * compact viewed listing-hints index (persisted across restarts) without re-reading large fold
   * checkpoints. Callers requiring complete un-narrowed paged arrays must leave this unset.
   */
  readonly hint?: boolean
}

/** A window restore that one stored record supports. */
export interface WindowResumePlan {
  /** State the live Session exported at its last checkpoint. */
  readonly resume: SessionResumeState
  /** Lowest sequence the restored window must contain. */
  readonly floor: SessionLogOffset
  /**
   * Whether the opened log is the lifecycle this record was written for.
   * @param header - header of the opened log.
   * @param inheritedEventCount - inherited prefix length of the opened log.
   * @returns true when the record's identity matches.
   */
  matches(header: SessionHeader, inheritedEventCount: SessionLogOffset): boolean
}

export { checkpointIdentity, checkpointRecord, projectionCacheDomainSpec } from './spec.ts'
export type { CheckpointIdentity, CheckpointRecord } from './spec.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionProjectionCache: SessionProjectionCache
  }
}

/**
 * Plugin config. Both throttle triggers are deployment choices with no
 * universally correct value, so the composition states them explicitly
 * (cordis.yml); the three mandatory write points (session creation,
 * `turn/end`, and session disposal) are policy, not tunables, and always
 * fire.
 */
export interface Config {
  /** Committed events per session that force a durable checkpoint write between mandatory points. */
  writeEveryEvents: number
  /** Longest time (milliseconds) a dirty checkpoint may stay unwritten between mandatory points. */
  writeIntervalMs: number
  /**
   * Largest total serialized checkpoint payload the cache keeps resident
   * across all Sessions. Records are loaded on demand — a Session's row is
   * read when a listing, fold, or resume needs it — and stay resident in
   * least-recently-used order until this budget needs the space, so a long
   * history never costs heap for records nothing uses. Releasing a record only
   * costs the next read of it; the medium keeps every value. Defaults to
   * {@link DEFAULT_MAX_RETAINED_BYTES}.
   *
   * The background retention pass also bounds the medium with this budget: the
   * newest records by checkpoint watermark stay complete, and every older one
   * is replaced by a record holding only its listing hint rows (or deleted
   * when it has none). Defaults beyond the fallback resolve from the schema.
   */
  maxRetainedBytes?: number
  /**
   * Records one background retention pass reads between event-loop yields. Each
   * record is one medium read plus one schema validation, so the batch bounds
   * the pass's longest synchronous slice; a deployment on slower media lowers
   * it. Defaults to {@link DEFAULT_COMPACTION_BATCH_SIZE}.
   */
  compactionBatchSize?: number
  /**
   * Delay (milliseconds) after init before the background retention pass starts,
   * so the Host can serve its first listings and session opens before the pass
   * competes for the event loop. Defaults to
   * {@link DEFAULT_COMPACTION_START_DELAY_MS}.
   */
  compactionStartDelayMs?: number
  /**
   * Interval (milliseconds) between subsequent background retention passes on a
   * long-lived Host. A repeat pass is skipped when no writes landed since the
   * previous pass; `0` runs only the startup pass. Defaults to
   * {@link DEFAULT_COMPACTION_INTERVAL_MS}.
   */
  compactionIntervalMs?: number
  /**
   * Maximum log events audited synchronously during one checkpoint write before
   * switching to chunked asynchronous auditing with event-loop yields. Defaults
   * to {@link DEFAULT_AUDIT_CHUNK_SIZE}.
   */
  auditChunkSize?: number
  /**
   * Minimum resident events (`seq - firstResidentSeq`) before a durable
   * checkpoint trims pre-compaction prefix events out of memory in place;
   * `0` disables live trimming. Defaults to {@link DEFAULT_LIVE_TRIM_MIN_RESIDENT_EVENTS}.
   */
  liveTrimMinResidentEvents?: number
  /**
   * Minimum prefix events (`floor - firstResidentSeq`) that must be reclaimable
   * before a live trim runs. Defaults to {@link DEFAULT_LIVE_TRIM_MIN_RECLAIM_EVENTS}.
   */
  liveTrimMinReclaimEvents?: number
}

export const Config: z<Config> = z.object({
  writeEveryEvents: z.natural().min(1).required(),
  writeIntervalMs: z.natural().min(1).required(),
  maxRetainedBytes: z.natural().min(1).default(DEFAULT_MAX_RETAINED_BYTES),
  compactionBatchSize: z.natural().min(1).default(DEFAULT_COMPACTION_BATCH_SIZE),
  compactionStartDelayMs: z.natural().default(DEFAULT_COMPACTION_START_DELAY_MS),
  compactionIntervalMs: z.natural().default(DEFAULT_COMPACTION_INTERVAL_MS),
  auditChunkSize: z.natural().min(1).default(DEFAULT_AUDIT_CHUNK_SIZE),
  liveTrimMinResidentEvents: z.natural().default(DEFAULT_LIVE_TRIM_MIN_RESIDENT_EVENTS),
  liveTrimMinReclaimEvents: z.natural().min(1).default(DEFAULT_LIVE_TRIM_MIN_RECLAIM_EVENTS),
})

/** Options of {@link SessionProjectionCache.checkpointRowsForHeader}. */
export interface CachedSnapshotOptions {
  /**
   * `true` accepts a record written under the header's Session format version
   * or a lower one; `false` or omitted requires the header's format version. A
   * record written under a higher format version is never served. A caller
   * that passes `true` names the keys whose meaning it trusts across the
   * format edge, since an omitted selection serves every row of the record
   * for the State Map to decode.
   * @default false
   */
  readonly acceptLowerFormatVersion?: boolean
}

/** Per-session write-behind bookkeeping (live sessions only; dropped at retire). */
interface DirtyState {
  /** Committed events since the last durable write. */
  pending: number
  /** Interval trigger armed at the first dirty event after a clean write. */
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * The persisted projection cache service. Opens the `session_projcache`
 * domain at init for on-demand record reads (the open costs a key index, not
 * the corpus), checkpoints live sessions on a throttled write-behind
 * (count/interval triggers from {@link Config}) plus three mandatory points —
 * session creation, `turn/end`, and session disposal (the live-to-cold
 * moment) — and serves the stored rows of a session id to the `sessionData`
 * provider. Every durable write is fail-soft:
 * failures log a warning and the cache self-heals on the next write.
 */
export class SessionProjectionCache extends Service {
  static inject = ['storageDomain', 'sessionProjections', 'sessions']

  static Config: z<Config> = Config

  private table?: KvTable<SessionId, CheckpointRecord>
  private hintsDomain: Domain<typeof projectionCacheHintsDomainSpec> | undefined
  private readonly dirty = new Map<Session, DirtyState>()
  /** Keys the cache wrote while a retention pass runs; the pass must not replace them. */
  private readonly writtenDuringCompaction = new Set<SessionId>()
  private compacting = false
  private disposed = false
  private retentionTimer: ReturnType<typeof setTimeout> | undefined
  private lastCompactedGeneration = -1
  /**
   * Next sequence each live Session has audited into its resume row. A failed audit does not
   * advance, so every later checkpoint re-examines the unverified tail instead of trusting it.
   */
  private readonly auditedResume = new WeakMap<Session, number>()
  /** Sessions whose failed audit was already reported; the cache stays stale until one passes. */
  private readonly reportedAudit = new WeakSet<Session>()
  /** Per-session immutable cloned checkpoint rows reused across writes when unit state references are unchanged. */
  private readonly checkpointReuse = new WeakMap<Session, Map<string, CheckpointReuseEntry>>()
  /** Active fail-soft flush per session, used to coalesce overlapping background writes instead of stacking them. */
  private readonly softFlushes = new WeakMap<Session, { pendingTrigger?: string }>()
  /** Compact LRU of cold-session listing-hint rows so repeated listings avoid re-reading large fold checkpoints. */
  private readonly listingHints = new Map<SessionId, ListingHintEntry>()
  private listingHintBytes = 0
  /** Compact LRU of viewed and hint-narrowed summary entries, mirrored fail-soft to `session_projcache_hints`. */
  private readonly viewedHints = new Map<SessionId, ViewedHintEntry>()
  private viewedHintBytes = 0
  private listingHintBudgetBytes = 0
  private hintsDirty = false
  private hintsFlushTimer: ReturnType<typeof setTimeout> | undefined
  private hintsFlushing = false
  /** Monotonic write/compaction counter preventing stale in-flight peeks from populating listingHints. */
  private writeGeneration = 0

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'sessionProjectionCache')
  }

  /**
   * Open the domain for bounded on-demand reads, install the write-behind
   * listeners, then schedule the background retention pass. Nothing reads a
   * stored record here: a listing, fold, or resume loads the one row it needs,
   * the domain releases rows beyond {@link Config.maxRetainedBytes}, and the
   * pass bounds the medium afterwards without blocking startup.
   */
  protected async [Service.init](): Promise<void> {
    /* v8 ignore next -- Config resolves maxRetainedBytes to its default before construction */
    const maxResidentBytes = this.config.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES
    this.listingHintBudgetBytes = Math.min(Math.floor(maxResidentBytes / 16), LISTING_HINT_MAX_TOTAL_BYTES)
    const domain = await this.ctx.storageDomain.open(projectionCacheDomainSpec, {
      lazyReads: true,
      maxResidentBytes,
    })
    let hintsDomain: Domain<typeof projectionCacheHintsDomainSpec> | undefined
    try {
      hintsDomain = await this.ctx.storageDomain.open(projectionCacheHintsDomainSpec)
      this.hintsDomain = hintsDomain
      this.seedViewedHints(hintsDomain.global.get())
    } catch (error: unknown) {
      /* v8 ignore next 2 -- fail-soft derived hints index open fault */
      this.ctx.logger.warn(`session projection cache: listing-hints index unavailable (using in-memory hints only): ${String(error)}`)
    }
    this.ctx.effect(() => async () => {
      if (this.hintsFlushTimer !== undefined) {
        clearTimeout(this.hintsFlushTimer)
        this.hintsFlushTimer = undefined
      }
      await this.flushViewedHints()
      const hints = this.hintsDomain
      this.hintsDomain = undefined
      this.clearListingHints()
      if (hints !== undefined) await hints.close()
      await domain.close()
    }, 'sessionProjectionCache.domainClose')
    this.table = domain.table('sessions')
    this.installWritePath()
    this.scheduleRetentionPass()
  }

  /**
   * Start the background retention pass after {@link Config.compactionStartDelayMs},
   * so startup requests are served first. The timer is unref'd (it must not keep
   * a short-lived process alive) and the plugin's disposer clears it.
   */
  private scheduleRetentionPass(): void {
    /* v8 ignore next -- Config resolves compactionStartDelayMs to its default before construction */
    const delay = this.config.compactionStartDelayMs ?? DEFAULT_COMPACTION_START_DELAY_MS
    this.ctx.effect(() => () => {
      this.disposed = true
      if (this.retentionTimer !== undefined) {
        clearTimeout(this.retentionTimer)
        this.retentionTimer = undefined
      }
    }, 'sessionProjectionCache.retentionTimer')
    this.armRetentionTimer(delay, true)
  }

  private armRetentionTimer(delayMs: number, initial: boolean): void {
    const timer = setTimeout(() => {
      this.retentionTimer = undefined
      void this.runScheduledRetentionPass(initial)
    }, delayMs)
    timer.unref()
    this.retentionTimer = timer
  }

  private async runScheduledRetentionPass(initial: boolean): Promise<void> {
    if (initial || this.writeGeneration !== this.lastCompactedGeneration) {
      await this.compactRetainedBytes()
    }
    /* v8 ignore next -- Config resolves compactionIntervalMs to its default before construction */
    const interval = this.config.compactionIntervalMs ?? DEFAULT_COMPACTION_INTERVAL_MS
    if (!this.disposed && interval > 0) this.armRetentionTimer(interval, false)
  }

  /**
   * The stored record for one session, accepted only when its bound log
   * identity matches `expected`. A session id names a slot, not a lifecycle:
   * a recreated id or a persistence store swapped under a surviving cache
   * must not let an old record seed state folded from an unrelated log.
   * Synchronous from the domain's in-memory state — the same state every
   * write mutated, so a read can never go around the write chain to the
   * medium.
   * @param id - the session whose record is read.
   * @param expected - the log identity the caller holds (live or stored header).
   * @returns the identity-matching record, or `undefined` (absent or unrelated).
   */
  private recordFor(id: SessionId, expected: CurrentCheckpointIdentity): CheckpointRecord | undefined {
    const record = this.requireTable().get(id)
    if (record === undefined) return undefined
    return identityMatches(record.identity, expected) ? record : undefined
  }

  /**
   * The zero-I/O listing read: whole values viewed straight from the stored
   * rows (version-matching keys only) of the record bound to the caller's
   * lifecycle. The header is the only identity witness a listing holds, so
   * this face matches the lifecycle identity (`formatVersion`, `createdAt`,
   * `cwd`, `isSeeded`) and not the inherited cut: within one format
   * generation the cut is fixed at fork time, so it distinguishes no
   * lifecycle the other fields do not, and a viewed value never seeds a fold.
   * The view is as stale as the last durable checkpoint but never wrong and
   * never from an unrelated log. A record outside the retained-byte budget
   * serves only its listing hint rows, so a caller that needs the complete
   * block still sees such a block as partial. Its `asOfSeq` is the lowest
   * watermark among the served rows: the stored record's own position, which
   * the header cannot relate to the log the caller later opens. The Session
   * list therefore labels the block as cached, and the client lets every value
   * the connected Session produces supersede it whatever this number says.
   * @param meta - the listed session's header (identity witness; no log read).
   * @param keys - optional projection keys required by the caller's audience.
   * @param excludeKeys - keys omitted before state validation or viewing; stored rows remain available to other readers.
   * @returns the viewed block, or `undefined` when no usable row exists for
   *   this lifecycle at the current Session format.
   */
  cachedSnapshot(
    meta: SessionHeader,
    keys?: ProjectionKeySelection,
    excludeKeys?: ReadonlySet<string>,
  ): ProjectionSnapshot | undefined {
    const expected = lifecycleIdentityOf(meta)
    const record = this.requireTable().get(meta.id)
    if (record === undefined || !currentLifecycleMatches(record.identity, expected)) return undefined
    return this.viewRecord(record, keys, excludeKeys)
  }

  /**
   * The {@link cachedSnapshot} view for a corpus-wide pass: a record the
   * resident set does not hold is read from the medium asynchronously and is
   * not retained, so the pass neither blocks the event loop on file I/O nor
   * evicts records request handling loaded. Validation and viewing are the
   * same as {@link cachedSnapshot}.
   * @param meta - the session's header (identity witness; no log read).
   * @param keys - optional projection keys required by the caller.
   * @param excludeKeys - keys omitted before state validation or viewing.
   * @param options - optional read behavior flags (such as hint narrowing via the compact listing-hints index).
   * @returns the viewed block, or `undefined` when no usable row exists for
   *   this lifecycle at the current Session format.
   */
  async cachedSnapshotAsync(
    meta: SessionHeader,
    keys?: ProjectionKeySelection,
    excludeKeys?: ReadonlySet<string>,
    options?: CachedSnapshotAsyncOptions,
  ): Promise<ProjectionSnapshot | undefined> {
    const expected = lifecycleIdentityOf(meta)
    const requested = keys !== undefined && this.listingHintBudgetBytes > 0
      ? selectRequestedKeys(keys, excludeKeys)
      : undefined
    if (options?.hint === true && requested !== undefined && requested.length > 0) {
      return this.cachedHintedSnapshotAsync(meta.id, expected, keys, excludeKeys, requested)
    }
    if (requested !== undefined && requested.length > 0) {
      const hit = this.listingHints.get(meta.id)
      if (hit !== undefined && coversAllKeys(hit.coveredKeys, requested)) {
        this.listingHints.delete(meta.id)
        this.listingHints.set(meta.id, hit)
        if (!currentLifecycleMatches(hit.record.identity, expected)) return undefined
        return this.viewRecord(hit.record, keys, excludeKeys)
      }
    }
    const generation = this.writeGeneration
    const table = this.requireTable()
    const record = table.peek === undefined ? table.get(meta.id) : await table.peek(meta.id)
    if (record === undefined) {
      if (this.writeGeneration === generation) {
        this.deleteListingHint(meta.id)
        this.deleteViewedHint(meta.id)
      }
      return undefined
    }
    if (requested !== undefined && requested.length > 0 && this.writeGeneration === generation) {
      this.rememberListingHint(meta.id, record, requested)
    }
    if (!currentLifecycleMatches(record.identity, expected)) return undefined
    const snapshot = this.viewRecord(record, keys, excludeKeys)
    if (options?.hint === true && snapshot !== undefined) {
      return { asOfSeq: snapshot.asOfSeq, values: this.ctx.sessionProjections.hintValues(snapshot.values), meta: snapshot.meta }
    }
    return snapshot
  }

  /** Serve a hint-narrowed listing snapshot from the compact viewed-hints index, falling back to one disk peek on miss. */
  private async cachedHintedSnapshotAsync(
    id: SessionId,
    expected: LifecycleIdentity,
    keys: ProjectionKeySelection | undefined,
    excludeKeys: ReadonlySet<string> | undefined,
    requested: readonly string[],
  ): Promise<ProjectionSnapshot | undefined> {
    const hit = this.viewedHints.get(id)
    if (hit !== undefined && viewedHintCovers(hit.record, requested, this.ctx.sessionProjections)) {
      this.viewedHints.delete(id)
      this.viewedHints.set(id, hit)
      if (!currentLifecycleMatches(hit.record.identity, expected)) return undefined
      return snapshotFromViewedHint(hit.record, requested)
    }
    const generation = this.writeGeneration
    const table = this.requireTable()
    const record = table.peek === undefined ? table.get(id) : await table.peek(id)
    if (record === undefined) {
      if (this.writeGeneration === generation) {
        this.deleteListingHint(id)
        this.deleteViewedHint(id)
      }
      return undefined
    }
    if (!currentLifecycleMatches(record.identity, expected)) return undefined
    const viewed = this.viewRecord(record, keys, excludeKeys)
    const hinted = viewed === undefined
      ? undefined
      : { asOfSeq: viewed.asOfSeq, values: this.ctx.sessionProjections.hintValues(viewed.values), meta: viewed.meta }
    if (this.writeGeneration === generation) {
      this.rememberViewedHint(id, record.identity, record.rows, requested, hinted)
    }
    return hinted
  }

  /** Seed the bounded in-memory viewed-hints LRU from the persisted hints document at init. */
  private seedViewedHints(persisted: Readonly<Record<string, ViewedHintRecord>>): void {
    if (this.listingHintBudgetBytes <= 0) return
    for (const [id, record] of Object.entries(persisted)) {
      const bytes = jsonBytes(record)
      if (bytes > LISTING_HINT_MAX_RECORD_BYTES || bytes > this.listingHintBudgetBytes) continue
      this.viewedHints.set(id as SessionId, { record, bytes })
      this.viewedHintBytes += bytes
    }
    this.evictViewedHints()
  }

  /** Retain one viewed and hint-narrowed cold-session summary under the listing-hint budget and schedule a flush. */
  private rememberViewedHint(
    id: SessionId,
    identity: CheckpointIdentity,
    rawRows: CheckpointRecord['rows'],
    requested: readonly string[],
    hinted: ProjectionSnapshot | undefined,
  ): void {
    const versions: Record<string, number> = {}
    const rows: ViewedHintRecord['rows'] = {}
    for (const key of requested) {
      versions[key] = this.ctx.sessionProjections.stateVersion(key) ?? -1
      if (hinted !== undefined && Object.hasOwn(hinted.values, key)) {
        const raw = rawRows[key]
        /* v8 ignore next -- viewRecord only emits keys present in rawRows */
        if (raw === undefined) continue
        rows[key] = {
          ver: raw.ver,
          seq: raw.seq,
          val: (hinted.values as Record<string, JsonValue>)[key] as JsonValue,
        }
      }
    }
    const record: ViewedHintRecord = { identity, versions, rows }
    const bytes = jsonBytes(record)
    if (bytes > LISTING_HINT_MAX_RECORD_BYTES || bytes > this.listingHintBudgetBytes) return
    this.removeViewedHintLocal(id)
    this.viewedHints.set(id, { record, bytes })
    this.viewedHintBytes += bytes
    this.evictViewedHints()
    this.markHintsDirty()
  }

  private evictViewedHints(): void {
    while (this.viewedHintBytes > this.listingHintBudgetBytes) {
      const oldest = this.viewedHints.entries().next()
      /* v8 ignore next -- bytes > budget implies at least one entry exists */
      if (oldest.done) break
      this.viewedHints.delete(oldest.value[0])
      this.viewedHintBytes -= oldest.value[1].bytes
    }
  }

  private removeViewedHintLocal(id: SessionId): boolean {
    const existing = this.viewedHints.get(id)
    if (existing === undefined) return false
    this.viewedHints.delete(id)
    this.viewedHintBytes -= existing.bytes
    return true
  }

  private deleteViewedHint(id: SessionId): void {
    if (this.removeViewedHintLocal(id)) this.markHintsDirty()
  }

  private markHintsDirty(): void {
    if (this.hintsDomain === undefined) return
    this.hintsDirty = true
    if (this.hintsFlushTimer !== undefined || this.hintsFlushing) return
    this.hintsFlushTimer = setTimeout(() => {
      this.hintsFlushTimer = undefined
      void this.flushViewedHints()
    }, VIEWED_HINT_FLUSH_DELAY_MS)
    this.hintsFlushTimer.unref()
  }

  private async flushViewedHints(): Promise<void> {
    const hintsDomain = this.hintsDomain
    if (this.hintsFlushing || !this.hintsDirty || hintsDomain === undefined) return
    this.hintsFlushing = true
    try {
      while (this.hintsDirty) {
        this.hintsDirty = false
        const payload: Record<string, ViewedHintRecord> = {}
        for (const [id, entry] of this.viewedHints) payload[id] = entry.record
        await hintsDomain.global.set(payload)
      }
    } catch (error: unknown) {
      /* v8 ignore next 2 -- fail-soft durable hint flush fault */
      this.ctx.logger.warn(`session projection cache: listing-hints flush failed (will rebuild on next cold listing): ${String(error)}`)
    } finally {
      this.hintsFlushing = false
    }
  }

  /** Retain only the small requested hint rows for one cold session under the listing-hint byte budget. */
  private rememberListingHint(id: SessionId, record: CheckpointRecord, requested: readonly string[]): void {
    const rows: CheckpointRecord['rows'] = {}
    for (const key of requested) {
      const row = record.rows[key]
      if (row !== undefined) rows[key] = row
    }
    const bytes = jsonBytes(rows)
    if (bytes > LISTING_HINT_MAX_RECORD_BYTES || bytes > this.listingHintBudgetBytes) return
    this.deleteListingHint(id)
    const entry: ListingHintEntry = {
      record: { identity: record.identity, rows },
      coveredKeys: new Set(requested),
      bytes,
    }
    this.listingHints.set(id, entry)
    this.listingHintBytes += bytes
    while (this.listingHintBytes > this.listingHintBudgetBytes) {
      const oldest = this.listingHints.entries().next()
      /* v8 ignore next -- bytes > budget implies at least one entry exists */
      if (oldest.done) break
      this.listingHints.delete(oldest.value[0])
      this.listingHintBytes -= oldest.value[1].bytes
    }
  }

  private deleteListingHint(id: SessionId): void {
    const existing = this.listingHints.get(id)
    if (existing === undefined) return
    this.listingHints.delete(id)
    this.listingHintBytes -= existing.bytes
  }

  private clearListingHints(): void {
    this.listingHints.clear()
    this.listingHintBytes = 0
    this.viewedHints.clear()
    this.viewedHintBytes = 0
    this.hintsDirty = false
  }

  /**
   * The stored rows that may seed the fold of `data`: the record of its
   * session id, accepted only when its bound identity carries the data's
   * lifecycle at the current Session format and its exact inherited cut
   * ({@link recordFor}). Synchronous from the domain's in-memory state.
   * @param data - the opened data whose header and inherited cut witness the identity.
   * @returns the record's rows, or `undefined` when no record exists or its identity differs.
   */
  checkpointRowsFor(data: ReadonlySessionData): CheckpointRows | undefined {
    return this.recordFor(data.header.id, identityOf(data.header, data.inheritedEventCount))?.rows
  }

  /**
   * The stored rows a header alone can claim, for a read that opens no log:
   * the record of `header.id`, accepted only when its bound identity carries
   * the header's lifecycle (`formatVersion`, `createdAt`, `cwd`, `isSeeded`)
   * at the header's Session format version, or at a lower one with
   * `acceptLowerFormatVersion: true`; a higher one is never served. The
   * inherited cut is not checked: within one
   * format generation it is fixed at fork time, so it distinguishes no
   * lifecycle the other fields do not, and a served row never seeds a fold.
   * The rows are not decoded here: the `sessionData` State Map checks each
   * row's version and schema against the registered definitions.
   * Synchronous from the domain's in-memory state, as {@link checkpointRowsFor}.
   * @param header - the Session's header, the only identity witness.
   * @param options - whether a record written under a lower Session format version is accepted too.
   * @returns the record's rows, or `undefined` when no record exists or its identity differs.
   */
  checkpointRowsForHeader(header: SessionHeader, options?: CachedSnapshotOptions): CheckpointRows | undefined {
    const record = this.requireTable().get(header.id)
    if (record === undefined) return undefined
    const expected = lifecycleIdentityOf(header)
    const accepted = options?.acceptLowerFormatVersion === true
      ? lowerOrCurrentLifecycleMatches(record.identity, expected)
      : currentLifecycleMatches(record.identity, expected)
    return accepted ? record.rows : undefined
  }

  /**
   * View selected wire rows as one block bound to the lowest served
   * watermark: the seq every served value has folded through at least. The
   * number is the record's own; whether a consumer may compare it with a
   * live Session's seqs is decided by the face that serves the block, not
   * here.
   */
  private viewRecord(
    record: CheckpointRecord,
    keys?: ProjectionKeySelection,
    excludeKeys?: ReadonlySet<string>,
  ): ProjectionSnapshot | undefined {
    const values = this.ctx.sessionProjections.viewCheckpoint(record.rows, keys, excludeKeys)
    let asOfSeq: ProjectionSnapshot['asOfSeq'] | undefined
    for (const [key, row] of Object.entries(record.rows)) {
      if (!Object.hasOwn(values, key)) continue
      if (asOfSeq === undefined || row.seq < asOfSeq) asOfSeq = row.seq
    }
    return asOfSeq === undefined ? undefined : { asOfSeq, values, meta: {} }
  }

  /**
   * Hydrate projection cells for an already-prepared Session without another
   * persistence read. The cache seeds matching rows; the supplied exact log
   * advances every unit to the observation cut. No checkpoint is written
   * because the logical observation may contain recovery events not yet durable.
   * @param session - exact unpublished Session retained by persistence.
   * @param events - exact logical event prefix represented by the observation.
   * @param baseSeq - sequence of the first supplied event; a window restore folds from the stored rows and throws
   *   when a live unit has no usable row.
   * @returns all projection values at the event cut.
   */
  hydratePrepared(
    session: Session,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset = SessionLogOffset(0),
  ): ProjectionSnapshot {
    const record = this.recordFor(
      session.id,
      identityOf(session.header, session.inheritedEventCount),
    )
    if (baseSeq > 0) {
      // A window restore folds only its suffix, so it needs this record's rows; a missing or unusable row throws.
      return this.ctx.sessionProjections.hydrate(session, record?.rows ?? {}, events, baseSeq)
    }
    if (record === undefined) {
      return this.ctx.sessionProjections.hydrate(session, {}, events, SessionLogOffset(0))
    }
    try {
      return this.ctx.sessionProjections.hydrate(
        session,
        record.rows,
        events,
        SessionLogOffset(0),
      )
    } catch {
      // Cached rows are disposable derived data. Retry from the exact log so a
      // stale schema cannot make a valid Session unreadable.
      return this.ctx.sessionProjections.hydrate(session, {}, events, SessionLogOffset(0))
    }
  }

  /**
   * Durably checkpoint one live session NOW (all mandatory points call
   * this; tests and carriers may too). The registry cut is snapshotted at
   * this boundary (states are live references), then the session's record is
   * replaced on the domain's write chain. The resume row is audited against
   * the events it covers first: a state that contradicts the log is left out,
   * so the next resume reads the complete log instead of trusting it. NOT
   * fail-soft — callers on the fail-soft paths contain it.
   * @param session - the live session to checkpoint.
   * @returns resolution after durability and event emission.
   */
  async write(session: Session): Promise<void> {
    let reuse = this.checkpointReuse.get(session)
    if (reuse === undefined) {
      reuse = new Map<string, CheckpointReuseEntry>()
      this.checkpointReuse.set(session, reuse)
    }
    const rows = this.ctx.sessionProjections.checkpoint(session, reuse)
    // Written at the same cut as the unit rows, so a later resume can load only the trailing window of the log.
    const seqAtCut = session.seq
    const resumeAtCut = seqAtCut > 0 ? session.resumeState() : undefined
    if (resumeAtCut !== undefined) {
      const mismatch = await this.auditResume(session, resumeAtCut, SessionSeq(seqAtCut - 1))
      if (mismatch === undefined) {
        rows[RESUME_ROW] = { ver: RESUME_ROW_VERSION, seq: SessionSeq(seqAtCut - 1), val: resumeAtCut }
        this.reportedAudit.delete(session)
      } else if (!this.reportedAudit.has(session)) {
        // The row is what the next resume trusts without reading the log, so an unverified
        // one is left out: the record keeps its rows but resumes from the complete log.
        this.reportedAudit.add(session)
        this.ctx.logger.warn(`session projection cache: omitting the resume row for "${session.id}": ${mismatch}`)
      }
    }
    // Durability barrier: the checkpoint cut was taken above, so flushing
    // AFTER it guarantees every event inside the cut is durably logged
    // before the cache row lands — a crash can leave the cache behind the
    // log (longer tail replay) but never ahead of it (phantom values folded
    // from events no stored log contains). At detach the store entry is
    // already gone; persistence's own retirement drain covers that path and
    // any residual overreach is caught by the cold read's anchored floor.
    if (this.ctx.sessions.get(session.id) === session) await this.ctx.sessions.flush(session)
    await this.put(
      session.id,
      identityOf(session.header, session.inheritedEventCount),
      rows,
      { kind: 'owned', reuse },
    )
    this.maybeTrimLiveResidentPrefix(session, seqAtCut, resumeAtCut, rows[RESUME_ROW] !== undefined)
  }

  /**
   * Reclaim dead pre-compaction events from a long-running live Session once
   * its flush and audited checkpoint have both landed durably.
   */
  private maybeTrimLiveResidentPrefix(
    session: Session,
    seqAtCut: SessionLogOffset,
    resumeAtCut: SessionResumeState | undefined,
    resumeAudited: boolean,
  ): void {
    /* v8 ignore next -- Config resolves liveTrimMinResidentEvents to its default before construction */
    const minResident = this.config.liveTrimMinResidentEvents ?? DEFAULT_LIVE_TRIM_MIN_RESIDENT_EVENTS
    /* v8 ignore next -- Config resolves liveTrimMinReclaimEvents to its default before construction */
    const minReclaim = this.config.liveTrimMinReclaimEvents ?? DEFAULT_LIVE_TRIM_MIN_RECLAIM_EVENTS
    if (minResident === 0 || !resumeAudited || resumeAtCut === undefined) return
    if (this.ctx.sessions.get(session.id) !== session) return
    const residentCount = Number(seqAtCut) - Number(session.firstResidentSeq)
    if (residentCount < minResident) return
    const floor = resumeWindowFloor(resumeAtCut)
    if (Number(floor) - Number(session.firstResidentSeq) < minReclaim) return
    session.trimResidentPrefix?.(floor, resumeAtCut.pinnedEvents)
  }

  /**
   * Verify the resume state against the log events it covers before persisting it.
   *
   * The row is a fold shortcut the next resume trusts without re-reading the log, so a state
   * that contradicts its own log would erase model-visible history. Only the events not yet
   * audited are examined: an earlier audit established that prefix, and a window-restored
   * Session's imported prefix is covered by the restore's own validation.
   * @param session - live session being checkpointed.
   * @param resume - state exported at this cut.
   * @returns a fixed diagnostic when the state contradicts the log, or undefined when it does not.
   */
  private async auditResume(session: Session, resume: SessionResumeState, cut: SessionSeq): Promise<string | undefined> {
    if (resume.throughSeq !== cut) {
      return `the resume cut ${Number(resume.throughSeq)} does not match the log end ${Number(cut)}`
    }
    if (resume.surface.throughSeq !== cut) {
      return `the surface cut ${Number(resume.surface.throughSeq)} does not match the log end ${Number(cut)}`
    }
    const next = this.auditedResume.get(session) ?? session.firstResidentSeq
    if (next > Number(cut)) return undefined
    /* v8 ignore next -- Config resolves auditChunkSize to its default before construction */
    const chunkSize = this.config.auditChunkSize ?? DEFAULT_AUDIT_CHUNK_SIZE
    const span = Number(cut) - next + 1
    let mismatch: string | undefined
    if (span <= chunkSize) {
      // oxlint-disable-next-line typescript/no-deprecated -- existing Session history read; migration deferred.
      const events = session.snapshotEvents(SessionLogOffset(next), SessionLogOffset(cut + 1))
      mismatch = windowResumeMismatch(cut, resume.surface.nodes, events, resume.pinnedEvents)
    } else {
      mismatch = await windowResumeMismatchAsync(
        cut,
        resume.surface.nodes,
        next,
        // oxlint-disable-next-line typescript/no-deprecated -- existing Session history read; migration deferred.
        (from, to) => session.snapshotEvents(SessionLogOffset(from), SessionLogOffset(to)),
        yieldToEventLoop,
        resume.pinnedEvents,
        chunkSize,
      )
    }
    if (mismatch === undefined) {
      const previous = this.auditedResume.get(session) ?? 0
      this.auditedResume.set(session, Math.max(previous, Number(cut) + 1))
    }
    return mismatch
  }

  /**
   * Plan a window restore of one Session from its stored record: the resume state its live Session last wrote and the
   * lowest sequence from which every registered unit and that state can be restored. No log is read.
   * @param id - the Session to resume.
   * @returns the plan, or `undefined` when the record has no usable resume row.
   */
  windowResume(id: SessionId): WindowResumePlan | undefined {
    const record = this.requireTable().get(id)
    const row = record?.rows[RESUME_ROW]
    if (record === undefined || row === undefined || row.ver !== RESUME_ROW_VERSION) return undefined
    const resume = parseSessionResumeState(row.val)
    if (resume === undefined || resume.throughSeq !== row.seq) return undefined
    // A plugin rebuilding its state from the complete log would load all of it again.
    if (!this.ctx.sessionProjections.coversCheckpointExtensions(record.rows)) return undefined
    const resumeFloor = resumeWindowFloor(resume)
    // The unit floor is one event below the lowest usable row, the anchor that lets restore detect a shrunk log.
    const floor = Math.min(resumeFloor, this.ctx.sessionProjections.restoreFloor(record.rows) ?? resumeFloor)
    return {
      resume,
      floor: SessionLogOffset(floor),
      matches: (header, inheritedEventCount) => identityMatches(record.identity, identityOf(header, inheritedEventCount)),
    }
  }

  /**
   * Cold-read one session's projections from its complete log. Each unit is
   * seeded from the identity-checked cached rows — the registry skips `apply`
   * for the already-folded prefix (events at or below the row's `seq`) — and
   * the refreshed checkpoint is written back (fail-soft, fire-and-forget), so
   * the first cold read creates the cache row and later ones seed from it.
   * The caller supplies the complete log in seq order: this service never
   * consults the persistence layer.
   * @param meta - the stored session header (identity witness).
   * @param inheritedEventCount - exact inherited prefix length for projection initialization and identity.
   * @param events - the session's complete log, in seq order.
   * @returns the projection cut at the log end.
   */
  coldSnapshot(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[],
  ): ProjectionSnapshot {
    const identity = identityOf(meta, inheritedEventCount)
    const existing = this.recordFor(meta.id, identity)?.rows
    const restored = this.ctx.sessionProjections.restore(
      existing ?? {},
      events,
      SessionLogOffset(0),
      meta,
      inheritedEventCount,
    )
    // Preserve valid resume and extension rows whose cut does not lead the
    // observed log end so a cold read never strips window-resume state, while
    // still dropping rows that outran a shrunk or over-watermarked record.
    const checkpoint: ProjectionCheckpoint = { ...restored.checkpoint }
    if (existing !== undefined) {
      const endSeq = restored.snapshot.asOfSeq
      for (const [key, row] of Object.entries(existing)) {
        if ((key === RESUME_ROW || key.startsWith(EXTENSION_ROW_PREFIX))
          && !Object.hasOwn(checkpoint, key)
          && row.seq <= endSeq) {
          checkpoint[key] = row
        }
      }
    }
    // Refresh the row so the next cold read seeds from it; fail-soft and
    // fire-and-forget — a failed write-back only costs a longer tail replay.
    void this.put(meta.id, identity, checkpoint, { kind: 'borrowed' }).catch((error: unknown) => {
      this.ctx.logger.warn(`session projection cache: cold-read write-back for "${meta.id}" failed (cache stays stale): ${String(error)}`)
    })
    return restored.snapshot
  }

  /**
   * Bound the medium with {@link Config.maxRetainedBytes}, after startup.
   *
   * The pass streams every stored record without retaining it (the table's
   * `scan`), so it costs the resident set nothing and never blocks a request
   * with a document read: each record is one asynchronous medium read, and the
   * pass yields to the event loop every {@link Config.compactionBatchSize}
   * records. Records rank by their highest checkpoint seq (the recency proxy: a
   * Session that committed further has a newer row); the newest stay complete
   * until the budget is reached. Every remaining record is REPLACED by a
   * lightweight record that keeps its identity and only the listing hint rows
   * (`title`, `sessionListMetadata`) — the zero-I/O list face can still name and
   * order the Session — and a record with no listing hint row is deleted.
   * Dropping fold rows only costs a longer cold replay, never a value.
   *
   * Fail-soft: a failed maintenance write warns and ends the pass (the next
   * start retries), a failed scan warns and ends it, and a closed domain ends
   * it. A record the cache wrote while the pass runs is skipped: its fresh
   * checkpoint must never be replaced by a cut the pass ranked before that
   * write. Records read concurrently are unaffected — their readers see the
   * complete record or its replacement, never a partial one.
   */
  private async compactRetainedBytes(): Promise<void> {
    const table = this.table
    /* v8 ignore next -- Service.init assigns the table before this pass starts */
    if (table === undefined) return
    /* v8 ignore next -- the cache opens the domain for lazy reads, whose table always scans */
    if (table.scan === undefined) return
    const startedGeneration = this.writeGeneration
    this.compacting = true
    try {
      /* v8 ignore next -- Config resolves compactionBatchSize to its default before construction */
      const batchSize = this.config.compactionBatchSize ?? DEFAULT_COMPACTION_BATCH_SIZE
      /* v8 ignore next -- Config resolves maxRetainedBytes to its default before construction */
      const budget = this.config.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES
      const inventory: InventoryEntry[] = []
      let scanned = 0
      let totalScannedBytes = 0
      try {
        for await (const [id, record] of table.scan()) {
          const rows = record.rows
          const bytes = jsonBytes(rows)
          totalScannedBytes += bytes
          const light = listHintRows(rows)
          const alreadyLight = light !== undefined && Object.keys(light).length === Object.keys(rows).length
          inventory.push({
            id,
            seq: newestSeq(rows),
            bytes,
            alreadyLight,
            ...(light !== undefined && !alreadyLight ? { identity: record.identity, light } : {}),
          })
          scanned += 1
          if (scanned % batchSize === 0) await yieldToEventLoop()
        }
      } catch (error: unknown) {
        /* v8 ignore start -- fail-soft scan fault; the suite has no fault-injecting domain */
        this.ctx.logger.warn(`session projection cache: retention scan failed (records stay as stored): ${String(error)}`)
        return
        /* v8 ignore stop */
      }
      if (totalScannedBytes > budget) {
        inventory.sort((left, right) => right.seq - left.seq || left.id.localeCompare(right.id))
      }
      let retainedBytes = 0
      let retained = 0
      let lightened = 0
      let lightBytes = 0
      let droppedBytes = 0
      let deleted = 0
      let reclaimed = 0
      let processed = 0
      let withinBudget = true
      let consecutiveReplaceErrors = 0
      const deleteBatch: InventoryEntry[] = []
      const flushDeleteBatch = async (): Promise<boolean> => {
        if (deleteBatch.length === 0) return true
        const batch = deleteBatch.splice(0).filter(item => !this.writtenDuringCompaction.has(item.id))
        /* v8 ignore next -- concurrent write covering every queued delete in one batch is timing-dependent */
        if (batch.length === 0) return true
        try {
          await table.deleteMany(batch.map(item => item.id))
          this.writeGeneration += 1
          for (const item of batch) {
            this.deleteListingHint(item.id)
            this.deleteViewedHint(item.id)
            deleted += 1
            reclaimed += item.bytes
          }
          return true
        } catch (error: unknown) {
          /* v8 ignore start -- fail-soft maintenance fault; the suite has no fault-injecting medium */
          this.ctx.logger.warn(`session projection cache: delete batch (${String(batch.length)} records) failed (records kept): ${String(error)}`)
          return false
          /* v8 ignore stop */
        }
      }
      for (const entry of inventory) {
        // A live Session's checkpoint write replaced this record since the scan:
        // keep the fresh complete checkpoint instead of an older lightweight cut.
        if (this.writtenDuringCompaction.has(entry.id)) continue
        if (withinBudget && (retained === 0 || retainedBytes + entry.bytes <= budget)) {
          retainedBytes += entry.bytes
          retained += 1
          continue
        }
        withinBudget = false
        processed += 1
        if (entry.alreadyLight) {
          // Written lightweight by an earlier pass: account it without rewriting or re-stringifying.
          lightened += 1
          lightBytes += entry.bytes
        } else if (entry.light === undefined) {
          deleteBatch.push(entry)
          if (deleteBatch.length >= batchSize) {
            /* v8 ignore next -- flushDeleteBatch only returns false on medium fault */
            if (!(await flushDeleteBatch())) return
          }
        } else {
          /* v8 ignore next -- flushDeleteBatch only returns false on medium fault */
          if (!(await flushDeleteBatch())) return
          const keptBytes = jsonBytes(entry.light)
          try {
            await table.put(entry.id, { identity: { ...entry.identity as CheckpointIdentity }, rows: entry.light })
            this.writeGeneration += 1
            this.deleteListingHint(entry.id)
            this.deleteViewedHint(entry.id)
            consecutiveReplaceErrors = 0
            lightened += 1
            lightBytes += keptBytes
            droppedBytes += entry.bytes - keptBytes
          } catch (error: unknown) {
            /* v8 ignore start -- fail-soft maintenance fault; the suite has no fault-injecting medium */
            consecutiveReplaceErrors += 1
            this.ctx.logger.warn(`session projection cache: lightweight replace of "${entry.id}" failed (record kept complete): ${String(error)}`)
            if (consecutiveReplaceErrors >= MAX_CONSECUTIVE_REPLACE_ERRORS) return
            /* v8 ignore stop */
          }
        }
        if (processed % batchSize === 0) await yieldToEventLoop()
      }
      /* v8 ignore next -- flushDeleteBatch only returns false on medium fault */
      if (!(await flushDeleteBatch())) return
      const watermark = this.writtenDuringCompaction.size === 0 ? this.writeGeneration : startedGeneration
      this.lastCompactedGeneration = Math.max(this.lastCompactedGeneration, watermark)
      if (retained > 0 || lightened > 0 || deleted > 0) {
        this.ctx.logger.info(
          `session projection cache: retained ${String(retained)} records (${String(retainedBytes)} bytes) within the ${String(budget)}-byte budget; `
          + `pruned ${String(deleted)} records (${String(reclaimed)} bytes)`
          + (lightened === 0
            ? ''
            : `; kept lightweight list rows for ${String(lightened)} records (${String(lightBytes)} bytes), dropping ${String(droppedBytes)} bytes of fold state`),
        )
      }
    } finally {
      this.compacting = false
      this.writtenDuringCompaction.clear()
    }
  }


  // --- write-behind (throttle + mandatory points) ---

  private installWritePath(): void {
    // Every committed event advances the dirty counter; turn/end is a
    // mandatory point (the durable value most reads want is the turn-final
    // one), count/interval throttle the in-turn stream.
    this.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (event.type === 'turn/end') {
        void this.flushSoft(session, 'turn/end')
        return
      }
      const state = this.dirty.get(session) ?? { pending: 0, timer: undefined }
      this.dirty.set(session, state)
      state.pending += 1
      if (state.pending >= this.config.writeEveryEvents) {
        void this.flushSoft(session, 'count threshold')
        return
      }
      state.timer ??= setTimeout(() => {
        void this.flushSoft(session, 'interval')
      }, this.config.writeIntervalMs)
    })

    // Creation is the FIRST mandatory point: a session that never talks (a
    // forked child seeded with its ancestor's title, say) would otherwise
    // get its first row only at detach — so a crash, or a fork held live in
    // the store, would leave the seed-derived values (the title) unreadable
    // on the cold list. The creation write captures the seed-derived cut.
    this.ctx.on('session/created', (session: Session) => {
      void this.flushSoft(session, 'create')
    })

    // Detach (the live-to-cold moment): the final mandatory point. After
    // this write the cold-read ladder serves the session from the cache.
    // flushSoft's synchronous prefix reads and resets the dirty state, so
    // dropping it (timer already cleared by markClean) right after is safe.
    this.ctx.on('session/disposed', (session: Session) => {
      void this.flushSoft(session, 'detach')
      this.markClean(session)
      this.dirty.delete(session)
    })

    // With the plugin (their sessions outlive the cache): clear pending
    // timers and stop accepting new work. The domain-close effect registered
    // in init runs after this disposer and drains already-queued writes, so
    // a late flush can never land after disposal (it rejects `closed` into
    // flushSoft's warning instead).
    this.ctx.effect(() => () => {
      for (const state of this.dirty.values()) {
        if (state.timer !== undefined) clearTimeout(state.timer)
      }
      this.dirty.clear()
    }, 'sessionProjectionCache.timers')
  }

  /**
   * One fail-soft durable checkpoint. Every caller has work by construction:
   * the throttle triggers only fire dirty (markClean clears the timer with
   * the counter) and the mandatory points write unconditionally.
   */
  private async flushSoft(session: Session, trigger: string): Promise<void> {
    const existing = this.softFlushes.get(session)
    if (existing !== undefined) {
      // Coalesce overlapping background writes so rapid triggers capture the newest cut once instead of stacking full writes.
      existing.pendingTrigger = trigger
      this.markClean(session)
      return
    }
    const slot: { pendingTrigger?: string } = {}
    this.softFlushes.set(session, slot)
    let currentTrigger = trigger
    try {
      for (;;) {
        try {
          await this.write(session)
        } catch (error) {
          this.ctx.logger.warn(`session projection cache: ${currentTrigger} write for "${session.id}" failed (cache stays stale): ${String(error)}`)
        }
        const followUp = slot.pendingTrigger
        if (followUp === undefined) break
        delete slot.pendingTrigger
        currentTrigger = followUp
      }
    } finally {
      this.softFlushes.delete(session)
    }
  }

  /** Reset one session's dirty bookkeeping (its checkpoint is being written). */
  private markClean(session: Session): void {
    const state = this.dirty.get(session)
    if (state === undefined) return
    state.pending = 0
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  /** Registry checkpoints are owned clones; cold restoration can share state with the returned view. */
  private async put(
    id: SessionId,
    identity: CheckpointIdentity,
    rows: ProjectionCheckpoint,
    ownership: { readonly kind: 'owned'; readonly reuse: Map<string, CheckpointReuseEntry> } | { readonly kind: 'borrowed' },
  ): Promise<void> {
    const detached = ownership.kind === 'borrowed' ? snapshotJsonValue(rows) : rows
    if (detached === undefined || (ownership.kind === 'owned' && !validateOwnedCheckpointRows(detached, ownership.reuse))) {
      throw new TypeError('projection checkpoint is not losslessly JSON-serializable (a unit state violates the plain-JSON contract)')
    }
    // Registered at call time, before the write chain runs: the retention pass
    // checks this set immediately before its own replacement, so a checkpoint
    // write that is already queued can never be overwritten by a stale cut.
    if (this.compacting) this.writtenDuringCompaction.add(id)
    await this.requireTable().put(id, { identity, rows: detached as CheckpointRecord['rows'] })
    this.writeGeneration += 1
    this.deleteListingHint(id)
    this.deleteViewedHint(id)
  }

  private requireTable(): KvTable<SessionId, CheckpointRecord> {
    /* v8 ignore next -- Service.init assigns the table before the service becomes injectable */
    if (this.table === undefined) throw new Error('session projection cache is not initialized')
    return this.table
  }
}

/** Project a header onto the identity fields a header alone can witness. */
function lifecycleIdentityOf(header: SessionHeader): LifecycleIdentity {
  return {
    formatVersion: header.version,
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    isSeeded: header.isSeeded,
  }
}

/** Project a header and its exact inherited cut onto the complete fold identity. */
function identityOf(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
): CurrentCheckpointIdentity {
  const cut = SessionLogOffset(inheritedEventCount)
  if (!header.isSeeded && cut !== 0) {
    throw new Error('unseeded projection-cache identity inherited event count must be 0')
  }
  return { ...lifecycleIdentityOf(header), inheritedEventCount: cut }
}

/**
 * Whether a stored record may seed the caller's fold: the current format
 * generation, the same lifecycle, and the same inherited cut. A record folded
 * under another cut encodes that cut in unit states (`schedule`,
 * `subagentCatalog`, `permissions`) and would carry it into the continued
 * fold and the next checkpoint. Absent lineage fields (records admitted via
 * `compatibleVersions` predate them) read as the unseeded lineage: exact for
 * an unseeded caller, while a seeded caller fails the match.
 */
function identityMatches(stored: CheckpointIdentity, expected: CurrentCheckpointIdentity): boolean {
  return currentLifecycleMatches(stored, expected)
    && (stored.inheritedEventCount ?? 0) === expected.inheritedEventCount
}

/**
 * Whether a stored record was folded from the caller's lifecycle at the
 * current Session format. An absent format generation cannot prove the fold
 * semantics and never matches. This is the whole identity a header-only
 * reader can check, and the whole identity a view needs.
 */
function currentLifecycleMatches(stored: CheckpointIdentity, expected: LifecycleIdentity): boolean {
  return stored.formatVersion === expected.formatVersion
    && lifecycleIdentityMatches(stored, expected)
}

/**
 * Whether a stored record was folded from the caller's lifecycle at the
 * caller's Session format version or a lower one; an absent format generation
 * counts as lower. A record from a higher format version never matches.
 * @param stored - the identity a record was written with.
 * @param expected - the lifecycle identity of the caller's header.
 * @returns whether the record belongs to that lifecycle at the current or a lower format.
 */
function lowerOrCurrentLifecycleMatches(
  stored: CheckpointIdentity,
  expected: LifecycleIdentity,
): boolean {
  const lowerOrCurrent = stored.formatVersion === undefined
    || stored.formatVersion <= expected.formatVersion
  return lowerOrCurrent && lifecycleIdentityMatches(stored, expected)
}

/** Match the format-independent fields that distinguish one Session lifecycle. */
function lifecycleIdentityMatches(
  stored: CheckpointIdentity,
  expected: LifecycleIdentity,
): boolean {
  return stored.createdAt === expected.createdAt
    && stored.cwd === expected.cwd
    && (stored.isSeeded ?? false) === expected.isSeeded
}

/** One stored record as the retention pass inventoried it: no full rows retained. */
interface InventoryEntry {
  /** Session key. */
  readonly id: SessionId
  /** Highest checkpoint watermark, the retention plan's recency proxy. */
  readonly seq: number
  /** Serialized bytes of the record's rows, the budget's unit. */
  readonly bytes: number
  /** True when every stored row is already a listing hint row (no rewrite needed). */
  readonly alreadyLight: boolean
  /** The record's stored log identity, retained only when a lightweight replacement is required. */
  readonly identity?: CheckpointIdentity
  /** The listing hint rows the record keeps outside the budget, retained only when a rewrite is required. */
  readonly light?: CheckpointRecord['rows']
}

/**
 * Highest checkpoint watermark in one record: a Session that committed further
 * has a newer row. An empty record ranks below every written one.
 * @param rows - The record's checkpoint rows.
 * @returns The highest row seq, or -1 when the record has no rows.
 */
function newestSeq(rows: CheckpointRecord['rows']): number {
  let newest = -1
  for (const row of Object.values(rows)) if (row.seq > newest) newest = row.seq
  return newest
}

/**
 * The listing hint rows a record keeps once it falls outside the retained-byte
 * budget. Any other row is fold state that only an opened Session reads, so it
 * is dropped; the value of a dropped row is never lost, only its fold shortcut.
 * @param rows - The record's complete checkpoint rows.
 * @returns A record holding only the present listing hint rows, or `undefined`
 *   when the record carries none (nothing names the Session without a fold).
 */
function listHintRows(rows: CheckpointRecord['rows']): CheckpointRecord['rows'] | undefined {
  const kept: CheckpointRecord['rows'] = {}
  for (const key of LIST_HINT_KEYS) {
    const row = rows[key]
    if (row !== undefined) kept[key] = row
  }
  const catalogRow = rows[SMALL_SUBAGENT_CATALOG_KEY]
  if (catalogRow !== undefined && jsonBytes(catalogRow) <= SMALL_SUBAGENT_CATALOG_MAX_BYTES) {
    kept[SMALL_SUBAGENT_CATALOG_KEY] = catalogRow
  }
  return Object.keys(kept).length === 0 ? undefined : kept
}

/**
 * UTF-8 size of one serialized rows object; the retention budget's unit.
 * Every row is validated plain JSON, so stringification is total.
 * @param value - A record's rows object.
 * @returns Its UTF-8 byte count.
 */
function jsonBytes(value: unknown): number {
  // Stored rows passed the lossless-JSON write check, so stringification yields text.
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/**
 * Validate that every row in an owned checkpoint is losslessly JSON-serializable,
 * skipping rows whose immutable cloned value already passed validation in `reuse`.
 */
function validateOwnedCheckpointRows(
  rows: ProjectionCheckpoint,
  reuse: Map<string, CheckpointReuseEntry>,
): boolean {
  for (const [key, row] of Object.entries(rows)) {
    const cached = reuse.get(key)
    if (cached !== undefined && cached.jsonValidated && Object.is(cached.val, row.val)) continue
    if (!isJsonValue(row.val)) return false
    if (cached !== undefined && Object.is(cached.val, row.val)) cached.jsonValidated = true
  }
  return true
}

/**
 * Yield to the event loop between retention-pass chunks so bounding a large
 * history cannot stall request handling in one long synchronous slice.
 * @returns Resolution on the next immediate turn.
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** Filter a caller's requested key list by its optional exclusion set. */
function selectRequestedKeys(
  keys: ProjectionKeySelection,
  excludeKeys: ReadonlySet<string> | undefined,
): string[] {
  const result: string[] = []
  for (const key of keys) {
    if (excludeKeys?.has(key)) continue
    result.push(key)
  }
  return result
}

/** Whether a cached listing-hint entry covers every key the caller requested. */
function coversAllKeys(covered: ReadonlySet<string>, requested: readonly string[]): boolean {
  for (const key of requested) {
    if (!covered.has(key)) return false
  }
  return true
}

/** Whether a persisted viewed-hint record covers every requested key at each unit's live `stateVersion`. */
function viewedHintCovers(
  record: ViewedHintRecord,
  requested: readonly string[],
  registry: { stateVersion(key: string): number | undefined },
): boolean {
  for (const key of requested) {
    if (!Object.hasOwn(record.versions, key)) return false
    const liveVersion = registry.stateVersion(key) ?? -1
    if (record.versions[key] !== liveVersion) return false
  }
  return true
}

/** Reconstruct a {@link ProjectionSnapshot} from a verified viewed-hint record for `requested` keys. */
function snapshotFromViewedHint(
  record: ViewedHintRecord,
  requested: readonly string[],
): ProjectionSnapshot | undefined {
  const values: Record<string, unknown> = {}
  let asOfSeq: ProjectionSnapshot['asOfSeq'] | undefined
  for (const key of requested) {
    const row = record.rows[key]
    if (row === undefined) continue
    values[key] = row.val
    if (asOfSeq === undefined || row.seq < asOfSeq) asOfSeq = row.seq
  }
  return asOfSeq === undefined ? undefined : { asOfSeq, values, meta: {} }
}

export default SessionProjectionCache
