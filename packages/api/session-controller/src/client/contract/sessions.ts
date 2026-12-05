/**
 * The outward sessions-service face — what `ctx.sessions` exposes to feature
 * packages. Transport entry points and implementation internals stay on
 * the concrete class. Widening this interface is the
 * explicit act of widening what features may do to the sessions domain.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentContext } from '../scope.ts'
import type { SessionSearchResultItem } from '../sessions/manager.ts'
import type { SessionBinding, SessionListState } from '../sessions/service.ts'
import type { SessionFace } from './session.ts'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionReferenceSource, SessionRetainFacet } from '../index.ts'
import type { SessionEditLastMessageRequest } from '../../types.ts'

export type { AgentContext } from '../scope.ts'

/** Known Session identity or durable direct-parent subagent address; an address owns no lifetime. */
export type SessionTarget = SessionId | SubagentAddress

/** One independent use of an exact Client generation, without Host Agent ownership. */
export interface SessionReference extends Disposable {
  readonly sessionId: SessionId
  /** Shared binding; access fails after reference release or generation disposal. */
  readonly binding: SessionBinding
  /** This reference's cancellable wait for the shared initial `Session.open()` attempt to settle. */
  readonly ready: Promise<SessionBinding>
  /** Release once; the final reference starts local scope and history teardown. */
  release(): void
}

/** Consumer identity, retained facets, and optional cancellation of one acquisition waiter. */
export interface SessionRetainOptions {
  readonly source: SessionReferenceSource
  /**
   * Whether this reference keeps the Session's own event connection and the event window it keeps current, so a
   * return shows the data at once. Defaults to `true`; `false` keeps only the Session object and its local state,
   * such as the composer draft. This is not the page's transport connection.
   */
  readonly connection?: boolean | undefined
  /**
   * Owner-declared facets this reference keeps computing over the Session's data; an absent key is not computed.
   * The set is fixed for the reference's lifetime.
   */
  readonly facets?: Readonly<Partial<Record<SessionRetainFacet, true>>> | undefined
  readonly signal?: AbortSignal | undefined
  /**
   * Start the shared history opening for an identity the catalog has not
   * confirmed yet (startup restore). The caller owns reconciliation: release
   * the reference when the arriving catalog disproves the identity. Omitted,
   * an unknown identity throws.
   */
  readonly allowUnknown?: boolean
}

/** Local ownership counts, independent of catalog membership and never persisted. */
export interface SessionRetainInfo {
  readonly referenceCount: number
  /** Positive source counts only; a source without references is absent. */
  readonly retainedBy: Readonly<Partial<Record<SessionReferenceSource, number>>>
  /**
   * Positive counts of references retaining each facet; absent while no reference retains any facet.
   * Owners read their facet here, for example `(info.retainedFacets?.conversation ?? 0) > 0`.
   */
  readonly retainedFacets?: Readonly<Partial<Record<SessionRetainFacet, number>>>
  /** Positive count of references keeping the event connection; absent while none does. */
  readonly connectionCount?: number
}

/** The sessions-service face injected as `ctx.sessions`. */
export interface ISessions {
  /** Host catalog and local reference-source counts; navigation belongs to view owners. */
  readonly list: ObservableSnapshot<SessionListState>
  /**
   * Retain an exact Client generation and start its shared initial history opening.
   * @param target - known identity or durable direct-parent address.
   * @param options - required consumer source, optional independent waiter cancellation, and
   *   optional provisional acceptance of a catalog-unconfirmed identity.
   * @returns an owned reference immediately; await `reference.ready` when the initial open attempt must settle first.
   */
  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference
  /**
   * Hold one reference through callback settlement, including synchronous and asynchronous failures.
   * @param target - Session to acquire.
   * @param options - source and acquisition cancellation.
   * @param operation - callback using the reference only until its returned value or Promise settles.
   * @returns the callback result after release; acquisition and callback failures propagate unchanged.
   */
  using<T>(target: SessionTarget, options: SessionRetainOptions, operation: (reference: SessionReference) => T | Promise<T>): Promise<T>
  /**
   * Observe local reference counts without retaining, creating a scope, or opening history.
   * The returned source keeps stable identity across same-id generations and remains allocated
   * until the Client root is disposed, even after its final subscriber leaves.
   * @param id - explicit Session identity; Host existence is not implied.
   * @returns a stable read-only source across same-id generations, with zero counts when none is live.
   */
  retainInfo(id: SessionId): ObservableSnapshot<SessionRetainInfo>
  /**
   * The `session.search` result bound the wire schema fixes, exposed to
   * presentation as injected data. Not per-connection state: every transport
   * (fixture included) reports the same number.
   */
  readonly searchResultLimit: number
  /**
   * Create a Session for a new conversation on the Host. The Host reuses the
   * named blank Session while it is reusable and otherwise creates another; the
   * Session runs the named preset, or the Host default when none is named.
   * @param opts - target workspace or directory, an optional blank Session to reuse, and an optional Agent preset.
   * @returns the catalogued identity the Host created or reused; retain it before borrowing its binding.
   */
  create(opts?: {
    workspaceId?: WorkspaceId
    cwd?: string
    sessionId?: SessionId
    agentPreset?: string
  }): Promise<SessionId>
  /**
   * Resolve an already discovered direct-parent address without opening it.
   * @param id - possible addressed child id.
   * @returns a retained, catalog-derived, or unknown-mode listed address, without retaining a new selection or scope.
   */
  subagentAddress(id: SessionId): SubagentAddress | undefined

