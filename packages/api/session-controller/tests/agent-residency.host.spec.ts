import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentHandle, type AgentStatus } from '@deepseek-ai/dsh-agent'
import {
  createInboxStub,
  createLiveSession,
  MemorySessionDataService,
  prepareStoredSession,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  buildSessionHeader,
  SESSION_FORMAT_VERSION,
  SessionId,
  type Session,
  type SessionHeader,
  type SessionHeaderMeta,
} from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { HistoryController } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import SessionController from '../src/index.ts'
import { installSessionReadTestServices } from './test-remote.ts'

const roots: Context[] = []
const sessionId = SessionId('resident-session')
const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: sessionId,
  createdAt: 1,
  cwd: '/project',
  isSeeded: false,
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

function fakeAgent(ctx: Context, session: Session): Agent {
  const scope = ctx.plugin(() => {})
  const inbox = createInboxStub()
  let status: AgentStatus = 'idle'
  return {
    id: session.id,
    options: {},
    session,
    inbox,
    model: { current: () => undefined, select: () => {} },
    ctx: scope.ctx,
    get status() { return status },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() { status = 'idle' },
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/**
 * Publish one memory-backed Session through the Store lifecycle and return its
 * manual detach, so a test can end that residency before its fiber unloads.
 * @param ctx - test context with `sessions` and an in-memory `sessionData` provider.
 * @param id - identity of the new Session.
 * @param meta - header fields folded into the new header.
 * @returns the entered and announced Session plus its detach disposer.
 */
async function publishSession(
  ctx: Context,
  id: SessionId,
  meta: SessionHeaderMeta,
): Promise<{ readonly session: Session; readonly detach: () => void }> {
  const data = await ctx.sessionData.create(buildSessionHeader(id, meta))
  const session = prepareStoredSession(ctx, data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, detach }
}

interface JobProbe {
  status: 'running' | 'stopping' | 'completed'
  notify?: ((owner: Agent | undefined) => void) | undefined
}

async function harness(
  retentionMs: number,
  jobs?: JobProbe,
  disposeBarrier?: Promise<void>,
): Promise<{
  ctx: Context
  controller: ApiSessionAgentController
  agent: Agent
  disposeHandle: ReturnType<typeof vi.fn<AgentHandle['dispose']>>
}> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  if (jobs !== undefined) {
    ctx.provide('jobs', {
      list: () => [{ status: jobs.status }],
      events: {
        subscribe: (_filter: unknown, listener: (event: unknown) => void) => {
          jobs.notify = (owner) => { listener({ type: 'settled', job: { owner: owner?.id } }) }
          return () => { jobs.notify = undefined }
        },
      },
    } as never)
  }
  ctx.provide('sessionPersistence', {
    stat: () => Promise.resolve({ header, revision: SessionPersistenceRevision('resident:1') }),
  } as never)
  ctx.on('session/flush', () => Promise.resolve())
  const { session, detach: detachSession } = await publishSession(ctx, sessionId, header)
  const agent = fakeAgent(ctx, session)
  const detachAgent = ctx.agents.enter(agent)
  await ctx.agents.announce(agent, 'startup')
  const disposeHandle = vi.fn<AgentHandle['dispose']>(async () => {
    if (disposeBarrier !== undefined) await disposeBarrier
    detachAgent()
    detachSession()
  })
  const controller = new ApiSessionAgentController(ctx, retentionMs)
  await Promise.resolve()
  controller.adoptHandle({ agent, dispose: disposeHandle })
  return { ctx, controller, agent, disposeHandle }
}

describe('Session Controller idle Agent residency', () => {
  it('defaults to one minute and preserves explicit overrides including zero', () => {
    expect(SessionController.Config({})).toMatchObject({ idleSessionRetentionMs: 60_000 })
    expect(SessionController.Config({ idleSessionRetentionMs: 120_000 })).toMatchObject({ idleSessionRetentionMs: 120_000 })
    expect(SessionController.Config({ idleSessionRetentionMs: 0 })).toMatchObject({ idleSessionRetentionMs: 0 })
    for (const value of [-1, 1.5]) {
      expect(() => SessionController.Config({ idleSessionRetentionMs: value })).toThrow()
    }
  })

  it('flushes and unloads a durable owned Agent at the one-minute default, not before', async () => {
    vi.useFakeTimers()
    const retentionMs = SessionController.Config({}).idleSessionRetentionMs
    if (retentionMs === undefined) throw new Error('Session Controller must resolve an idle-retention default')
    const { ctx, controller, agent, disposeHandle } = await harness(retentionMs)

    await vi.advanceTimersByTimeAsync(59_999)
    expect(disposeHandle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(disposeHandle).toHaveBeenCalledOnce()
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    expect(controller.isResidencyEviction(agent.session)).toBe(true)
  })

  it('waits for a draining eviction before resolving a fresh Agent for the same Session', async () => {
    vi.useFakeTimers()
    let releaseDispose!: () => void
    const disposeBarrier = new Promise<void>((resolve) => { releaseDispose = resolve })
    const { ctx, controller, agent, disposeHandle } = await harness(100, undefined, disposeBarrier)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'mock', model: 'mock' }),
    } as never)

    let replacement: Agent | undefined
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      const { session, detach: detachSession } = await publishSession(ctx, sessionId, header)
      replacement = fakeAgent(ctx, session)
      const detachAgent = ctx.agents.enter(replacement)
      await ctx.agents.announce(replacement, 'resume')
      return {
        agent: replacement,
        dispose: async () => {
          detachAgent()
          detachSession()
        },
      }
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(disposeHandle).toHaveBeenCalledOnce()
    expect(ctx.agents.get(sessionId)).toBe(agent)

    let settled = false
    const resolving = controller.resolveObservedAgent({
      source: 'prepared',
      header,
      events: [],
      inheritedEventCount: 0,
      cursor: -1,
      projections: { asOfSeq: -1, values: {} },
      retain() { return this },
      [Symbol.dispose]() {},
    } as never).then((result) => {
      settled = true
      return result
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(resume).not.toHaveBeenCalled()

    releaseDispose()
    const resolved = await resolving
    expect('agent' in resolved && resolved.agent).toBe(replacement)
    expect(resolved).not.toMatchObject({ agent })
    expect(resume).toHaveBeenCalledOnce()
  })

  it('retains an idle Agent while followed and schedules eviction after release', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    roots.push(ctx)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const controller = new ApiSessionAgentController(ctx, 100)
    const release = controller.retainForFollower(sessionId)
    ctx.provide('sessionPersistence', {
      stat: () => Promise.resolve({ header, revision: SessionPersistenceRevision('resident:1') }),
    } as never)
    ctx.on('session/flush', () => Promise.resolve())
    const { session, detach: detachSession } = await publishSession(ctx, sessionId, header)
    const agent = fakeAgent(ctx, session)
    const detachAgent = ctx.agents.enter(agent)
    await ctx.agents.announce(agent, 'startup')
    const dispose = vi.fn(async () => {
      detachAgent()
      detachSession()
    })
    controller.adoptHandle({ agent, dispose })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(dispose).not.toHaveBeenCalled()

    release()
    await vi.advanceTimersByTimeAsync(100)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('unloads an idle Agent behind an open follow and delivers events after reattachment', async () => {
    vi.useFakeTimers()
    const { ctx, controller, disposeHandle } = await harness(100)
    installSessionReadTestServices(ctx)
    const history = new HistoryController(ctx)
    const web = new WebController(ctx, history, (observation) => { observation[Symbol.dispose]() }, 0,
      sessionId => controller.retainForFollower(sessionId))
    const abort = new AbortController()
    const iterator = web.follow({ address: { kind: 'session', sessionId } }, abort.signal)[Symbol.asyncIterator]()
    try {
      await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { type: 'snapshot' } })
      const waiting = iterator.next()
      await vi.advanceTimersByTimeAsync(100)
      expect(disposeHandle).toHaveBeenCalledOnce()
      expect(ctx.sessions.get(sessionId)).toBeUndefined()

      const replacement = await createLiveSession(ctx, { id: sessionId, meta: header })
      const event = replacement.append('turn/start', { turn: 1 })
      await expect(waiting).resolves.toEqual({ done: false, value: { type: 'event', event } })
    } finally {
      abort.abort()
      await iterator.return?.()
    }
  })

  it('reschedules the parent when its last owned child leaves', async () => {
    vi.useFakeTimers()
    const { ctx, controller, agent, disposeHandle } = await harness(100)
    const childId = SessionId('resident-child')
    const { session: childSession, detach: detachChildSession } = await publishSession(ctx, childId, {
      createdAt: 2,
      cwd: '/project',
      isSeeded: false,
      origin: 'subagent',
      parentSession: agent.id,
    })
    const child = fakeAgent(ctx, childSession)
    const detachChild = ctx.agents.enter(child)
    await ctx.agents.announce(child, 'startup')

    await vi.advanceTimersByTimeAsync(1_000)
    expect(disposeHandle).not.toHaveBeenCalled()

    detachChild()
    detachChildSession()
    await vi.advanceTimersByTimeAsync(100)
    expect(disposeHandle).toHaveBeenCalledOnce()
    expect(controller.isResidencyEviction(agent.session)).toBe(true)
  })

  it.each(['running', 'stopping'] as const)('reschedules an idle owner when its %s job settles', async (status) => {
    vi.useFakeTimers()
    const jobs: JobProbe = { status }
    const { agent, disposeHandle } = await harness(100, jobs)
    expect(jobs.notify).toBeDefined()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(disposeHandle).not.toHaveBeenCalled()

    jobs.status = 'completed'
    jobs.notify?.(agent)
    await vi.advanceTimersByTimeAsync(100)
    expect(disposeHandle).toHaveBeenCalledOnce()
  })

  it('defers idle eviction while a file upload is in flight, parks receipts on eviction, and restores on failed disposal or resume', async () => {
    vi.useFakeTimers()
    const { ctx, controller, agent, disposeHandle } = await harness(100)
    let inFlight = true
    const parkResidencyReceipts = vi.fn()
    const restoreResidencyReceipts = vi.fn()
    const discardParkedReceipts = vi.fn()
    ctx.provide('fileUploads', {
      hasInFlightUpload: () => inFlight,
      parkResidencyReceipts,
      restoreResidencyReceipts,
      discardParkedReceipts,
    } as never)

    // While an upload is in flight, eviction defers and reschedules.
    await vi.advanceTimersByTimeAsync(100)
    expect(disposeHandle).not.toHaveBeenCalled()
    expect(parkResidencyReceipts).not.toHaveBeenCalled()

    // Once upload finishes, if disposal throws while Session stays live, receipts are restored.
    inFlight = false
    disposeHandle.mockRejectedValueOnce(new Error('transient dispose error'))
    await vi.advanceTimersByTimeAsync(100)
    expect(parkResidencyReceipts).toHaveBeenCalledWith(agent.session)
    expect(restoreResidencyReceipts).toHaveBeenCalledWith(agent)

    // On the next eviction attempt, disposal succeeds and parks receipts for later resume.
    await vi.advanceTimersByTimeAsync(100)
    expect(parkResidencyReceipts).toHaveBeenCalledTimes(2)
    expect(controller.isResidencyEviction(agent.session)).toBe(true)

    // Adopting a resumed handle restores parked receipts onto the new Agent.
    const { session: resumedSession } = await publishSession(ctx, sessionId, {
      createdAt: 2, cwd: '/project', isSeeded: false,
    })
    const resumedAgent = fakeAgent(ctx, resumedSession)
    controller.adoptHandle({ agent: resumedAgent, dispose: async () => {} })
    expect(restoreResidencyReceipts).toHaveBeenLastCalledWith(resumedAgent)
  })
})
