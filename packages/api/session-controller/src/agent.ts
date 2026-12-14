/** Agent activation, composition, and initial model route owned by API Session. */

import type {} from '@deepseek-ai/dsh-fs'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-jobs'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { SESSION_WINDOW_FIRST_EVENTS } from './history.ts'

/** The parts of a Session observation a resume reads: its header and projection values. */
type ResumeObservation = Pick<SessionObservation, 'header' | 'projections'>

/** Cold Session identity absent from persistence. */
export class ApiSessionNotFound extends Error {}

/** Session identity whose lifecycle belongs to subagent routing. */
export class ApiSessionSubagentOwnership extends Error {
  /** @param sessionId - identity reserved to subagent routing. */
  constructor(readonly sessionId: SessionId) {
    super(`session "${sessionId}" is a subagent session; use subagent delivery`)
  }
}

/** Explicit-id creation attempted to adopt a Session under another cwd. */
export class ApiSessionCwdConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedCwd: string,
    readonly existingCwd: string | undefined,
  ) {
    super(
      existingCwd === undefined
        ? `session "${sessionId}" records no cwd and cannot be adopted for "${requestedCwd}"`
        : `session "${sessionId}" belongs to "${existingCwd}", not "${requestedCwd}"`,
    )
  }
}

/** Reuse of a Session named an Agent preset while the deployment composes no preset roster. */
export class ApiSessionPresetConflict extends Error {
  constructor(
    readonly sessionId: SessionId,
    readonly requestedPreset: string,
  ) {
    super(`the deployment composes no agent preset roster, so session "${sessionId}" cannot run preset "${requestedPreset}"`)
  }
}

/** A blank Session chosen for reuse started a turn before this Host acquired its writer. */
class ApiSessionStartedSinceObserved extends Error {}

/** Placement and Agent preset for one Session created for a new conversation. */
export interface ApiSessionCreateRequest {
  /** Blank Session to reuse, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Directory the Session owns. */
  readonly cwd: string
  /** Preset the Session runs; the configured default when omitted. */
  readonly agentPreset?: string
  /**
   * Placement rule the caller owns, such as Workspace membership and archive state.
   * @param sessionId - existing Session named by the request.
   * @returns whether that Session may be reused.
   */
  readonly reusable: (sessionId: SessionId) => boolean
}

/** The Session one creation request created or reused. */
export interface ApiSessionCreated {
  /** Live Agent of the Session. */
  readonly agent: Agent
  /** Preset the Session ran when the request finished, before a later request for the same identity; absent without a roster. */
  readonly agentPreset: string | undefined
}

/** Resolved preset and pre-publication Agent setup for one create or resume. */
interface ApiSessionComposition {
  readonly agentPreset?: string
  readonly setup: AgentSetup
}

/** Failures produced while resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentError = RemoteError<'session/not-found' | 'session/agent-busy' | 'session/writer-held' | 'gateway/internal'>

/** Result of resolving one ordinary Session identity to its live Agent. */
export type ApiSessionAgentResult =
  | { readonly agent: Agent }
  | { readonly error: ApiSessionAgentError }

/**
 * Whether a live Agent is a delegated child of one live parent Agent, read from
 * the child's durable Session header (the core registry keeps no runtime owner).
 * @param candidate - live Agent tested as the child.
 * @param parent - live Agent tested as its parent.
 * @returns true when the candidate is a subagent Session created under the parent.
 */
function isSubagentChildOf(candidate: Agent, parent: Agent): boolean {
  return candidate.session.header.origin === 'subagent' && candidate.session.header.parentSession === parent.id
}

/**
 * Test whether generic Session routing must leave an identity to subagent routing.
 * @param session - Attached or live Session whose origin is tested.
 * @returns whether subagent routing owns the Session identity.
 */
export function hasApiSessionSubagentOwner(session: Pick<Session, 'header'>): boolean {
  return session.header.origin === 'subagent'
}

/**
 * Build the stable caller-facing subagent ownership rejection.
 * @param sessionId - Session identity owned by subagent routing.
 * @returns a stable Session-domain failure.
 */
