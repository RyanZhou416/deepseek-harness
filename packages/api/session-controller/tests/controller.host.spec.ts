import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createLiveSession,
  MemorySessionDataService,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { type LlmAttemptId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { SESSION_FORMAT_VERSION, type SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore, { Session as SessionClass } from '@deepseek-ai/dsh-session-store'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import SessionController from '../src/index.ts'
import type { ApiSessionAgentController } from '../src/agent.ts'
import { createSessionTestController, mountTestPersistence, testSessionPersistence } from './test-remote.ts'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionWindowRead } from '@deepseek-ai/dsh-session-query'

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

describe('SessionController facade', () => {
  it('defaults catalog projection exclusions to empty and rejects invalid key lists', () => {
    expect(SessionController.Config({}).listProjectionExcludeKeys).toEqual([])
    expect(Schema.resolve({ listProjectionExcludeKeys: null }, SessionController.Config, {})[0])
      .toMatchObject({ listProjectionExcludeKeys: [] })
    expect(SessionController.Config({ listProjectionExcludeKeys: ['contextHeaders', 'turnOutline'] }).listProjectionExcludeKeys)
      .toEqual(['contextHeaders', 'turnOutline'])
    expect(SessionController.Config({ listProjectionExcludeKeys: ['third-party/detail'] }).listProjectionExcludeKeys)
      .toEqual(['third-party/detail'])
    expect(() => SessionController.Config({ listProjectionExcludeKeys: ['sessionListMetadata'] }))
      .toThrow(/sessionListMetadata/u)
    for (const value of ['title', [42], [''], [null], [undefined]]) {
      expect(() => Schema.resolve({ listProjectionExcludeKeys: value }, SessionController.Config, {})).toThrow()
    }
  })

  it('defaults the history page byte budget to uncapped and accepts non-negative integers', () => {
    expect(SessionController.Config({}).historyPageMaxBytes).toBe(0)
    expect(SessionController.Config({ historyPageMaxBytes: 2_097_152 }).historyPageMaxBytes).toBe(2_097_152)
    for (const historyPageMaxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => SessionController.Config({ historyPageMaxBytes })).toThrow()
    }
  })

  it('does not require the Tools service', () => {
    expect(SessionController.inject).not.toContain('tools')
  })

  it('keeps assistant stream observation live while list initialization awaits', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('assistant-interleave'), meta: { cwd: '/workspace' } })
    const partial: Partial<Agent> = { id: session.id, session, status: 'running', ctx }
    const agent = partial as Agent
    const entered = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<undefined>()
    const original = ctx.sessionProjections.register.bind(ctx.sessionProjections)
    let first = true
    vi.spyOn(ctx.sessionProjections, 'register').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (first && args[0].key === 'imageLimits') {
        first = false
        entered.resolve(undefined)
        await gate.promise
      }
      return original(...args)
    })
    const mounting = createSessionTestController(ctx, defaults)
    await entered.promise
    // An Agent start racing the list read must not be lost before the controller publishes.
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId: brandString<LlmAttemptId>('boot-attempt'), revision: 1, turn: 1, step: 1 },
    })
    gate.resolve(undefined)
    const controller = await mounting
    const frames = controller.follow({
      address: { kind: 'session', sessionId: session.id }, assistantStream: true,
    }, new AbortController().signal)[Symbol.asyncIterator]()
    await expect(frames.next()).resolves.toMatchObject({
      value: { type: 'snapshot', assistantStream: { revision: 1 } },
    })
    await frames.return?.(undefined)
  })

  it('serves passive reads, subscriptions and waits through its plain controllers', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    const controller = await createSessionTestController(ctx, defaults)
    const sessionId = brandString<SessionId>('passive-facade')
    await createLiveSession(ctx, { id: sessionId, meta: { cwd: '/workspace' } })
    const address = { kind: 'session' as const, sessionId }
    const signal = new AbortController().signal

    await expect(controller.events({ address }, signal)).resolves.toMatchObject({ records: [], hasMore: false })
    const historyFrames = controller.observeEvent({ address }, signal)[Symbol.asyncIterator]()
    await expect(historyFrames.next()).resolves.toMatchObject({ value: { type: 'ready' } })
    await historyFrames.return?.(undefined)
    const projectionFrames = controller.observeProjections({ sessionId }, signal)[Symbol.asyncIterator]()
    await expect(projectionFrames.next()).resolves.toMatchObject({ value: { type: 'ready' } })
    await projectionFrames.return?.(undefined)
    await expect(controller.state({ sessionId }, signal))
      .resolves.toMatchObject({ active: false, running: false, queue: null })
    const stateFrames = controller.observeState({ sessionId }, signal)[Symbol.asyncIterator]()
    await expect(stateFrames.next()).resolves.toMatchObject({ value: { active: false } })
    await stateFrames.return?.(undefined)
    await expect(controller.wait({ sessionId, afterSeq: -1, maxMessages: 10, timeoutMs: 50 }, signal))
      .resolves.toMatchObject({ reason: 'idle' })
  })

  it('owns Host service methods and publishes Agent lifecycle projections', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const sessionId = brandString<SessionId>('controller-session')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: 1,
      cwd: '/workspace',
      isSeeded: false,
    }
    await mountTestPersistence(ctx)
    let uploadResolver: ((sessionId: SessionId) => Promise<Agent>) | undefined
    ctx.provide('fileUploads', {
      registerAgentResolver: (resolve: (sessionId: SessionId) => Promise<Agent>) => {
        uploadResolver = resolve
        return () => {}
      },
      resolve: () => undefined,
      bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
      retirePrompt: () => {},
      hasInFlightUpload: () => false,
      parkResidencyReceipts: () => {},
      restoreResidencyReceipts: () => {},
      discardParkedReceipts: () => {},
    } as never)
    const controller = await createSessionTestController(ctx, defaults)
    const status = vi.fn()
    const failure = vi.fn()
    const activity = vi.fn()
    ctx.on('api-session/status', status)
    ctx.on('api-session/error', failure)
    ctx.on('api-session/activity', activity)

    const session = await createLiveSession(ctx, { id: sessionId, meta: header })
    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      ctx,
    } as Agent
    await ctx.agents.register(agent)
    const resolveUploadAgent = (id: SessionId): Promise<Agent> => {
      if (uploadResolver === undefined) throw new Error('file upload resolver was not registered')
      return uploadResolver(id)
    }
    await expect(resolveUploadAgent(sessionId)).resolves.toBe(agent)
    const activationError = new RemoteError('session/not-found', 'missing upload session', { sessionId })
    vi.spyOn(
      (controller as unknown as { agents: ApiSessionAgentController }).agents,
      'resolveAgent',
    ).mockResolvedValueOnce({ error: activationError })
    await expect(resolveUploadAgent(sessionId)).rejects.toBe(activationError)

    await expect(controller.resolveAgent(sessionId)).resolves.toEqual({ agent })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/error', { agent, turn: 1, step: 0, error: new Error('fixture failure') })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'browser prompt' }],
      source: { kind: 'user', rpcId: 'controller-rpc' as never },
    }), { surfaceOp: 'append' })
    expect(status).toHaveBeenCalledWith(sessionId, true)
    expect(failure).toHaveBeenCalledWith(sessionId, expect.stringContaining('fixture failure'))
    expect(activity).toHaveBeenCalledWith(sessionId, expect.any(Number))
    session.append('request/header', {
      header: { config: { provider: 'fixture', model: 'fixture-model' } },
      reason: 'initial',
    })
    expect(ctx.sessionProjections.getProjections(session).values.modelSelection).toEqual({
      lastUsed: { provider: 'fixture', model: 'fixture-model' }, next: { provider: 'fixture', model: 'fixture-model' },
    })
    const unowned = await createLiveSession(ctx, {
      id: brandString<SessionId>('controller-unowned'),
      meta: { cwd: '/workspace' },
    })
    unowned.append('request/header', {
      header: { config: { provider: 'fixture', model: 'other-model' } },
      reason: 'initial',
    })
    expect(ctx.sessionProjections.getProjections(unowned).values.modelSelection).toEqual({
      lastUsed: { provider: 'fixture', model: 'other-model' }, next: { provider: 'fixture', model: 'other-model' },
    })

    const abort = new AbortController()
    const iterator = controller.follow({
      address: { kind: 'session', sessionId },
    }, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'snapshot', cursor: 2 },
    })
    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it.each(['success', 'domain-error', 'throw'] as const)(
    'promotes a prepared follow observation in the background: %s',
    async (outcome) => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      const sessionId = brandString<SessionId>(`background-${outcome}`)
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
      }
      ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
        list: () => Promise.resolve([header]),
        inspect: () => Promise.resolve({
          meta: header,
          inheritedEventCount: SessionLogOffset(0),
          events: [],
        }),
      }) as never)
      const controller = await createSessionTestController(ctx, defaults)
      const agents = (controller as unknown as { agents: ApiSessionAgentController }).agents
      const apiError = vi.fn()
      ctx.on('api-session/error', apiError)
      const logError = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
      const live = { id: sessionId, session: { id: sessionId }, ctx, status: 'idle' } as unknown as Agent
      const resolve = vi.spyOn(agents, 'resolveObservedAgent')
      if (outcome === 'success') resolve.mockResolvedValue({ agent: live })
      else if (outcome === 'domain-error') {
        resolve.mockResolvedValue({
          error: new RemoteError('gateway/internal', 'activation unavailable', {}),
        })
      } else {
        resolve.mockRejectedValue(new Error('activation crashed'))
      }
      const abort = new AbortController()
      const iterator = controller.follow({
        address: { kind: 'session', sessionId },
        activate: true,
      }, abort.signal)[Symbol.asyncIterator]()

      await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
      const waiting = iterator.next()
      await vi.waitFor(() => { expect(resolve).toHaveBeenCalledOnce() })
      if (outcome === 'domain-error') {
        await vi.waitFor(() => {
          expect(apiError).toHaveBeenCalledWith(sessionId, 'activation unavailable')
        })
      } else if (outcome === 'throw') {
        await vi.waitFor(() => {
          expect(logError).toHaveBeenCalledWith(expect.stringContaining('activation crashed'))
        })
      } else {
        expect(apiError).not.toHaveBeenCalled()
      }
      abort.abort()
      await expect(waiting).resolves.toMatchObject({ done: true })
      await ctx.fiber.dispose()
    },
  )

  /** A large stored Session served by a window-first opening; resuming it opens the stored log, which the probe rejects. */
  async function windowActivationFixture(windowActivationDelayMs: number) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const sessionId = brandString<SessionId>('window-activation')
    const open = vi.fn((_id: SessionId, _access: string) => Promise.reject(new Error('activation probe')))
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
    }
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([header]),
      stat: () => Promise.resolve({
        header, revision: brandString<SessionPersistenceRevision>('large'), sizeBytes: 8 * 1024 * 1024,
      }),
      inspect: () => Promise.resolve({ meta: header, inheritedEventCount: SessionLogOffset(0), events: [] }),
      open,
    }) as never)
    const controller = await createSessionTestController(ctx, {
      ...defaults, historyPageMaxBytes: 2 * 1024 * 1024, windowActivationDelayMs,
    })
    const apiError = vi.fn()
    ctx.on('api-session/error', apiError)
    // A scratch Session over independent memory data appends the window events;
    // the fixture's persistence double serves stored reads only.
    const scratchCtx = new Context()
    onTestFinished(() => scratchCtx.fiber.dispose())
    new MemorySessionDataService(scratchCtx)
    const scratch = SessionClass.fromData(new ArraySessionData({
      header: { ...header, id: brandString<SessionId>('window-events') },
      inheritedEventCount: SessionLogOffset(0),
      events: [],
    }, scratchCtx.sessionData), { mode: 'create' })
    const events = [scratch.append('turn/start', { turn: 1 }), scratch.append('turn/end', { turn: 1, reason: { kind: 'completed' } })]
    const readWindow = vi.spyOn(ctx.sessionQuery, 'readWindow').mockResolvedValue({
      window: { header, inheritedEventCount: SessionLogOffset(0), events, cursor: 1, hasMore: false },
    } satisfies SessionWindowRead)
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const abort = new AbortController()
    const iterator = controller.follow({ address: { kind: 'session', sessionId }, activate: true }, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    expect(readWindow).toHaveBeenCalled()
    expect(observe).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    return { ctx, sessionId, open, apiError, abort, waiting: iterator.next() }
  }

  it.each([
    ['an exact checkpoint', {}, false],
    ['no resume plan', { plan: false }, true],
    ['a log past the checkpoint', { cursor: 7 }, true],
    ['a checkpoint without the preset value', { values: {} }, true],
    ['projection values at another cut', { asOfSeq: 4 }, true],
  ] as const)('reads the resume header and preset from %s', async (_, variant, complete) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const sessionId = brandString<SessionId>('checkpoint-observation')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
    }
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([header]),
      inspect: () => Promise.resolve({ meta: header, inheritedEventCount: SessionLogOffset(0), events: [] }),
      open: () => Promise.reject(new Error('activation probe')),
    }) as never)
    const controller = await createSessionTestController(ctx, defaults)
    const throughSeq = 5
    ctx.provide('sessionProjectionCache', {
      windowResume: () => 'plan' in variant ? undefined : { resume: { throughSeq }, floor: 0, matches: () => true },
    } as never)
    const metadata = vi.spyOn(ctx.sessionQuery, 'observeSessionMetadata').mockResolvedValue({
      header, projections: { asOfSeq: 'asOfSeq' in variant ? variant.asOfSeq : throughSeq, values: 'values' in variant ? variant.values : { agentPreset: null } },
    } as never)
    vi.spyOn(ctx.sessionQuery, 'readWindow').mockResolvedValue({
      window: { header, inheritedEventCount: SessionLogOffset(0), events: [], cursor: 'cursor' in variant ? variant.cursor : throughSeq, hasMore: false },
    } as never)
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const result = await controller.resolveAgent(sessionId)
    expect('error' in result && result.error.message).toContain('activation probe')
    expect(observe).toHaveBeenCalledTimes(complete ? 1 : 0)
    expect(metadata).toHaveBeenCalledTimes('plan' in variant ? 0 : 1)
  })

  it('folds a bounded trailing tail past the checkpoint without reading full projections or the complete log', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const sessionId = brandString<SessionId>('checkpoint-tail-fold')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
    }
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([header]),
      inspect: () => Promise.resolve({ meta: header, inheritedEventCount: SessionLogOffset(0), events: [] }),
      open: () => Promise.reject(new Error('activation probe')),
    }) as never)
    const controller = await createSessionTestController(ctx, defaults)
    const compose = vi.spyOn(ctx.agents, 'resume')
    const presetSelections: (string | undefined)[] = []
    ctx.provide('agentPresets', {
      resolve: async (requested?: string) => {
        presetSelections.push(requested)
        return { id: requested ?? 'default' }
      },
      mount: async () => undefined,
    } as never)
    ctx.provide('sessionProjectionCache', {
      windowResume: () => ({ resume: { throughSeq: SessionSeq(5) }, floor: SessionLogOffset(0), matches: () => true }),
    } as never)
    vi.spyOn(ctx.sessionQuery, 'observeSessionMetadata').mockResolvedValue({
      header,
      projections: { asOfSeq: SessionSeq(5), values: { agentPreset: 'standard' }, meta: {} },
    })
    const tailEvents: SessionEvent[] = [
      { type: 'turn/end', seq: SessionSeq(6), time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'agent-preset/selected', seq: SessionSeq(7), time: 2, data: { agentPreset: 'ptc' } },
    ]
    const readWindow = vi.spyOn(ctx.sessionQuery, 'readWindow').mockImplementation(async (_id, request) => ({
      window: {
        header,
        inheritedEventCount: SessionLogOffset(0),
        events: request?.maxEvents === 1 ? [tailEvents[1]!] : tailEvents,
        cursor: 7,
        hasMore: true,
      },
    }))
    const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const result = await controller.resolveAgent(sessionId)
    expect('error' in result && result.error.message).toContain('activation probe')
    expect(observe).not.toHaveBeenCalled()
    expect(compose).toHaveBeenCalledOnce()
    expect(presetSelections).toEqual(['ptc'])
    expect(readWindow.mock.calls).toEqual([
      [sessionId, { maxEvents: 1, projections: false }],
      [sessionId, { maxEvents: 2, projections: false }],
    ])
  })

  it('falls back to complete observation when the tail lag exceeds the window bound, shrinks, or fails identity match', async () => {
    for (const scenario of ['too-far', 'shrunk', 'identity-mismatch'] as const) {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx)
      await mountAgentLoopTestHarness(ctx)
      const sessionId = brandString<SessionId>(`checkpoint-fallback-${scenario}`)
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
      }
      ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
        list: () => Promise.resolve([header]),
        inspect: () => Promise.resolve({ meta: header, inheritedEventCount: SessionLogOffset(0), events: [] }),
        open: () => Promise.reject(new Error('activation probe')),
      }) as never)
      const controller = await createSessionTestController(ctx, defaults)
      ctx.provide('sessionProjectionCache', {
        windowResume: () => ({
          resume: { throughSeq: SessionSeq(10) },
          floor: SessionLogOffset(0),
          matches: () => scenario !== 'identity-mismatch',
        }),
      } as never)
      vi.spyOn(ctx.sessionQuery, 'observeSessionMetadata').mockResolvedValue({
        header,
        projections: { asOfSeq: SessionSeq(10), values: { agentPreset: null }, meta: {} },
      })
      const cursor = scenario === 'too-far' ? 1_000 : scenario === 'shrunk' ? 3 : 10
      vi.spyOn(ctx.sessionQuery, 'readWindow').mockResolvedValue({
        window: { header, inheritedEventCount: SessionLogOffset(0), events: [], cursor, hasMore: false },
      })
      const observe = vi.spyOn(ctx.sessionQuery, 'observeSession')
      const result = await controller.resolveAgent(sessionId)
      expect('error' in result && result.error.message).toContain('activation probe')
      expect(observe).toHaveBeenCalledOnce()
    }
  })
  it('resumes the Agent after delivering a window-first opening of a large stored Session', async () => {
    const f = await windowActivationFixture(0)
    await vi.waitFor(() => { expect(f.apiError).toHaveBeenCalledWith(f.sessionId, expect.stringContaining('activation probe')) })
    expect(f.open.mock.calls[0]?.[0]).toBe(f.sessionId)
    f.abort.abort()
    await expect(f.waiting).resolves.toMatchObject({ done: true })
  })

  it('resumes nothing when the reader leaves or the controller closes within the activation delay', async () => {
    const left = await windowActivationFixture(30)
    left.abort.abort()
    await expect(left.waiting).resolves.toMatchObject({ done: true })
    const closed = await windowActivationFixture(30)
    await closed.ctx.fiber.dispose()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(left.open).not.toHaveBeenCalled()
    expect(closed.open).not.toHaveBeenCalled()
  })
  it('waits for an admitted background promotion during teardown', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const sessionId = brandString<SessionId>('background-disposal')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
    }
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([header]),
      inspect: () => Promise.resolve({
        meta: header,
        inheritedEventCount: SessionLogOffset(0),
        events: [],
      }),
    }) as never)
    const controller = await createSessionTestController(ctx, defaults)
    const agents = (controller as unknown as { agents: ApiSessionAgentController }).agents
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(agents, 'resolveObservedAgent').mockImplementation(async () => {
      started.resolve(undefined)
      await release.promise
      return {
        agent: { id: sessionId, session: { id: sessionId }, ctx, status: 'idle' } as unknown as Agent,
      }
    })
    const iterator = controller.follow({
      address: { kind: 'session', sessionId },
      activate: true,
    }, new AbortController().signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    const waiting = iterator.next()
    await started.promise
    let disposed = false
    const disposal = ctx.fiber.dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)

    release.resolve(undefined)
    await disposal
    await expect(waiting).resolves.toMatchObject({ done: true })
  })
})
