import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { JobId, type JobEvent, type JobEventListener, type JobStatus, type JobView } from '@deepseek-ai/dsh-jobs'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionActiveWorkTracker } from '../src/active-work.ts'
import { SessionControlController } from '../src/control.ts'
import type { SessionControlFrame } from '../src/types.ts'
import {
  createLiveSession,
  MemorySessionDataService,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'

const sid = (id: string): SessionId => brandString<SessionId>(id)

const ownedContexts = new Set<Context>()
afterEach(async () => {
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
})

interface StubAgent {
  id: SessionId
  status: 'idle' | 'running'
  readonly session: Session
}

function makeJobView(id: string, owner: SessionId, status: JobStatus): JobView {
  return {
    id: JobId(id),
    kind: 'shell',
    label: id,
    owner,
    status,
    startedAt: 0,
    output: { total: 0, earliest: 0 },
  }
}

function createFakeServices(ctx: Context) {
  const agentsMap = new Map<SessionId, StubAgent>()
  const jobsMap = new Map<JobId, JobView>()
  const jobListeners = new Set<JobEventListener>()
  const externalCounts = new Map<SessionId, number>()

  ctx.provide('agents', {
    list: () => [...agentsMap.values()] as never,
    get: (id: SessionId) => agentsMap.get(id) as never,
  } as never)

  ctx.provide('subagents', {
    runningExternalByAncestor: () => new Map(externalCounts),
  } as never)

  ctx.provide('jobs', {
    list: (caller?: SessionId) => [...jobsMap.values()].filter(j => caller === undefined ? j.owner === undefined : j.owner === caller),
    events: {
      subscribe: (_filter: unknown, listener: JobEventListener) => {
        jobListeners.add(listener)
        return () => { jobListeners.delete(listener) }
      },
    },
  } as never)

  const addAgent = async (id: SessionId, parent?: SessionId): Promise<StubAgent> => {
    const session = await createLiveSession(ctx, {
      id,
      ...parent === undefined ? {} : { meta: { origin: 'subagent' as const, parentSession: parent } },
    })
    const stub: StubAgent = { id, status: 'idle', session }
    agentsMap.set(id, stub)
    ctx.emit('agent/created', { agent: stub as never, source: 'startup' })
    return stub
  }

  const setAgentStatus = (agent: StubAgent, status: 'idle' | 'running') => {
    agent.status = status
    ctx.emit('agent/status', agent as never, status)
  }

  const removeAgent = (agent: StubAgent) => {
    agentsMap.delete(agent.id)
    ctx.emit('agent/disposed', agent as never)
  }

  const setExternal = (ancestorId: SessionId, count: number) => {
    if (count === 0) externalCounts.delete(ancestorId)
    else externalCounts.set(ancestorId, count)
    ctx.emit(count > 0 ? 'subagent/start' : 'subagent/end', {} as never)
  }

  const emitJob = (event: JobEvent) => {
    for (const listener of jobListeners) listener(event)
  }

  const setJob = (id: string, owner: SessionId, status: JobStatus) => {
    const view = makeJobView(id, owner, status)
    jobsMap.set(view.id, view)
    if (status === 'running') {
      emitJob({ type: 'registered', job: view })
    } else if (status === 'stopping') {
      emitJob({ type: 'stopping', job: view })
    } else {
      emitJob({ type: 'settled', job: view, cause: 'producer', awaited: false })
    }
  }

  return { addAgent, setAgentStatus, removeAgent, setExternal, setJob }
}

describe('SessionActiveWorkTracker', () => {
  it('rolls up running local subagents at arbitrary depth, external runs, and owned/descendant jobs', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    const fake = createFakeServices(ctx)
    const tracker = new SessionActiveWorkTracker(ctx)
    await Promise.resolve()

    const root = await fake.addAgent(sid('root'))
    const child = await fake.addAgent(sid('child'), root.id)
    const grand = await fake.addAgent(sid('grand'), child.id)

    const events: { sessionId: SessionId; runningSubagents: number; runningJobs: number }[] = []
    tracker.onChange((sessionId, work) => {
      events.push({ sessionId, ...work })
    })

    // Running grandchild increments both child and root.
    fake.setAgentStatus(grand, 'running')
    expect(tracker.forSession(root.id)).toEqual({ runningSubagents: 1, runningJobs: 0 })
    expect(tracker.forSession(child.id)).toEqual({ runningSubagents: 1, runningJobs: 0 })
    expect(tracker.forSession(grand.id)).toEqual({ runningSubagents: 0, runningJobs: 0 })

    // Running child adds 1 more to root.
    fake.setAgentStatus(child, 'running')
    expect(tracker.forSession(root.id)).toEqual({ runningSubagents: 2, runningJobs: 0 })

    // External/process subagent run adds to root.
    fake.setExternal(root.id, 2)
    expect(tracker.forSession(root.id)).toEqual({ runningSubagents: 4, runningJobs: 0 })

    // Running and stopping jobs on grandchild roll up to grandchild, child, and root; completed jobs do not.
    fake.setJob('j1', grand.id, 'running')
    fake.setJob('j2', root.id, 'stopping')
    fake.setJob('j3', root.id, 'completed')
    expect(tracker.forSession(root.id)).toEqual({ runningSubagents: 4, runningJobs: 2 })
    expect(tracker.forSession(child.id)).toEqual({ runningSubagents: 1, runningJobs: 1 })
    expect(tracker.forSession(grand.id)).toEqual({ runningSubagents: 0, runningJobs: 1 })

    // Snapshot includes only non-zero sessions.
    expect(tracker.snapshot()).toEqual({
      [root.id]: { runningSubagents: 4, runningJobs: 2 },
      [child.id]: { runningSubagents: 1, runningJobs: 1 },
      [grand.id]: { runningSubagents: 0, runningJobs: 1 },
    })

    // Clearing everything emits zeroed updates and empties snapshot.
    fake.removeAgent(grand)
    fake.setAgentStatus(child, 'idle')
    fake.setExternal(root.id, 0)
    fake.setJob('j1', grand.id, 'completed')
    fake.setJob('j2', root.id, 'failed')
    expect(tracker.snapshot()).toEqual({})
    expect(tracker.forSession(root.id)).toEqual({ runningSubagents: 0, runningJobs: 0 })
    expect(events.some(e => e.sessionId === root.id && e.runningSubagents === 0 && e.runningJobs === 0)).toBe(true)
  })

  it('seeds pre-existing jobs on mount and publishes activeWork in SessionControlController baseline and live frames', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(sid('ctrl-root'))
    const childSession = await createLiveSession(ctx, {
      id: sid('ctrl-child'),
      meta: { origin: 'subagent', parentSession: root.id },
    })

    const jobA = makeJobView('job-a', childSession.id, 'running')
    const jobsMap = new Map<JobId, JobView>([[jobA.id, jobA]])
    const jobListeners = new Set<JobEventListener>()
    ctx.provide('jobs', {
      list: (caller?: SessionId) => [...jobsMap.values()].filter(j => caller === undefined ? j.owner === undefined : j.owner === caller),
      events: {
        subscribe: (_filter: unknown, listener: JobEventListener) => {
          jobListeners.add(listener)
          return () => { jobListeners.delete(listener) }
        },
      },
    } as never)

    const tracker = new SessionActiveWorkTracker(ctx)
    await Promise.resolve()
    const control = new SessionControlController(ctx, new Set(), tracker)

    const abort = new AbortController()
    const iterator = control.control(abort.signal)[Symbol.asyncIterator]()
    const opened = await iterator.next()
    expect(opened.value).toMatchObject({
      type: 'baseline',
      value: {
        activeWork: {
          [root.id]: { runningSubagents: 0, runningJobs: 1 },
          [childSession.id]: { runningSubagents: 0, runningJobs: 1 },
        },
      },
    })

    const settled = makeJobView('job-a', childSession.id, 'completed')
    jobsMap.set(settled.id, settled)
    for (const listener of jobListeners) listener({ type: 'settled', job: settled, cause: 'producer', awaited: false })

    const frames: SessionControlFrame[] = []
    while (frames.length < 2) {
      const next = await iterator.next()
      if (next.done) break
      if (next.value.type === 'active-work') frames.push(next.value)
    }
    expect(frames).toEqual(expect.arrayContaining([
      { type: 'active-work', sessionId: root.id, runningSubagents: 0, runningJobs: 0 },
      { type: 'active-work', sessionId: childSession.id, runningSubagents: 0, runningJobs: 0 },
    ]))

    abort.abort()
    await iterator.next()
  })

  it('handles job service disposal, ignored job events, non-running seeded jobs, and cyclic parent pointers', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    const rootSession = await createLiveSession(ctx, { id: sid('cycle-a') })
    const jobListeners = new Set<JobEventListener>()
    const runningJob = makeJobView('live-1', rootSession.id, 'running')
    const completedJob = makeJobView('done-1', rootSession.id, 'completed')
    const ownerlessJob: JobView = {
      id: JobId('ownerless'),
      kind: 'shell',
      label: 'ownerless',
      status: 'running',
      startedAt: 0,
      output: { total: 0, earliest: 0 },
    }
    const jobsPlugin = ctx.plugin((childCtx) => {
      childCtx.provide('jobs', {
        list: (caller?: SessionId) => caller === rootSession.id ? [runningJob, completedJob] : [],
        events: {
          subscribe: (_filter: unknown, listener: JobEventListener) => {
            jobListeners.add(listener)
            return () => { jobListeners.delete(listener) }
          },
        },
      } as never)
    })
    await jobsPlugin
    const tracker = new SessionActiveWorkTracker(ctx)
    await Promise.resolve()
    expect(tracker.forSession(rootSession.id)).toEqual({ runningSubagents: 0, runningJobs: 1 })

    // Ignored events: output, progress, ownerless registered, duplicate registered for same owner.
    const changes = vi.fn()
    const disposeListener = tracker.onChange(changes)
    for (const listener of jobListeners) {
      listener({ type: 'output', job: runningJob, data: 'hi', stream: 'stdout' } as never)
      listener({ type: 'progress', job: runningJob, progress: { message: 'working' } } as never)
      listener({ type: 'registered', job: ownerlessJob })
      listener({ type: 'registered', job: runningJob })
    }
    expect(changes).not.toHaveBeenCalled()

    // Cyclic subagent ancestry stops without infinite loop.
    const cyc1 = await createLiveSession(ctx, {
      id: sid('cyc-1'),
      meta: { origin: 'subagent', parentSession: sid('cyc-2') },
    })
    await createLiveSession(ctx, { id: sid('cyc-2'), meta: { origin: 'subagent', parentSession: cyc1.id } })
    const cycJob = makeJobView('cyc-job', cyc1.id, 'running')
    for (const listener of jobListeners) listener({ type: 'registered', job: cycJob })
    expect(tracker.forSession(cyc1.id)).toEqual({ runningSubagents: 0, runningJobs: 1 })
    expect(tracker.forSession(sid('cyc-2'))).toEqual({ runningSubagents: 0, runningJobs: 1 })

    // Disposing the jobs service clears live jobs and emits zeroed counts.
    await jobsPlugin.dispose()
    expect(tracker.forSession(rootSession.id)).toEqual({ runningSubagents: 0, runningJobs: 0 })
    expect(tracker.snapshot()).toEqual({})
    disposeListener()
  })
})
