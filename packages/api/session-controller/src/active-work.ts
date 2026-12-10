/**
 * Host-authoritative tracker of active background work per Session:
 * - Running local subagent descendants at arbitrary depth (`ctx.agents`)
 * - Active external/process subagent runs (`ctx.subagents.runningExternalByAncestor`)
 * - Running or stopping background jobs (`ctx.jobs`) owned by the Session or any descendant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JobEvent, JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { SessionActiveWork } from './types.ts'

const EMPTY_WORK: SessionActiveWork = { runningSubagents: 0, runningJobs: 0 }

/** Computes and observes per-Session active subagent and background job counts. */
export class SessionActiveWorkTracker {
  private current = new Map<SessionId, SessionActiveWork>()
  private readonly liveJobs = new Map<JobId, SessionId>()
  private readonly listeners = new Set<(sessionId: SessionId, work: SessionActiveWork) => void>()

  /** @param ctx - Host context carrying `agents`, `sessions`, and optional `jobs`/`subagents`. */
  constructor(private readonly ctx: Context) {
    this.current = this.compute()
    const refresh = (): void => { this.reconcile() }
    ctx.on('agent/status', refresh, { global: true })
    ctx.on('agent/created', () => {
      refresh()
      return undefined
    }, { global: true })
    ctx.on('agent/disposed', refresh, { global: true })
    ctx.on('subagent/start', refresh, { global: true })
    ctx.on('subagent/end', refresh, { global: true })
    ctx.inject(['subagents'], () => {
      refresh()
    })
    ctx.inject(['jobs'], (jobsCtx) => {
      this.seedLiveJobs(jobsCtx.jobs)
      refresh()
      const unsubscribe = jobsCtx.jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (this.applyJobEvent(event)) refresh()
      })
      jobsCtx.effect(() => () => {
        unsubscribe()
        if (this.liveJobs.size > 0) {
          this.liveJobs.clear()
          refresh()
        }
      }, 'session-controller.active-work.jobs')
    })
  }

  /**
   * Subscribe to per-Session active-work count changes.
   * @param listener - invoked when a Session's running subagent or job count changes.
   * @returns disposer that unsubscribes.
   */
  onChange(listener: (sessionId: SessionId, work: SessionActiveWork) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Current active-work counts for one Session.
   * @param sessionId - Session identity.
   * @returns current running subagent descendant and background job counts.
   */
  forSession(sessionId: SessionId): SessionActiveWork {
    return this.current.get(sessionId) ?? EMPTY_WORK
  }

  /**
   * Snapshot of all Sessions currently holding non-zero active background work.
   * @returns map of Session id to active-work counts (only non-zero entries).
   */
  snapshot(): Readonly<Record<SessionId, SessionActiveWork>> {
    const record = Object.create(null) as Record<SessionId, SessionActiveWork>
    for (const [sessionId, work] of this.current) {
      record[sessionId] = work
    }
    return record
  }

  /** Seed live owned jobs for currently resident Sessions and Agents when `ctx.jobs` mounts. */
  private seedLiveJobs(jobs: JobRegistry): void {
    this.liveJobs.clear()
    const owners = new Set<SessionId>()
    for (const session of this.ctx.sessions.list()) owners.add(session.id)
    for (const agent of this.ctx.get('agents')?.list() ?? []) owners.add(agent.id)
    for (const owner of owners) {
      for (const job of jobs.list(owner)) {
        if (job.owner === owner && (job.status === 'running' || job.status === 'stopping')) {
          this.liveJobs.set(job.id, owner)
        }
      }
    }
  }

  /** Apply one job lifecycle event to the live-job table; returns whether live ownership changed. */
  private applyJobEvent(event: JobEvent): boolean {
    if (event.type === 'output' || event.type === 'progress') return false
    if (event.type === 'registered' || event.type === 'stopping') {
      const owner = event.job.owner
      if (owner === undefined) return false
      if (this.liveJobs.get(event.job.id) === owner) return false
      this.liveJobs.set(event.job.id, owner)
      return true
    }
    return this.liveJobs.delete(event.job.id)
  }

  /** Recompute authoritative counts and notify listeners only for Sessions whose counts changed. */
  private reconcile(): void {
    const next = this.compute()
    const changed: { readonly sessionId: SessionId; readonly work: SessionActiveWork }[] = []
    for (const [sessionId, work] of next) {
      const prev = this.current.get(sessionId) ?? EMPTY_WORK
      if (prev.runningSubagents !== work.runningSubagents || prev.runningJobs !== work.runningJobs) {
        changed.push({ sessionId, work })
      }
    }
    for (const sessionId of this.current.keys()) {
      if (next.has(sessionId)) continue
      changed.push({ sessionId, work: EMPTY_WORK })
    }
    this.current = next
    for (const { sessionId, work } of changed) {
      for (const listener of this.listeners) listener(sessionId, work)
    }
  }

  private compute(): Map<SessionId, SessionActiveWork> {
    const subagents = new Map<SessionId, number>()
    const jobs = new Map<SessionId, number>()

    // 1. Local in-process subagent descendants at any depth.
    const agentService = this.ctx.get('agents')
    for (const agent of agentService?.list() ?? []) {
      if (agent.status !== 'running') continue
      for (const ancestorId of this.ancestorsOf(agent.id)) {
        subagents.set(ancestorId, (subagents.get(ancestorId) ?? 0) + 1)
      }
    }

    // 2. External/process-backed subagent runs (dsh-sdk, acp, codex) without local Agents.
    const subagentService = this.ctx.get('subagents')
    if (subagentService !== undefined) {
      for (const [ancestorId, count] of subagentService.runningExternalByAncestor()) {
        subagents.set(ancestorId, (subagents.get(ancestorId) ?? 0) + count)
      }
    }

    // 3. Running or stopping background jobs owned by a Session or any of its subagent descendants.
    for (const owner of this.liveJobs.values()) {
      jobs.set(owner, (jobs.get(owner) ?? 0) + 1)
      for (const ancestorId of this.ancestorsOf(owner)) {
        jobs.set(ancestorId, (jobs.get(ancestorId) ?? 0) + 1)
      }
    }

    const result = new Map<SessionId, SessionActiveWork>()
    const ids = new Set<SessionId>([...subagents.keys(), ...jobs.keys()])
    for (const id of ids) {
      result.set(id, {
        runningSubagents: subagents.get(id) ?? 0,
        runningJobs: jobs.get(id) ?? 0,
      })
    }
    return result
  }

  /** Walk durable `origin === 'subagent'` parent links through live Agents and attached Sessions. */
  private ancestorsOf(sessionId: SessionId): SessionId[] {
    const ancestors: SessionId[] = []
    const visited = new Set<SessionId>([sessionId])
    let current: SessionId = sessionId
    for (;;) {
      const session: Session | undefined = this.ctx.get('agents')?.get(current)?.session
        ?? this.ctx.get('sessions')?.get(current)
      const header = session?.header
      if (header?.origin !== 'subagent' || header.parentSession === undefined) break
      const parentId: SessionId = header.parentSession
      if (visited.has(parentId)) break
      visited.add(parentId)
      ancestors.push(parentId)
      current = parentId
    }
    return ancestors
  }
}