export function apiSessionSubagentOwnershipError(sessionId: SessionId): ApiSessionAgentError {
  return new RemoteError(
    'session/agent-busy',
    `session "${sessionId}" is owned by subagent routing`,
    { reason: 'use subagent delivery for this child session' },
  )
}

/** Owns every operation that may create, resume, or configure a Web Agent. */
export class ApiSessionAgentController {
  private readonly resumes = new Map<SessionId, Promise<Agent>>()
  private readonly claims = new Map<SessionId, Promise<void>>()
  private readonly imageAdmissionChains = new WeakMap<Agent, Promise<void>>()
  private readonly ownedHandles = new Map<SessionId, AgentHandle>()
  private readonly idleTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly idleEvictions = new Map<SessionId, Promise<void>>()
  private readonly followerCounts = new Map<SessionId, number>()
  private readonly residencyEvictions = new WeakSet<Session>()
  private readonly runtimeParents = new WeakMap<Agent, Agent>()
  private stopping = false

  /**
   * @param ctx - Host context carrying Agent, model, persistence, and Typert services.
   * @param idleSessionRetentionMs - milliseconds an owned idle Agent remains live; `0` disables eviction.
   * @param tailWindowLimit - maximum trailing events folded past a checkpoint cut before falling back to a full read.
   */
  constructor(
    private readonly ctx: Context,
    private readonly idleSessionRetentionMs = 0,
    private readonly tailWindowLimit = SESSION_WINDOW_FIRST_EVENTS,
  ) {
    this.ctx.on('agent/created', ({ agent }) => {
      for (const { agent: parent } of this.ownedHandles.values()) {
        if (!isSubagentChildOf(agent, parent)) continue
        this.runtimeParents.set(agent, parent)
        this.cancelIdleEviction(parent.id)
        break
      }
    })
    this.ctx.on('agent/status', ({ agent, status }) => {
      if (this.ownedHandles.get(agent.id)?.agent !== agent) return
      if (status === 'running') this.cancelIdleEviction(agent.id)
      else this.scheduleIdleEviction(agent)
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      const parent = this.runtimeParents.get(agent)
      if (parent !== undefined) this.scheduleIdleEviction(parent)
      this.cancelIdleEviction(agent.id)
      if (this.ownedHandles.get(agent.id)?.agent === agent) this.ownedHandles.delete(agent.id)
    })
    this.ctx.inject(['jobs'], (jobsCtx) => {
      jobsCtx.jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (event.type === 'output' || event.type === 'progress') return
        const ownerId = event.job.owner
        if (ownerId !== undefined) {
          const owner = this.ownedHandles.get(ownerId)?.agent
          if (owner !== undefined) this.scheduleIdleEviction(owner)
          return
        }
        for (const { agent } of this.ownedHandles.values()) this.scheduleIdleEviction(agent)
      })
    })
    this.ctx.effect(() => async () => {
      this.stopping = true
      for (const timer of this.idleTimers.values()) clearTimeout(timer)
      this.idleTimers.clear()
      await Promise.allSettled([...this.idleEvictions.values()])
      this.ownedHandles.clear()
      this.followerCounts.clear()
    }, 'api-session.idle-agent-residency')
  }

  /**
   * Configure Session and Agent lookups for Typert.
   */
  initialize(): void {
    const ctx = this.ctx
    ctx.typert.lookups.configure('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent
    })
    ctx.typert.lookups.configure('session', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.session
    })
    ctx.typert.contexts.configureHost('agent', async (sessionId: SessionId) => {
      const found = await this.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent.ctx
    })
  }

  /**
   * Resolve or resume one ordinary Session, deduplicating concurrent resumes.
   * @param sessionId - ordinary Session identity.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.resolve(sessionId)
  }

  /**
   * Resolve one ordinary Session from an already-retained exact observation.
   * @param observation - Host-owned observation whose preparation stays pinned through setup.
   * @returns the live Agent or a stable Session-domain failure.
   */
  async resolveObservedAgent(observation: SessionObservation): Promise<ApiSessionAgentResult> {
    return this.resolve(observation.header.id, observation)
  }

  private async resolve(
    sessionId: SessionId,
    observation?: SessionObservation,
  ): Promise<ApiSessionAgentResult> {
    await this.waitForIdleEviction(sessionId)
    const live = this.liveAgent(sessionId)
    if (live !== undefined) return live
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      return { error: apiSessionSubagentOwnershipError(sessionId) }
    }

    let resume = this.resumes.get(sessionId)
    if (resume === undefined) {
      resume = this.resume(sessionId, observation).finally(() => { this.resumes.delete(sessionId) })
      this.resumes.set(sessionId, resume)
    }
    try {
      const agent = await resume
      // A shared resume can publish an identity that subagent routing adopts
      // before every waiter observes it; apply the live ownership policy again.
      await this.waitForIdleEviction(sessionId)
      const published = this.liveAgent(sessionId)
      return published ?? { agent }
    } catch (error: unknown) {
      if (error instanceof ApiSessionNotFound) {
        return { error: new RemoteError('session/not-found', error.message, { sessionId }) }
      }
      if (error instanceof ApiSessionSubagentOwnership) {
        return { error: apiSessionSubagentOwnershipError(error.sessionId) }
      }
      const raced = this.liveAgent(sessionId)
      if (raced !== undefined) return raced
      const racedSession = this.ctx.sessions.get(sessionId)
      if (racedSession !== undefined && hasApiSessionSubagentOwner(racedSession)) {
        return { error: apiSessionSubagentOwnershipError(sessionId) }
      }
      if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        return { error: new RemoteError('session/writer-held', error.message, { sessionId }) }
      }
      return {
        error: new RemoteError(
          'gateway/internal',
          `resume failed for session "${sessionId}": ${String(error)}`,
          {},
        ),
      }
    }
  }

  /**
   * Create a Session for a new conversation, reusing the named blank Session
   * while it is still reusable. A reused Session runs the requested preset, or
   * the configured default when the request names none; the preset it recorded
   * is not resolved, and a change is logged as `agent-preset/selected` before
   * the Agent is published. A named Session that has started a turn, fails the
   * caller's placement rule, or is written by another owner stays unchanged,
   * and a new Session is created instead. Requests naming one identity run in
   * arrival order, including their preset resolution, and check the named
   * Session's directory and ownership before resolving the preset.
   * @param request - optional Session to reuse, directory, preset, and placement rule.
   * @returns the reused or created Session and the preset it ran when this request finished.
   * @throws ApiSessionCwdConflict when the named Session belongs to another directory.
   * @throws ApiSessionSubagentOwnership when subagent routing owns the named Session.
   * @throws RemoteError `agent-preset/no-default` when a preset is required but none was selected or configured,
   * or `agent-preset/not-found` or `agent-preset/invalid` for an unavailable preset.
   * @throws ApiSessionPresetConflict when no roster is composed and the request names a preset for a reused Session.
   */
  async createSession(request: ApiSessionCreateRequest): Promise<ApiSessionCreated> {
    const named = request.sessionId
    if (named === undefined) return this.created(await this.createMinted(request.cwd, await this.composeAgent(request.agentPreset)))
    return this.inOrder(named, async () => this.created(await this.claim(named, request)))
  }

  /**
   * Read the current Agent preset from the Session projection.
   * @param session - live Session whose projection state is available.
   * @returns the current preset, or undefined without a preset service or recorded selection.
   */
  presetForSession(session: Session): string | undefined {
    return this.ctx.get('agentPresets')?.presetForSession(session) ?? undefined
  }

  /**
   * Serialize image admission and model selection for one Agent.
   * @param agent - live Agent that owns the serialization chain.
   * @param operation - asynchronous operation admitted after prior work settles.
   * @returns the operation result or rejection.
   */
  serializeImageAdmission<Value>(agent: Agent, operation: () => Promise<Value>): Promise<Value> {
    const result = (this.imageAdmissionChains.get(agent) ?? Promise.resolve()).then(operation)
    this.imageAdmissionChains.set(agent, result.then(() => undefined, () => undefined))
    return result
  }

  /**
   * Resolve the preset id and pre-publication Agent setup for a create or resume.
   * @param presetId - requested preset or the configured default when omitted.
   * @returns the resolved preset identity and Agent setup callback.
   */
  async composeAgent(presetId: string | undefined): Promise<ApiSessionComposition> {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) {
      return { setup: (agentCtx) => { installModelSelection(agentCtx) } }
    }
    const resolvedId = (await presets.resolve(presetId)).id
    return {
      agentPreset: resolvedId,
      setup: async (agentCtx) => {
        installModelSelection(agentCtx)
        await presets.mount(agentCtx, resolvedId)
      },
    }
  }

  private liveAgent(sessionId: SessionId): ApiSessionAgentResult | undefined {
    const agent = this.ctx.agents.get(sessionId)
    if (agent === undefined) return undefined
    return hasApiSessionSubagentOwner(agent.session)
      ? { error: apiSessionSubagentOwnershipError(sessionId) }
      : { agent }
  }

  /**
   * Adopt a Session Controller-created Agent handle for bounded idle residency.
   * @param handle - exclusive teardown capability returned by Agent creation or resume.
   * @returns the handle's Agent.
   */
  adoptHandle(handle: AgentHandle): Agent {
    const { agent } = handle
    const existing = this.ownedHandles.get(agent.id)
    if (existing !== undefined && existing.agent !== agent) {
      throw new Error(`api-session: session "${agent.id}" already has another owned AgentHandle`)
    }
    this.ownedHandles.set(agent.id, handle)
    this.ctx.get('fileUploads')?.restoreResidencyReceipts(agent)
    for (const candidate of this.ctx.agents.list()) {
      if (candidate !== agent && isSubagentChildOf(candidate, agent)) {
        this.runtimeParents.set(candidate, agent)
      }
    }
    this.scheduleIdleEviction(agent)
    return agent
  }

  /**
   * Keep one addressed Agent resident until a history follower receives its opening frame.
   * @param sessionId - ordinary Session identity whose follower is opening.
   * @returns an idempotent release callback.
   */
  retainForFollower(sessionId: SessionId): () => void {
    this.followerCounts.set(sessionId, (this.followerCounts.get(sessionId) ?? 0) + 1)
    this.cancelIdleEviction(sessionId)
    let active = true
    return () => {
      if (!active) return
      active = false
      const remaining = (this.followerCounts.get(sessionId) ?? 1) - 1
      if (remaining > 0) this.followerCounts.set(sessionId, remaining)
      else this.followerCounts.delete(sessionId)
      const agent = this.ownedHandles.get(sessionId)?.agent
      if (agent !== undefined) this.scheduleIdleEviction(agent)
    }
  }

  /**
   * Test whether Session disposal is an internal residency transition rather than deletion.
   * @param session - Session delivered by `session/disposed`.
   * @returns whether list consumers must retain the durable row.
   */
  isResidencyEviction(session: Session): boolean {
    return this.residencyEvictions.has(session)
  }

  private cancelIdleEviction(sessionId: SessionId): void {
    const timer = this.idleTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.idleTimers.delete(sessionId)
  }

  /** Wait for a started teardown before any live fast path may return its Agent. */
  private async waitForIdleEviction(sessionId: SessionId): Promise<void> {
    const eviction = this.idleEvictions.get(sessionId)
    if (eviction === undefined) return
    try {
      await eviction
    } catch {
      // The timer-owned observer reports the failure. Callers re-evaluate the
      // registry after settlement instead of reusing the pre-teardown object.
    }
  }

  private hasActiveOwnedWork(agent: Agent): boolean {
    if ((this.followerCounts.get(agent.id) ?? 0) > 0) return true
    if (agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return true
    if (this.ctx.agents.list().some(candidate => isSubagentChildOf(candidate, agent))) return true
    const jobs = this.ctx.get('jobs')
    return jobs?.list(agent.id).some(job => job.status === 'running' || job.status === 'stopping') ?? false
  }

  private scheduleIdleEviction(agent: Agent): void {
    this.cancelIdleEviction(agent.id)
    if (this.stopping || this.idleSessionRetentionMs === 0 || this.hasActiveOwnedWork(agent)) return
    if (this.ownedHandles.get(agent.id)?.agent !== agent || this.idleEvictions.has(agent.id)) return
    const timer = setTimeout(() => {
      this.idleTimers.delete(agent.id)
      void this.evictIdleAgent(agent).catch((error: unknown) => {
        this.ctx.logger.warn(`api-session: idle session "${agent.id}" eviction failed: ${String(error)}`)
      })
    }, this.idleSessionRetentionMs)
    timer.unref()
    this.idleTimers.set(agent.id, timer)
  }

  private async evictIdleAgent(agent: Agent): Promise<void> {
    const owned = this.ownedHandles.get(agent.id)
    if (owned?.agent !== agent || this.idleEvictions.has(agent.id) || this.hasActiveOwnedWork(agent)) return
    const operation = (async () => {
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) return
      const participated = await this.ctx.sessions.flush(agent.session)
      if (!participated) return
      const persisted = await persistence.stat(agent.id)
      const fileUploads = this.ctx.get('fileUploads')
      if (persisted === undefined || this.hasActiveOwnedWork(agent)
        || fileUploads?.hasInFlightUpload(agent.session) === true) return
      if (this.ownedHandles.get(agent.id) !== owned
        || this.ctx.agents.get(agent.id) !== agent
        || this.ctx.sessions.get(agent.id) !== agent.session) return
      this.residencyEvictions.add(agent.session)
      fileUploads?.parkResidencyReceipts(agent.session)
      try {
        await owned.dispose()
      } catch (error: unknown) {
        if (this.ctx.sessions.get(agent.id) === agent.session) {
          this.residencyEvictions.delete(agent.session)
          fileUploads?.restoreResidencyReceipts(agent)
        }
        throw error
      }
    })().finally(() => {
      this.idleEvictions.delete(agent.id)
      if (!this.stopping && this.ctx.agents.get(agent.id) === agent) this.scheduleIdleEviction(agent)
    })
    this.idleEvictions.set(agent.id, operation)
    await operation
  }
  private async resume(sessionId: SessionId, supplied?: SessionObservation): Promise<Agent> {
    if (supplied !== undefined) return this.resumeObserved(sessionId, supplied)
    try {
      const checkpointed = await this.checkpointObservation(sessionId)
      if (checkpointed !== undefined) return await this.resumeObserved(sessionId, checkpointed)
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      return await this.resumeObserved(sessionId, observation)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new ApiSessionNotFound(`session "${sessionId}" not found`)
      }
      throw error
    }
  }

  /**
   * Read the header and agent preset of a stored Session without reading its complete log when a window-resume plan
   * exists and the stored log ends at or within a bounded tail past the checkpoint cut. Any trailing events after the
   * checkpoint are folded for `agent-preset/selected` without recomputing unrelated projection views; larger lags,
   * identity mismatches, or missing checkpoints fall back to the complete observation.
   * @param sessionId - the stored Session to resume.
   * @returns the header and checkpoint values, or `undefined`.
   */
  private async checkpointObservation(sessionId: SessionId): Promise<ResumeObservation | undefined> {
    const plan = this.ctx.get('sessionProjectionCache')?.windowResume(sessionId)
    if (plan === undefined) return undefined
    const metadata = await this.ctx.sessionQuery.observeSessionMetadata(sessionId, { projectionKeys: ['agentPreset'] })
    const projections = metadata.projections
    if (projections === undefined || !Object.hasOwn(projections.values, 'agentPreset')) return undefined
    const tail = await this.ctx.sessionQuery.readWindow(sessionId, { maxEvents: 1, projections: false })
    if (tail === undefined) return undefined
    const endSeq = tail.window.cursor
    if (!plan.matches(tail.window.header, tail.window.inheritedEventCount)) return undefined
    const asOfSeq = projections.asOfSeq
    if (endSeq < asOfSeq) return undefined
    if (endSeq === asOfSeq) return { header: tail.window.header, projections }
    const lag = endSeq - Number(asOfSeq)
    if (lag > this.tailWindowLimit) return undefined
    const windowRead = lag === 1
      ? tail
      : await this.ctx.sessionQuery.readWindow(sessionId, { maxEvents: lag, projections: false })
    if (windowRead === undefined) return undefined
    if (!plan.matches(windowRead.window.header, windowRead.window.inheritedEventCount)) return undefined
    const windowEnd = windowRead.window.cursor
    const startSeq = Number(asOfSeq) + 1
    const events = windowRead.window.events
    const firstSeq = events[0]?.seq
    const lastSeq = events.at(-1)?.seq
    if (windowEnd < Number(asOfSeq)
      || firstSeq === undefined
      || Number(firstSeq) > startSeq
      || Number(lastSeq) !== windowEnd
      || events.length !== Number(lastSeq) - Number(firstSeq) + 1) {
      return undefined
    }
    const initialPreset = projections.values.agentPreset
    if (initialPreset === undefined) return undefined
    let agentPreset: string | null = initialPreset
    for (const event of events) {
      if (Number(event.seq) < startSeq) continue
      if (event.type === 'agent-preset/selected') agentPreset = event.data.agentPreset
    }
    return {
      header: windowRead.window.header,
      projections: {
        asOfSeq: SessionSeq(windowEnd),
        values: { ...projections.values, agentPreset },
        meta: projections.meta,
      },
    }
  }

  private async resumeObserved(
    sessionId: SessionId,
    observation: ResumeObservation,
  ): Promise<Agent> {
    if (observation.header.id !== sessionId || observation.header.cwd === undefined) {
      throw new ApiSessionNotFound(`session "${sessionId}" not found`)
    }
    if (hasApiSessionSubagentOwner({ header: observation.header })) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    const composition = await this.composeAgent(this.presetForObservation(observation))
    const published = this.ctx.sessions.get(sessionId)
    if (published !== undefined && hasApiSessionSubagentOwner(published)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    return this.adoptHandle(await this.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: this.agentOptions(),
      setup: composition.setup,
    }))
  }

  private async inOrder<Value>(sessionId: SessionId, operation: () => Promise<Value>): Promise<Value> {
    const result = (this.claims.get(sessionId) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    this.claims.set(sessionId, settled)
    try {
      return await result
    } finally {
      if (this.claims.get(sessionId) === settled) this.claims.delete(sessionId)
    }
  }

  /** @returns the reused Session, a new Session under `sessionId` when none is stored, or a new Session under a minted identity. */
  private async claim(sessionId: SessionId, request: ApiSessionCreateRequest): Promise<Agent> {
    const attached = this.ctx.sessions.get(sessionId)
    const live = this.ctx.agents.get(sessionId)
    if (attached !== undefined && hasApiSessionSubagentOwner(attached)) {
      throw new ApiSessionSubagentOwnership(sessionId)
    }
    if (live !== undefined) {
      if (!await this.namesDirectory(live.session.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(live.id, request.cwd, live.session.header.cwd)
      }
      const composition = await this.composeAgent(request.agentPreset)
      return await this.reuseLive(live, request, composition) ?? this.createMinted(request.cwd, composition)
    }
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId)
    } catch (error: unknown) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      return this.createAgent(sessionId, request.cwd, await this.composeAgent(request.agentPreset))
    }
    let reusable: boolean
    {
      using observed = observation
      if (hasApiSessionSubagentOwner({ header: observed.header })) {
        throw new ApiSessionSubagentOwnership(sessionId)
      }
      if (!await this.namesDirectory(observed.header.cwd, request.cwd)) {
        throw new ApiSessionCwdConflict(sessionId, request.cwd, observed.header.cwd)
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      reusable = request.reusable(sessionId) && !observed.events.some(event => event.type === 'turn/start')
    }
    const composition = await this.composeAgent(request.agentPreset)
    if (!reusable) return this.createMinted(request.cwd, composition)
    this.assertPresetApplicable(sessionId, request.agentPreset)
    try {
      return this.adoptHandle(await this.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: this.agentOptions(),
        setup: this.reuseSetup(composition),
      }))
    } catch (error: unknown) {
      if (error instanceof ApiSessionStartedSinceObserved) return this.createMinted(request.cwd, composition)
      if (!(error instanceof Error) || error.name !== 'SessionAlreadyOwnedError') throw error
      // Another resume in this process may hold the writer for the Agent it published.
      return this.ctx.agents.get(sessionId) === undefined
        ? this.createMinted(request.cwd, composition)
        : this.claim(sessionId, request)
    }
  }

  /** @returns the live blank Session under the requested preset, or undefined when it cannot be reused. */
  private async reuseLive(
    live: Agent,
    request: ApiSessionCreateRequest,
    composition: ApiSessionComposition,
  ): Promise<Agent | undefined> {
    if (!request.reusable(live.id) || !this.isBlank(live.session)) return undefined
    this.assertPresetApplicable(live.id, request.agentPreset)
    const current = this.presetForSession(live.session)
    const presets = this.ctx.get('agentPresets')
    const target = composition.agentPreset
    if (presets === undefined || target === undefined || target === current) return live
    try {
      await presets.select(live, target)
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code !== 'agent-preset/locked') throw error
      return undefined
    }
    return live
  }

  /** Setup that re-checks blankness under the acquired writer, then records a preset change before publication. */
  private reuseSetup(composition: ApiSessionComposition): AgentSetup {
    return async (agentCtx, agent) => {
      if (!this.isBlank(agent.session)) throw new ApiSessionStartedSinceObserved()
      const commit = await composition.setup(agentCtx, agent)
      const target = composition.agentPreset
      if (target !== undefined && this.presetForSession(agent.session) !== target) {
        agent.session.append('agent-preset/selected', { agentPreset: target })
      }
      return commit
    }
  }

  /** Whether no turn has started or is running. */
  private isBlank(session: Session): boolean {
    const boundary = this.ctx.agents.turnBoundaryOf(session)
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }

  /** Without a roster, reuse cannot apply a named preset. */
  private assertPresetApplicable(sessionId: SessionId, requested: string | undefined): void {
    if (requested === undefined || this.ctx.get('agentPresets') !== undefined) return
    throw new ApiSessionPresetConflict(sessionId, requested)
  }

  private created(agent: Agent): ApiSessionCreated {
    return { agent, agentPreset: this.presetForSession(agent.session) }
  }

  private createMinted(cwd: string, composition: ApiSessionComposition): Promise<Agent> {
    return this.createAgent(brandString<SessionId>(`session-${randomUUID()}`), cwd, composition)
  }

  private async createAgent(sessionId: SessionId, cwd: string, composition: ApiSessionComposition): Promise<Agent> {
    try {
      await mkdir(cwd, { recursive: true })
    } catch (error: unknown) {
      throw new Error(`failed to ensure project directory "${cwd}": ${String(error)}`, { cause: error })
    }
    return this.adoptHandle(await this.ctx.agents.create({
      sessionId,
      agentOptions: this.agentOptions(),
      meta: {
        cwd: await this.canonical(cwd),
        ...(composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset }),
      },
      setup: composition.setup,
    }))
  }

  /** The canonical spelling of a project directory, which new headers record; see SessionHeader.cwd. */
  private async canonical(cwd: string): Promise<string> {
    const fs = this.ctx.get('fs')
    return fs === undefined ? cwd : fs.processPath(await fs.resolve(cwd))
  }

  /**
   * Whether a request names the directory a Session header records: by the recorded spelling, or by a
   * spelling such as a symlink whose canonical form the header records.
   */
  private async namesDirectory(recorded: string | undefined, requested: string): Promise<boolean> {
    return recorded === requested || (recorded !== undefined && recorded === await this.canonical(requested))
  }

  private agentOptions(): AgentOptions {
    const defaults = this.ctx.agentDefaultModel
    // A Session that records no selection or request follows default changes.
    return {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
      get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
    }
  }

  /**
   * Read the current Agent preset from an all-projections observation.
   * @param observation - exact Session observation carrying its projection snapshot.
   * @returns the current preset, or undefined when the capability is absent.
   */
  presetForObservation(observation: ResumeObservation): string | undefined {
    if (observation.projections === undefined) {
      throw new Error('api-session: Agent activation requires a projected Session observation')
    }
    return observation.projections.values.agentPreset ?? undefined
  }
}