  /**
   * Request exact whole-log projections for one Session without starting
   * migration. Statistics and Context surfaces call this on an explicit user
   * action that needs whole-session values; it is not mounted behavior. A
   * generation that is already exact (a cache-hit opening baseline, a control
   * baseline, or a completed read), a Session already read in this Host
   * generation, and a terminal access refusal are satisfied without another
   * read. A pending request belongs to the current Host generation and stops
   * when its Session leaves the view.
   * @param sessionId - Session whose exact projections are requested.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId): Promise<void>

  /**
   * Read the next older page of a paged projection key (one whose payloads
   * carry only its newest items) and merge it under the pushed window in
   * `projectionsBySession`. Reads of one key are single-flight; a page from a
   * superseded Host generation is discarded.
   * @param sessionId - Session owning the key.
   * @param key - paged projection key, such as `subagentCatalog`.
   * @param limit - items to read, from 1 through 500.
   * @returns completion of the current or newly started read; a failed read rejects.
   */
  loadProjectionPage(sessionId: SessionId, key: string, limit: number): Promise<void>

  /**
   * Refresh the Host-authoritative Session list.
   * @returns completion of the current or newly started Session-list refresh.
   */
  refresh(): Promise<void>
  /**
   * Load archived Sessions on demand; the default baseline omits them so a
   * boot pull never scans archived logs.
   * @returns completion of the pull that first includes archived rows.
   */
  refreshArchived(): Promise<void>
  /**
   * Search the Host's visible message-content index. Results stay
   * request-local; the list snapshot remains the metadata authority.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for a superseded search.
   * @returns bounded results, or a business/transport error.
   */
  search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>>
  /**
   * Fork a session from an exact inclusive prefix of the source; on
   * resolution the child is catalogued and can be explicitly retained.
   * @param opts - source session id, the optional exact inclusive boundary
   *   seq (a real event seq the caller already knows; a cut inside an open
   *   turn is balanced Host-side with synthetic closers, and omission selects
   *   the latest completed-turn prefix), and whether to increment an
   *   inherited durable title, skipping numbers Host-listed titles already use,
   *   before resolving. `onCreated` observes the catalogued child before that optional rename,
   *   including a child published before Workspace attachment failed.
   * @returns the child session id.
   * @throws when the fork fails, or when a requested child-title rename fails after creation.
   */
  fork(opts: {
    sessionId: SessionId
    atSeq?: number
    increaseTitle?: boolean
    onCreated?: (childId: SessionId) => void
    /** False refuses source migration; omission preserves the Host default. */
    allowMigration?: boolean
    /** `side` records the child as a side conversation; omission creates an ordinary Session. */
    origin?: 'side'
  }): Promise<SessionId>
  /**
   * Replace the latest text prompt and regenerate in the same Session.
   * @param request - existing Session, current prompt, text, and stable submission identity.
   * @returns completion of admission; the original Session remains selected.
   */
  editLastMessage(request: SessionEditLastMessageRequest): Promise<void>
  /**
   * Borrow an already-retained Agent-scoped Context without extending its lifetime.
   * @param id - session id.
   * @returns the live scoped Context, or undefined without a retained generation.
   */
  scope(id: SessionId): AgentContext | undefined
  /**
   * Read the Agent scope tag off a context (service-method boundary: fetch
   * bundles must reach scope resolution through ctx.sessions).
   * @param ctx - any client context.
   * @returns the session id, or undefined on root contexts.
   */
  scopeOf(ctx: Context): SessionId | undefined
  /**
   * Resolve the session face behind an Agent-scoped context.
   * @param ctx - an Agent-scoped context.
   * @returns the matching live Session, or undefined for an untagged, foreign, or ended generation.
   */
  sessionOf(ctx: Context): SessionFace | undefined
  /**
   * Borrow an already-retained Session binding without extending its lifetime.
   * @param id - session id.
   * @returns the live binding, or undefined without a retained generation.
   */
  binding(id: SessionId): SessionBinding | undefined
}
