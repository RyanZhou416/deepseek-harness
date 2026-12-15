/** Host catalog, durable projection caches, and explicitly retained Client instances. */

import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { SessionSeq, type SessionId, type SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionViewValues } from '@deepseek-ai/dsh-session-projection/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type {
  SessionActiveWork,
  SessionControlBaseline,
  SessionControlFrame,
  SessionEditLastMessageRequest,
  SessionProjectionHints,
  SessionProjectionsValue,
  SessionRenameValue,
  SessionSummary,
} from '../../types.ts'
import type {
  ProjectionAvailability,
  ProjectionUnavailableReason,
} from '../contract/projection-availability.ts'
import { mergeOrderedBaseline } from '../ordered-baseline.ts'
import { isRemoteFailure } from '@deepseek-ai/dsh-api-gateway/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionListEntry } from './lineage.ts'
import { flattenLineage } from './lineage.ts'
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from '@deepseek-ai/dsh-session-title/client'
import { Notifier } from './notifier.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { Session } from './session.ts'
import type { SessionRemotes } from './remotes.ts'
import { ProjectionPages } from './projection-pages.ts'
import type { SessionTarget } from '../contract/sessions.ts'

function sessionSeqCursor(value: number): SessionSeqCursor {
  return value === -1 ? -1 : SessionSeq(value)
}

/**
 * How one failed exact projection read affects readiness. A `terminal` code
 * cannot succeed again in the same Host generation, so a later request is not
 * sent; migration stays explicitly retryable because the Host can finish the
 * migration while the connection generation lives on. The failure vocabulary
 * is merge-extensible, so every unlisted code is a retryable read failure.
 */
const PROJECTION_FAILURES: ReadonlyMap<string, {
  readonly reason: ProjectionUnavailableReason
  readonly terminal: boolean
}> = new Map([
  ['remote-access/denied', { reason: 'refused', terminal: true }],
  ['gateway/bad-request', { reason: 'refused', terminal: true }],
  ['gateway/method-unavailable', { reason: 'refused', terminal: true }],
  ['session/projections-unavailable', { reason: 'refused', terminal: true }],
  ['session/migration-required', { reason: 'refused', terminal: false }],
])

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = 'pending' | 'ready'

/** Request-local content hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId
  snippet: string
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[]
  state: 'idle' | 'loading' | 'error'
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase
  error: RemoteFailure | null
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>

}

/**
 * Every projection value the store currently holds, with the summary mark
 * stripped, and the lifecycle of its explicit baseline read. This is the full
 * attached-Session set, not a list row's summary contract (see
 * `SessionListEntry.projectionValues`).
 */
export interface SessionProjectionSnapshot {
  readonly values: Readonly<Partial<SessionProjectionViewValues>>
  readonly state: 'idle' | 'loading' | 'ready' | 'migration-required' | 'error'
  readonly error: RemoteFailure | null
  /**
   * Whole-log projection readiness of this Session generation (see
   * ProjectionAvailability): only `exact` may drive whole-session statistics
   * and Context values. Optional so a hand-built fixture without a
   * projection store keeps compiling; every store-backed snapshot carries it.
   */
  readonly availability?: ProjectionAvailability
  /**
   * Older items not yet read, per paged key that has loaded at least one page
   * through `loadProjectionPage`; `values` then holds the loaded items
   * followed by the pushed newest window.
   */
  readonly unread?: Readonly<Record<string, number>>
}

/**
 * Read lifecycle of the on-demand exact projection request. `refused` marks a
 * terminal permission/access failure for this Host generation, so another
 * request must not issue the same read; a migration-deferred read stays
 * explicitly retryable.
 */
type ProjectionLoad = Omit<SessionProjectionSnapshot, 'values' | 'availability'> & {
  readonly refused?: true
}

interface ProjectionInflight {
  readonly promise: Promise<void>
  readonly controller: AbortController
}

interface ListEntryCache {
  readonly summary: SessionSummary
  readonly values: Readonly<Partial<SessionProjectionMap>> | undefined
  readonly blank: boolean
  readonly fallbackTitle: string | undefined
  readonly activeWork: SessionActiveWork | undefined
  readonly entry: SessionListEntry
}

type SessionListMutation =
  | { kind: 'upsert' | 'placeholder'; summary: SessionSummary }
  | { kind: 'remove'; sessionId: SessionId }
  | { kind: 'status'; sessionId: SessionId; running: boolean; agentAvailable: boolean }
  | { kind: 'activity'; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: 'engaged'; sessionId: SessionId }

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>()
  /** In-flight Session disposals remain here after instances leave `sessions`, so manager disposal can await quiescence. */
  private readonly sessionDisposals = new Set<Promise<void>>()
  /**
   * Accepted/running presentation must survive a later empty-history list
   * response. Host-asserted running is recorded even before a row, instance, or
   * address holds the identity — the listing that would hold it may not have
   * landed yet — while the client-local acceptance callback requires a current
   * holder, because it can arrive from a replaced or already-dropped Session.
   */
  private readonly engagedSessions = new Set<SessionId>()
  private disposed = false
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>()
  /** Host-authoritative active background work counts (subagents + jobs), replaced on control baseline and updated live. */
  private readonly activeWork = new Map<SessionId, SessionActiveWork>()
  private hasActiveWorkBaseline = false
  private summaries: SessionSummary[] = []
  private listState: 'idle' | 'loading' | 'error' = 'idle'
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = 'pending'
  private listError: RemoteFailure | null = null
  private listInflight: Promise<void> | null = null
  /** Whether the established list baseline includes archived rows. */
  private archivedBaseline = false
  /** Active list request's mutation log; its identity also fences completion after reconnect. */
  private listMutations: SessionListMutation[] | null = null
  private readonly addresses = new Map<SessionId, SubagentAddress>()
  private readonly projectionLoads = new Map<SessionId, ProjectionLoad>()
  private readonly projectionInflight = new Map<SessionId, ProjectionInflight>()
  /**
   * Host connection generation. Projection readiness and every deferred exact
   * read belong to one generation: `handleConnected` starts the next one,
   * discards responses still in flight, and re-requests what was already
   * wanted.
   */
  private hostGeneration = 0
  private readonly projectionPages = new ProjectionPages()
  private readonly pagedValueCache = new Map<SessionId, {
    readonly source: object
    readonly result: Readonly<Partial<SessionProjectionViewValues>>
  }>()
  private readonly pageInflight = new Map<string, { readonly promise: Promise<void>; readonly token: object }>()


  private listSnapshotCache: SessionListSnapshot
  /** Reuse derived rows for unchanged inputs, and preserve output identity across equal Host refreshes. */
  private readonly entryCache = new Map<SessionId, ListEntryCache>()
  private lineageSummaries: readonly SessionSummary[] = []
  private lineageOrder: readonly { readonly index: number; readonly depth: number }[] = []
  /** Previous-generation titles retained only while the current Host has not answered for a row. */
  private readonly titlePresentationFallbacks = new Map<SessionId, string>()
  private itemsCache: readonly SessionListEntry[] = []
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot(this.listSnapshotCache.projectionsBySession)
  })

  /** @param remote - generated Remote namespaces used by catalog and history readers. */
  constructor(private readonly remote: SessionRemotes) {
    this.listSnapshotCache = this.buildListSnapshot({})
  }

  /**
   * Resolve an acquisition target without materializing a Session.
   * @param target - known identity or durable direct-parent address.
   * @param allowUnknown - accept a catalog-unconfirmed identity (startup restore) instead of throwing.
   * @returns the resolved identity with its explicit or catalog-derived history route installed.
   */
  resolveTarget(target: SessionTarget, allowUnknown = false): SessionId {
    const id = typeof target === 'string' ? target : target.childSessionId
    const address = typeof target === 'string' ? this.subagentAddress(id) : target
    if (!allowUnknown && typeof target === 'string'
      && !this.sessions.has(id)
      && !this.summaries.some(summary => summary.sessionId === id)
      && address === undefined) {
      throw new Error(`sessions.retain: unknown session ${id}`)
    }
    if (address !== undefined) this.addresses.set(id, address)
    this.sessions.get(id)?.configureSubagent(address)
    return id
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in received Session metadata.
   * @returns A retained address, then a catalog address, then an unknown-mode address
   *   from a listed subagent header; undefined without that evidence.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId)
    if (retained !== undefined) return retained
    for (const parentSessionId of this.projectionStores.keys()) {
      const child = this.projectionStores.get(parentSessionId)?.values().subagentCatalog
        ?.find(entry => entry.id === sessionId)
      if (child !== undefined && child.mode !== 'external') {
        return {
          parentSessionId,
          childSessionId: sessionId,
          mode: child.mode,
        }
      }
    }
    const summary = this.summaries.find(summary => summary.sessionId === sessionId)
    if (summary?.origin !== 'subagent' || summary.parentSessionId === undefined) return undefined
    return {
      parentSessionId: summary.parentSessionId,
      childSessionId: sessionId,
      mode: 'unknown',
    }
  }

  // ---- Instance management ----

  /**
   * Withdraw an exact Client instance before running its teardown callbacks.
   * A pending exact projection read stops with the view that requested it;
   * a later opening may request it again.
   * @param sessionId - identity to withdraw.
   * @param expected - instance being released; a replacement is left untouched.
   * @returns completion of the detached instance's stream teardown.
   */
  drop(sessionId: SessionId, expected: Session): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session !== expected) return Promise.resolve()
    this.sessions.delete(sessionId)
    this.addresses.delete(sessionId)
    this.cancelProjectionRead(sessionId)
    this.lapseExactProjections(sessionId)
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    return this.startSessionDisposal(session)
  }

  /**
   * Stop catalog requests and dispose every resident Session.
   * @returns once catalog requests and every Session stream have stopped.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    // A terminal generation: any read that ignores its abort still cannot land.
    this.hostGeneration += 1
    this.listMutations = null
    this.listInflight = null
    this.engagedSessions.clear()
    this.titlePresentationFallbacks.clear()
    const reads = [...this.projectionInflight.values()]
    for (const { controller } of reads) controller.abort()
    this.projectionInflight.clear()
    await Promise.all(reads.map(read => read.promise))
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.addresses.clear()
    for (const session of sessions) void this.startSessionDisposal(session)
    await this.drainSessionDisposals()
  }

  private startSessionDisposal(session: Session): Promise<void> {
    const disposal = session.dispose()
    this.sessionDisposals.add(disposal)
    void disposal.then(
      () => { this.sessionDisposals.delete(disposal) },
      () => { this.sessionDisposals.delete(disposal) },
    )
    return disposal
  }

  private async drainSessionDisposals(): Promise<void> {
    while (this.sessionDisposals.size > 0) {
      await Promise.allSettled([...this.sessionDisposals])
    }
  }

  /**
   * Lazy build: return the existing instance or construct one (no auto-open —
   * the reference allocator opens history after binding the scope).
   * New instances reconcile retained metadata before returning.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = this.createSession(sessionId)
      this.sessions.set(sessionId, session)
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find(s => s.sessionId === sessionId)
      if (summary !== undefined) {
        session.handleBlank(this.effectiveBlank(summary))
        session.handleRunning(summary.running)
      } else {
        const address = this.addresses.get(sessionId)
        const child = address === undefined ? undefined : this.projectionStores.get(address.parentSessionId)?.values().subagentCatalog
          ?.find(entry => entry.id === sessionId)
        if (child !== undefined && child.mode !== 'external') {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false)
          session.handleRunning(false)
        } else {
          // Retained metadata may have notified before this Session existed.
          session.handleBlank(true)
        }
      }
    }
    return session
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId)
    return new Session(sessionId, this.remote, {
      ...(address === undefined ? {} : { address }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged) => {
        if (this.disposed || !this.retainedIds(this.summaries).has(engaged.sessionId)) return
        // An identity already on the ledger needs no second row mutation.
        if (!this.engagedSessions.has(engaged.sessionId)) {
          this.engagedSessions.add(engaged.sessionId)
          this.recordMutation({ kind: 'engaged', sessionId: engaged.sessionId })
        }
        this.sessions.get(engaged.sessionId)?.handleBlank(false)
      },
      projections: this.projectionStore(sessionId),
      // A window-first opening carries no cut. Readiness is recorded here; the
      // exact read itself starts only when a statistics or Context surface
      // explicitly requests it.
      onOpeningProjectionsAbsent: (opened) => { this.noteOpeningProjectionsAbsent(opened.sessionId) },
      onExactProjectionsRequested: (requested) => { void this.refreshProjections(requested.sessionId) },
    })
  }

  private effectiveBlank(summary: SessionSummary): boolean {
    return summary.blank && !this.engagedSessions.has(summary.sessionId)
  }

  /**
   * Identities an engagement may still belong to: the given list rows, resident
   * Session instances, and retained child addresses.
   * @param summaries - list rows of the caller's snapshot.
   * @returns the retained identity set.
   */
  private retainedIds(summaries: readonly SessionSummary[]): Set<SessionId> {
    const retained = new Set(summaries.map(summary => summary.sessionId))
    for (const sessionId of this.sessions.keys()) retained.add(sessionId)
    for (const sessionId of this.addresses.keys()) retained.add(sessionId)
    return retained
  }

  /**
   * Forget one engagement that no retained identity holds.
   * @param sessionId - identity whose engagement may be dropped.
   * @param retained - identities from {@link retainedIds} for the caller's snapshot.
   */
  private pruneEngagement(sessionId: SessionId, retained: ReadonlySet<SessionId>): void {
    if (!retained.has(sessionId)) this.engagedSessions.delete(sessionId)
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId)
    if (store === undefined) {
      store = new ProjectionValueStore()
      const projections = store
      store.subscribeAny(() => {
        if (projections.values().title !== undefined) {
          this.titlePresentationFallbacks.delete(sessionId)
        }
        // Newer history or control metadata corrects a resident Session's stale list hint.
        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false)
        }
        this.notifier.markFrameDirty()
      })
      this.projectionStores.set(sessionId, store)
    }
    return store
  }

  /**
   * Record that a window-first opening served no projection block. An absent
   * block neither writes nor clears rows, so only readiness changes: the
   * generation holds no exact whole-log cut unless one already arrived through
   * this generation's control baseline, list block, or exact read. No read
   * starts here — statistics and Context surfaces request the exact read when
   * they need it (see {@link refreshProjections}).
   * @param sessionId - Session whose opening frame omitted the projection block.
   */
  noteOpeningProjectionsAbsent(sessionId: SessionId): void {
    if (this.disposed || this.projectionInflight.has(sessionId)) return
    const availability = this.projectionStore(sessionId).availability()
    // A refusal keeps the reason it cannot be retried in this generation.
    if (availability.state === 'unavailable' && availability.reason === 'refused') return
    // Detail keys stay current only while a follow stream carries this
    // Session's changes, so a cut taken before this follow began may be stale.
    this.lapseExactProjections(sessionId)
    this.projectionStore(sessionId).markUnavailable('opening-absent')
    this.notifier.markDirty()
  }

  /**
   * End exactness for a Session no follow stream keeps current: the Host-wide
   * control stream carries only summary keys, so its detail values can no
   * longer be stated as whole-session values. Values stay readable, and a later
   * opening or explicit request reads them again.
   * @param sessionId - Session whose follow stream ended or has not started.
   */
  private lapseExactProjections(sessionId: SessionId): void {
    const load = this.projectionLoads.get(sessionId)
    if (load?.state === 'ready') this.projectionLoads.delete(sessionId)
    const store = this.projectionStores.get(sessionId)
    if (store?.availability().state !== 'exact') return
    store.markUnavailable('opening-absent')
    this.notifier.markDirty()
  }

  /**
   * Request exact whole-log projections on demand, without starting migration.
   *
   * An opening that already served an exact cut (a complete cache-hit
   * baseline, control baseline, or list block) and a Session already read in
   * this generation are satisfied without a request. Otherwise the request is
   * single-flight and tied to the Host connection generation that started it:
   * a result from a superseded generation is discarded, a cut older than the
   * exact watermark already held is refused instead of regressing readiness,
   * and a permission/access refusal is terminal for the generation.
   * @param sessionId - Session to inspect without opening its conversation.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const existing = this.projectionInflight.get(sessionId)
    if (existing !== undefined) return existing.promise
    const load = this.projectionLoads.get(sessionId)
    if (load?.state === 'ready' || load?.refused === true) return Promise.resolve()
    const store = this.projectionStore(sessionId)
    const availability = store.availability()
    if (availability.state === 'exact') {
      // Already exact at this generation's cut; a read cannot improve it.
      this.projectionLoads.set(sessionId, { state: 'ready', error: null })
      this.notifier.markDirty()
      return Promise.resolve()
    }
    const controller = new AbortController()
    const generation = this.hostGeneration
    const initialValues = store.values()
    store.markLoading(availability.reason)
    this.projectionLoads.set(sessionId, { state: 'loading', error: null })
    this.notifier.markDirty()
    const operation = (async () => {
      try {
        const result = await this.remote.session.projections({ sessionId }, controller.signal)
        if (controller.signal.aborted || generation !== this.hostGeneration) return
        if (result.ok) this.settleExactProjections(sessionId, store, result.value, initialValues)
        else this.settleProjectionFailure(sessionId, store, result.error)
      } catch (error: unknown) {
        if (controller.signal.aborted || generation !== this.hostGeneration) return
        if (!isRemoteFailure(error)) throw error
        this.settleProjectionFailure(sessionId, store, error)
      } finally {
        if (this.projectionInflight.get(sessionId)?.controller === controller) {
          this.projectionInflight.delete(sessionId)
          this.notifier.markDirty()
        }
      }
    })()
    this.projectionInflight.set(sessionId, { promise: operation, controller })
    return operation
  }

  /**
   * Read the next older page of one paged projection key; see `ClientSessions.loadProjectionPage`.
   * @param sessionId - Session owning the key.
   * @param key - paged projection key.
   * @param limit - items to read.
   * @returns completion of the current or newly started read.
   */
  loadProjectionPage(sessionId: SessionId, key: string, limit: number): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const slot = `${sessionId}\u0000${key}`
    const existing = this.pageInflight.get(slot)
    if (existing !== undefined) return existing.promise
    const end = this.projectionPages.unread(sessionId, key)
    if (end === 0) return Promise.resolve()
    // The merged pages surface through this Session's projection snapshot.
    this.projectionStore(sessionId)
    const generation = this.hostGeneration
    const token = {}
    const operation = (async () => {
      try {
        const page = await this.remote.session.projectionPage({ sessionId, key, ...end === undefined ? {} : { end }, limit })
        if (generation !== this.hostGeneration || this.disposed) return
        if (!page.ok) throw page.error
        if (page.value === null) return
        this.projectionPages.add(sessionId, key, page.value)
        this.notifier.markDirty()
      } finally {
        if (this.pageInflight.get(slot)?.token === token) this.pageInflight.delete(slot)
      }
    })()
    this.pageInflight.set(slot, { promise: operation, token })
    return operation
  }

  /** Store values with each paged key's loaded older items merged under its pushed window. */
  private pagedValues(
    sessionId: SessionId,
    values: Readonly<Partial<SessionProjectionViewValues>>,
  ): Readonly<Partial<SessionProjectionViewValues>> {
    const keys = this.projectionPages.keys(sessionId)
    if (keys.length === 0) return values
    const cached = this.pagedValueCache.get(sessionId)
    const merged: Record<string, unknown> = {}
    let same = cached !== undefined && cached.source === values
    for (const key of keys) {
      const window = (values as Readonly<Record<string, unknown>>)[key]
      const value = this.projectionPages.merge(sessionId, key, Array.isArray(window) ? window : [])
      merged[key] = value
      if (same && cached?.result[key as keyof SessionProjectionViewValues] !== value) same = false
    }
    if (same && cached !== undefined) return cached.result
    const result = { ...values, ...merged } as Readonly<Partial<SessionProjectionViewValues>>
    this.pagedValueCache.set(sessionId, { source: values, result })
    return result
  }

  /** Unread older counts per paged key with loaded pages, or undefined when none. */
  private unreadCounts(sessionId: SessionId): Readonly<Record<string, number>> | undefined {
    const keys = this.projectionPages.keys(sessionId)
    if (keys.length === 0) return undefined
    return Object.fromEntries(keys.map(key => [key, this.projectionPages.unread(sessionId, key) ?? 0]))
  }

  /** Apply one successful exact projection read (or its absent and migration branches). */
  private settleExactProjections(
    sessionId: SessionId,
    store: ProjectionValueStore,
    value: SessionProjectionsValue,
    initialValues: Readonly<Partial<SessionProjectionMap>>,
  ): void {
    this.titlePresentationFallbacks.delete(sessionId)
    if (value === null) {
      // A later frame proves existence independently of an earlier missing read.
      if (store.values() === initialValues) store.clear()
      if (store.availability().state !== 'exact') store.markUnavailable('refused')
      this.projectionLoads.set(sessionId, { state: 'ready', error: null })
      return
    }
    switch (value.kind) {
      case 'sequenced': {
        const asOfSeq = sessionSeqCursor(value.asOfSeq)
        const availability = store.availability()
        // A deferred read must not regress a newer exact cut: rows merge per
        // key under the store's watermark rule, and readiness follows only a
        // cut at least as new as the one already held.
        if (availability.state !== 'exact' || asOfSeq >= availability.asOfSeq) {
          store.seed({ values: value.values, asOfSeq })
        }
        this.projectionLoads.set(sessionId, { state: 'ready', error: null })
        return
      }
      case 'migration-required':
        store.applyCached(value.values)
        store.markUnavailable('refused')
        this.projectionLoads.set(sessionId, { state: 'migration-required', error: null })
        return
      default:
        assertNever(value, 'session projections result')
    }
  }

  /** Record one failed exact projection read and whether the generation may retry it. */
  private settleProjectionFailure(
    sessionId: SessionId,
    store: ProjectionValueStore,
    failure: RemoteFailure,
  ): void {
    const classification = PROJECTION_FAILURES.get(failure.code)
      ?? { reason: 'read-failed' as const, terminal: false }
    if (store.availability().state !== 'exact') store.markUnavailable(classification.reason)
    this.projectionLoads.set(sessionId, classification.terminal
      ? { state: 'error', error: failure, refused: true }
      : { state: 'error', error: failure })
  }

  /**
   * Stop one deferred exact read because its Session left the view or was
   * removed. The cancelled read cannot make the generation exact; a later
   * opening or request starts a fresh one.
   * @param sessionId - Session whose pending read no longer has a consumer.
   */
  private cancelProjectionRead(sessionId: SessionId): void {
    const read = this.projectionInflight.get(sessionId)
    if (read === undefined) return
    this.projectionInflight.delete(sessionId)
    if (this.projectionLoads.get(sessionId)?.state === 'loading') {
      this.projectionLoads.set(sessionId, { state: 'idle', error: null })
    }
    const store = this.projectionStores.get(sessionId)
    if (store?.availability().state === 'loading') store.markUnavailable('opening-absent')
    read.controller.abort()
    this.notifier.markDirty()
  }

  // ---- List API ----

  /**
   * Ensure archived Sessions are present in the client baseline.
   * @returns completion of the pull that includes archived rows.
   */
  ensureArchivedList(): Promise<void> {
    if (this.archivedBaseline) return Promise.resolve()
    return this.refreshList(true)
  }

  /**
   * Full refresh via session.list (single-flight within one Host generation).
   * @param includeArchived - whether the pull must also include archived rows.
   * @returns completion of the refresh.
   */
  refreshList(includeArchived = false): Promise<void> {
    if (includeArchived && this.listInflight !== null) return this.listInflight.then(() => this.refreshList(true))
    if (this.listInflight !== null) return this.listInflight
    this.listState = 'loading'
    this.listError = null
    const established = this.summaries
    const mutations: SessionListMutation[] = []
    this.listMutations = mutations
    this.notifier.markDirty()
    this.listInflight = (async () => {
      try {
        const result = await this.remote.session.list(includeArchived ? { includeArchived: true } : {})
        if (this.listMutations !== mutations) return
        if (result.ok) {
          const baseline: SessionSummary[] = this.listPhase === 'pending'
            ? [...result.value.items]
            : mergeOrderedBaseline(established, result.value.items, summary => summary.sessionId)
          // A removal supersedes running observed in the pull, including after re-addition.
          const removedSincePull = new Set<SessionId>()
          for (const mutation of mutations) {
            if (mutation.kind === 'remove') removedSincePull.add(mutation.sessionId)
          }
          for (const s of baseline) {
            if (s.running && !removedSincePull.has(s.sessionId)) this.engagedSessions.add(s.sessionId)
          }
          const summaries = mutations.reduce(applyMutation, baseline)
          this.summaries = summaries
          // A full list can remove identities without a removal frame.
          const retained = this.retainedIds(summaries)
          for (const sessionId of this.engagedSessions) this.pruneEngagement(sessionId, retained)
          this.listState = 'idle'
          this.archivedBaseline = includeArchived
          this.listPhase = 'ready'

          // Resident Sessions and list rows share one display blank, reconciled with the metadata projection.
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId)
            if (session === undefined) continue
            session.handleRemoved(false)
            session.handleBlank(this.effectiveBlank(s))
            session.handleRunning(s.running)
          }
          // Land each row's projection block in the per-session value store
          // (cold titles surface without opening the session). A list block is
          // partial — only the keys its source holds — so an absent key never
          // clears; how the present keys merge depends on the block's kind.
          for (const s of result.value.items) {
            if (s.projections !== undefined) this.applyListBlock(s.sessionId, s.projections)
          }
          this.titlePresentationFallbacks.clear()
        } else {
          this.listState = 'error'
          this.listError = result.error
        }
      } catch (error) {
        if (!isRemoteFailure(error)) throw error
        if (this.listMutations !== mutations) return
        this.listState = 'error'
        this.listError = error
      } finally {
        if (this.listMutations === mutations) {
          this.listMutations = null
          this.listInflight = null
          this.notifier.markDirty()
        }
      }
    })()
    return this.listInflight
  }

  /**
   * Search visible session message content without adding transient query
   * state to the list snapshot.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @returns the Host result or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    const result = await this.remote.session.search({ query }, signal)
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        items: [...result.value.items],
        hasMore: result.value.hasMore,
      },
    }
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the create result, naming the Session the Host created or reused.
  */
  async create(
    opts: {
      workspaceId?: WorkspaceId
      cwd?: string
      sessionId?: SessionId
      agentPreset?: string
    } = {},
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const shared = {
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
      ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
    }
    const payload = opts.workspaceId !== undefined
      ? { workspaceId: opts.workspaceId, ...shared }
      : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared }
    const result = await this.remote.session.create(payload)
    if (result.ok) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: result.value.sessionId, updatedAt: Date.now(), running: false, blank: true,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      } })
    } else {
      const publishedSessionId = workspaceAttachSessionId(result.error)
      // Publication precedes attachment. The error's id is a real Session,
      // so expose it immediately as Ungrouped while the caller keeps the
      // prompt buffer and decides whether to retry attachment.
      if (publishedSessionId !== undefined) {
        this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
          sessionId: publishedSessionId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
        } })
      }
    }
    return result
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create).
   * Blankness starts provisionally true so the authoritative Host summary can
   * preserve it or lower it after an exact cut before the first `turn/start`;
   * only a `side` child records its source, as `parentSessionId`. A child published before Workspace
   * attachment fails is also reconciled into the list.
   * @param opts - source session, optional exact inclusive boundary seq, permission to start migration, and child origin.
   * @returns the fork result (the child session id).
   */
  async fork(
    opts: { sessionId: SessionId; atSeq?: SessionSeq; allowMigration?: boolean; origin?: 'side' },
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const source = this.summaries.find(s => s.sessionId === opts.sessionId)
    const result = await this.remote.session.fork({
      sessionId: opts.sessionId,
      ...opts.atSeq === undefined ? {} : { atSeq: opts.atSeq },
      ...opts.allowMigration === undefined ? {} : { allowMigration: opts.allowMigration },
      ...opts.origin === undefined ? {} : { origin: opts.origin },
    })
    const childId = result.ok
      ? result.value.sessionId
      : workspaceAttachSessionId(result.error)
    if (childId !== undefined) {
      this.recordMutation({ kind: 'placeholder', summary: { agentAvailable: true,
        sessionId: childId, updatedAt: Date.now(), running: false, blank: true,
        ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
        ...(opts.origin === 'side' ? { origin: opts.origin, parentSessionId: opts.sessionId } : {}),
      } })
    }
    return result
  }

  /**
   * Submit a revision without changing catalog or selection identity.
   * @param request - same-session prompt revision.
   * @returns durable admission receipt or the Host refusal.
   */
  editLastMessage(request: SessionEditLastMessageRequest): Promise<RemoteResult<{ accepted: true }>> {
    return this.remote.session.editLastMessage(request)
  }

  /**
   * Rename a Session and update its title projection without opening its history.
   * @param sessionId - Session to rename.
   * @param title - raw title text for Host normalization.
   * @returns the accepted title and event position, or the Remote failure.
   */
  async rename(sessionId: SessionId, title: string): Promise<RemoteResult<SessionRenameValue>> {
    const result = await this.remote.session.rename({ sessionId, title })
    if (result.ok) {
      this.projectionStore(sessionId).apply('title', result.value.title, SessionSeq(result.value.seq))
    }
    return result
  }

  /**
   * Merge a Host summary, replacing live state and filling missing metadata.
   * Local create/fork placeholders only fill metadata on an existing row.
   */
  private mergeSummary(summary: SessionSummary, frame: boolean): void {
    this.recordMutation({ kind: 'upsert', summary }, frame)
  }

  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(mutation: SessionListMutation, frame = false): void {
    if (this.disposed) return
    this.listMutations?.push(mutation)
    this.summaries = applyMutation(this.summaries, mutation)
    if (frame) this.notifier.markFrameDirty()
    else this.notifier.markDirty()
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh()
    return this.listSnapshotCache
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values()
  }

  // ---- Live control and Host-event sinks ----

  /**
   * Apply a complete control baseline or one later per-event projection frame.
   * @param frame - baseline or live per-event projection change from Session Controller.
   */
  handleControlFrame(frame: SessionControlFrame): void {
    if (frame.type === 'baseline') {
      this.replaceControlBaseline(frame.value)
      return
    }
    if (frame.type === 'active-work') {
      const prev = this.activeWork.get(frame.sessionId)
      if (prev !== undefined && prev.runningSubagents === frame.runningSubagents && prev.runningJobs === frame.runningJobs) return
      this.activeWork.set(frame.sessionId, {
        runningSubagents: frame.runningSubagents,
        runningJobs: frame.runningJobs,
      })
      this.notifier.markFrameDirty()
      return
    }
    // Each live control frame is its own task, so microtask batching would rebuild the whole list once per frame received.
    const store = this.projectionStore(frame.sessionId)
    const seq = SessionSeq(frame.seq)
    let changed = false
    for (const change of frame.changes) changed = store.apply(change.key, change.val, seq) || changed
    if (changed) this.notifier.markFrameDirty()
  }

  private replaceControlBaseline(baseline: SessionControlBaseline): void {
    const previousSize = this.projectionStores.size
    let changed = false
    const nextWork = baseline.activeWork ?? {}
    if (this.replaceActiveWorkBaseline(nextWork)) changed = true
    this.hasActiveWorkBaseline = true
    for (const [sessionId, block] of Object.entries(baseline.projections)) {
      if (this.titlePresentationFallbacks.delete(sessionId as SessionId)) changed = true
      const store = this.projectionStore(sessionId as SessionId)
      const asOfSeq = sessionSeqCursor(block.asOfSeq)
      // A control block carries summary keys only, so it is not a whole-log
      // cut; the per-key seq rule keeps a replayed or older baseline from
      // regressing a newer value.
      if (store.applySummary({ ...block, asOfSeq })) changed = true
    }
    if (changed || this.projectionStores.size !== previousSize) this.notifier.markDirty()
  }

  private replaceActiveWorkBaseline(nextWork: Readonly<Record<SessionId, SessionActiveWork>>): boolean {
    const nextEntries = Object.entries(nextWork) as [SessionId, SessionActiveWork][]
    let changed = nextEntries.length !== this.activeWork.size
    if (!changed) {
      for (const [id, work] of nextEntries) {
        const prev = this.activeWork.get(id)
        if (prev === undefined || prev.runningSubagents !== work.runningSubagents || prev.runningJobs !== work.runningJobs) {
          changed = true
          break
        }
      }
    }
    if (!changed) return false
    this.activeWork.clear()
    for (const [id, work] of nextEntries) this.activeWork.set(id, work)
    return true
  }

  /**
   * Apply one Session-list addition forwarded through `ctx.remote.$on`.
   * @param summary - current Host summary for the added Session.
   */
  handleSessionAdded(summary: SessionSummary): void {
    // Each live Host-pushed event is its own task; coalesce bursty subagent/list arrivals to one frame.
    this.mergeSummary(summary, true)
    if (!this.disposed && summary.running) this.engagedSessions.add(summary.sessionId)
    const session = this.sessions.get(summary.sessionId)
    session?.handleRemoved(false)
    session?.handleBlank(this.effectiveBlank(summary))
    if (summary.projections !== undefined) this.applyListBlock(summary.sessionId, summary.projections)
  }

  /**
   * Merge one list-surface projection block by the sequence space it declares.
   * A `sequenced` block came from the Host's live registry for an attached
   * Session, so each key lands under higher-seq-wins against that Session's
   * baselines and frames. A `cached` block was viewed from the persisted
   * checkpoint by a header-only listing: its watermark is not comparable with
   * this connection's seqs, so it only fills keys no sequenced row holds.
   */
  private applyListBlock(sessionId: SessionId, block: SessionProjectionHints): void {
    const store = this.projectionStore(sessionId)
    switch (block.kind) {
      case 'sequenced': {
        const seq = sessionSeqCursor(block.asOfSeq)
        for (const [key, value] of Object.entries(block.values)) store.apply(key, value, seq)
        return
      }
      case 'cached':
        store.applyCached(block.values)
        return
      default:
        assertNever(block.kind, 'session list projection block kind')
    }
  }

  /**
   * Apply one Session removal forwarded through `ctx.remote.$on`.
   * @param sessionId - removed Session identity.
   */
  handleSessionRemoved(sessionId: SessionId): void {
    this.titlePresentationFallbacks.delete(sessionId)
    const durableSubagent = this.subagentAddress(sessionId) !== undefined
      || this.summaries.some(summary => summary.sessionId === sessionId && summary.origin === 'subagent')
    this.recordMutation(durableSubagent
      ? { kind: 'status', sessionId, running: false, agentAvailable: false }
      : { kind: 'remove', sessionId }, true)
    if (durableSubagent) this.sessions.get(sessionId)?.handleRunning(false)
    else this.sessions.get(sessionId)?.handleRemoved(true)
    const catalog = this.projectionStores.get(sessionId)?.values().subagentCatalog
    if (!durableSubagent && (catalog === undefined || catalog.length === 0)) {
      this.projectionStores.delete(sessionId)
    }
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries))
    this.cancelProjectionRead(sessionId)
    this.projectionLoads.delete(sessionId)
    this.projectionPages.drop(sessionId)
    this.pagedValueCache.delete(sessionId)
  }

  /**
   * Apply one live Agent running-state change.
   * @param sessionId - Session whose Agent state changed.
   * @param running - current Agent running state.
   */
  handleSessionStatus(sessionId: SessionId, running: boolean): void {
    if (!this.disposed && running) this.engagedSessions.add(sessionId)
    this.recordMutation({ kind: 'status', sessionId, running, agentAvailable: true }, true)
    this.sessions.get(sessionId)?.handleRunning(running)
  }

  /**
   * Advance Session-list activity from one user-authored durable message.
   * @param sessionId - Session whose activity changed.
   * @param updatedAt - durable message timestamp.
   */
  handleSessionActivity(sessionId: SessionId, updatedAt: number): void {
    this.recordMutation({ kind: 'activity', sessionId, updatedAt }, true)
  }

  /**
   * Surface one live Agent failure on an already-materialized Session.
   * @param sessionId - Session whose Agent failed.
   * @param message - caller-visible failure description.
   */
  handleSessionError(sessionId: SessionId, message: string): void {
    this.sessions.get(sessionId)?.handleAgentError(message)
  }

  /**
   * Repair one re-established Host-event generation with queryable baselines.
   * Starts the next projection generation: old cuts, readiness, and in-flight
   * reads are discarded, and the reads the previous generation had wanted are
   * requested again. Opened Session follow streams resume independently
   * through API Gateway.
   */
  handleConnected(): void {
    this.hostGeneration += 1
    this.projectionPages.clear()
    this.pagedValueCache.clear()
    this.pageInflight.clear()
    const requested = [...this.projectionLoads.keys()]
    this.captureTitlePresentationFallbacks()
    for (const store of this.projectionStores.values()) store.clear()
    this.activeWork.clear()
    this.hasActiveWorkBaseline = false
    this.listMutations = null
    this.listInflight = null
    void this.refreshList()
    const parents = new Set(requested)
    for (const id of this.sessions.keys()) {
      const address = this.addresses.get(id)
      if (address !== undefined) parents.add(address.parentSessionId)
    }
    for (const { controller } of this.projectionInflight.values()) controller.abort()
    this.projectionInflight.clear()
    this.projectionLoads.clear()
    for (const parentSessionId of parents) void this.refreshProjections(parentSessionId)
    // Follow streams whose carrier retry budget exhausted during downtime settled in
    // `openState === 'error'`; reopen them automatically once the Host reconnects.
    for (const session of this.sessions.values()) {
      if (session.getSnapshot().openState === 'error') {
        void session.open().catch((error: unknown) => {
          console.error('[session-controller] reconnect reopen failed:', error)
        })
      }
    }
  }

  /** Retain current titles as display text while the replacement generation is unresolved. */
  private captureTitlePresentationFallbacks(): void {
    const next = new Map<SessionId, string>()
    for (const summary of this.summaries) {
      const projected = this.projectionStores.get(summary.sessionId)?.values().title
      const title = projected !== undefined
        ? projected
        : this.titlePresentationFallbacks.get(summary.sessionId)
      if (typeof title === 'string' && title !== '') next.set(summary.sessionId, title)
    }
    this.titlePresentationFallbacks.clear()
    for (const [sessionId, title] of next) this.titlePresentationFallbacks.set(sessionId, title)
  }

  private buildListSnapshot(previousProjections: SessionListSnapshot['projectionsBySession']): SessionListSnapshot {
    this.refreshLineageOrder()
    const items = this.lineageOrder.map(({ index, depth }) => {
      const summary = this.summaries[index] as SessionSummary
      const projectionValues = this.projectionStores.get(summary.sessionId)?.values()
      const blank = this.effectiveBlank(summary)
      const fallbackTitle = this.titlePresentationFallbacks.get(summary.sessionId)
      const work = this.activeWork.get(summary.sessionId)
      const cached = this.entryCache.get(summary.sessionId)
      if (cached?.summary === summary && cached.values === projectionValues
        && cached.blank === blank && cached.fallbackTitle === fallbackTitle
        && cached.activeWork === work && cached.entry.depth === depth) {
        return cached.entry
      }
      const projectedTitle = projectionValues?.title
      const title = projectedTitle !== undefined
        ? projectedTitle
        : fallbackTitle
      const metadata = projectionValues?.sessionListMetadata
      const { agentAvailable: _agentAvailable, ...row } = summary
      const runningSubagents = work !== undefined
        ? work.runningSubagents
        : this.hasActiveWorkBaseline
          ? 0
          : summary.runningSubagents
      const runningJobs = work !== undefined
        ? work.runningJobs
        : this.hasActiveWorkBaseline
          ? 0
          : summary.runningJobs
      const next: SessionListEntry = {
        ...row,
        depth,
        // Cached list hints can precede a history opening or control update.
        blank: blank && metadata?.blank !== false,
        updatedAt: Math.max(summary.updatedAt, metadata?.lastPromptAt ?? 0),
        ...(runningSubagents === undefined ? {} : { runningSubagents }),
        ...(runningJobs === undefined ? {} : { runningJobs }),
        ...(typeof title === 'string' && title !== '' ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      }
      const prev = cached?.entry
      const entry = prev !== undefined && prev.updatedAt === next.updatedAt && prev.running === next.running
        && prev.runningSubagents === next.runningSubagents && prev.runningJobs === next.runningJobs
        && prev.blank === next.blank && prev.parentSessionId === next.parentSessionId && prev.cwd === next.cwd
        && prev.origin === next.origin && prev.title === next.title && prev.depth === next.depth
        && prev.formatStatus === next.formatStatus
        && prev.projectionValues === next.projectionValues
        ? prev : next
      this.entryCache.set(summary.sessionId, { summary, values: projectionValues, blank, fallbackTitle, activeWork: work, entry })
      return entry
    })
    const itemIds = new Set(items.map(entry => entry.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    const projectionEntries = [...this.projectionStores].map(([sessionId, store]): [SessionId, SessionProjectionSnapshot] => {
      const values = this.pagedValues(sessionId, store.values())
      const unread = this.unreadCounts(sessionId)
      const load = this.projectionLoads.get(sessionId)
      const state = load?.state ?? 'idle'
      const error = load?.error ?? null
      // The store keeps one availability value per generation until it
      // transitions, so identity comparison also keeps the snapshot identity.
      const availability = store.availability()
      const previous = previousProjections[sessionId]
      return [sessionId, previous !== undefined && previous.values === values && previous.state === state
        && previous.error === error && previous.availability === availability && sameUnread(previous.unread, unread)
        ? previous
        : { values, state, error, availability, ...unread === undefined ? {} : { unread } }]
    })
    const projectionsBySession = Object.fromEntries(projectionEntries)
    return {
      items: this.itemsCache,
      state: this.listState,
      phase: this.listPhase,
      error: this.listError,
      projectionsBySession: shallowEqual(previousProjections, projectionsBySession)
        ? previousProjections
        : projectionsBySession,
    }
  }

  /** Host order, membership and parent links determine lineage independently of live projection values. */
  private refreshLineageOrder(): void {
    if (this.lineageSummaries === this.summaries) return
    const changed = this.lineageSummaries.length !== this.summaries.length
      || this.summaries.some((summary, index) => {
        const previous = this.lineageSummaries[index] as SessionSummary
        return previous.sessionId !== summary.sessionId || previous.parentSessionId !== summary.parentSessionId
      })
    this.lineageSummaries = this.summaries
    if (!changed) return
    const indexes = new Map(this.summaries.map((summary, index) => [summary.sessionId, index]))
    this.lineageOrder = flattenLineage(this.summaries).map(entry => ({
      index: indexes.get(entry.sessionId) as number,
      depth: entry.depth,
    }))
  }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(summaries: readonly SessionSummary[], mutation: SessionListMutation): SessionSummary[] {
  switch (mutation.kind) {
    case 'upsert':
    case 'placeholder': {
      const existing = summaries.find(summary => summary.sessionId === mutation.summary.sessionId)
      if (existing === undefined) return [mutation.summary, ...summaries]
      const filled: SessionSummary = {
        ...existing,
        // Blank only lowers: a stale true (session-added racing the local
        // first send) never re-hides an already-surfaced session.
        blank: existing.blank && mutation.summary.blank,
        ...(mutation.kind === 'upsert' ? {
          agentAvailable: mutation.summary.agentAvailable,
          running: mutation.summary.running,
          ...(mutation.summary.formatStatus === undefined ? {} : { formatStatus: mutation.summary.formatStatus }),
        } : {}),
        ...(existing.cwd === undefined && mutation.summary.cwd !== undefined ? { cwd: mutation.summary.cwd } : {}),
        ...(existing.parentSessionId === undefined && mutation.summary.parentSessionId !== undefined
          ? { parentSessionId: mutation.summary.parentSessionId } : {}),
        ...(existing.origin === undefined && mutation.summary.origin !== undefined
          ? { origin: mutation.summary.origin } : {}),
      }
      if (filled.cwd === existing.cwd && filled.parentSessionId === existing.parentSessionId
        && filled.origin === existing.origin && filled.blank === existing.blank
        && filled.agentAvailable === existing.agentAvailable && filled.running === existing.running
        && filled.formatStatus === existing.formatStatus
      ) return [...summaries]
      return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? filled : summary)
    }
    case 'remove':
      return summaries.filter(summary => summary.sessionId !== mutation.sessionId)
    case 'status':
      // Running converts display state; it does not establish durable history.
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && (summary.running !== mutation.running
          || summary.agentAvailable !== mutation.agentAvailable || (mutation.running && summary.blank))
        ? { ...summary, running: mutation.running, agentAvailable: mutation.agentAvailable, blank: summary.blank && !mutation.running }
        : summary)
    case 'activity':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && mutation.updatedAt > summary.updatedAt
        ? { ...summary, updatedAt: mutation.updatedAt }
        : summary)
    case 'engaged':
      return summaries.map(summary => summary.sessionId === mutation.sessionId && summary.blank
        ? { ...summary, blank: false }
        : summary)
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RemoteFailure): SessionId | undefined {
  return error.code === 'session/workspace-attach-failed' ? error.details.sessionId : undefined
}

/** Whether two unread-count records are equal. */
function sameUnread(left: Readonly<Record<string, number>> | undefined, right: Readonly<Record<string, number>> | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key])
}
