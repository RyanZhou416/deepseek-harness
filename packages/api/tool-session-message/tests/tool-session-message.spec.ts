import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, MessageId, ToolCallId, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { checkSessionLog, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import {
  createLiveSession,
  MemorySessionDataService,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import type SessionReferenceResolver from '@deepseek-ai/dsh-session-reference'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { executeModelTool } from './execute-call.ts'
import { projectionRegistryFixture, toolExecutorFixture } from './host-services.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import * as tool from '../src/index.ts'
import type { SessionCreateModelOverride } from '@deepseek-ai/dsh-agent-default-model'

let context: Context | undefined
let nextCall = 0
const sends = new WeakMap<Agent, ReturnType<typeof vi.fn<Agent['send']>>>()

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

/** Detached data for hand-built observations; its state reads fold in memory. */
const detached = new Context()
new MemorySessionDataService(detached)

/**
 * Wrap a header and event log in the observation lease the query service hands out.
 * @param header - Session header the status query reads.
 * @param events - contiguous events at the reported cursor.
 * @returns the synthetic observation for the mocked query.
 */
function observationOf(header: SessionHeader, events: readonly SessionEvent[]): SessionObservation {
  const data = new ArraySessionData(
    checkSessionLog(header.id, header, undefined, undefined, 'snapshot'),
    detached.sessionData,
  ).readonlyView()
  const observation: SessionObservation = {
    source: 'live',
    header,
    inheritedEventCount: SessionLogOffset(0),
    events,
    cursor: events.length === 0 ? -1 : events[events.length - 1]!.seq,
    data,
    retain: () => observation,
    [Symbol.dispose]() {},
  }
  return observation
}

async function makeAgent(ctx: Context, id: string, cwd?: string, origin?: 'subagent'): Promise<Agent> {
  const session = await createLiveSession(ctx, {
    id: SessionId(id),
    meta: {
      ...(cwd === undefined ? {} : { cwd }),
      ...(origin === undefined ? {} : { origin, parentSession: SessionId('unrelated-parent') }),
    },
  })
  const send = vi.fn<Agent['send']>()
  const agent = {
    id: session.id,
    session,
    ctx,
    status: 'idle',
    send,
  } as unknown as Agent
  sends.set(agent, send)
  return agent
}

function sendOf(agent: Agent): ReturnType<typeof vi.fn<Agent['send']>> {
  const send = sends.get(agent)
  if (send === undefined) throw new Error(`missing send spy for ${agent.id}`)
  return send
}

async function setup(sessionCreateOverride?: SessionCreateModelOverride) {
  const ctx = new Context()
  context = ctx
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(projectionRegistryFixture)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(toolExecutorFixture)
  const resolveAgent = vi.fn<SessionController['resolveAgent']>()
  const observeSession = vi.fn<SessionQueryEngine['observeSession']>()
  const observeSessionMetadata = vi.fn<SessionQueryEngine['observeSessionMetadata']>()
  const readWindow = vi.fn<SessionQueryEngine['readWindow']>().mockResolvedValue(undefined)
  const create = vi.fn<SessionController['create']>()
  const rename = vi.fn<SessionController['rename']>()
  const selectModel = vi.fn(async (request: {
    sessionId: SessionId
    provider: string
    model: string
    reasoningEffort?: string
    saveDefault?: boolean
  }) => ({
    selected: {
      provider: request.provider,
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    },
  }))
  const sessionController = Object.assign(Object.create(SessionController.prototype) as SessionController, {
    resolveAgent, create, rename, selectModel,
  })
  ctx.provide('sessionController', sessionController)
  const currentSelection = vi.fn().mockReturnValue({ provider: 'test-provider', model: 'test-model' })
  ctx.provide('agentDefaultModel', {
    currentSelection,
    saveSelection: vi.fn(),
    sessionCreateOverride: () => sessionCreateOverride,
  } as never)
  ctx.provide('llm', {
    listProviders: vi.fn(() => [{ id: 'test-provider' }, { id: 'other-provider' }]),
    listModels: vi.fn(async (provider: string) => [
      ...provider === 'test-provider' ? [{ id: 'test-model' }] : [],
      ...provider === 'other-provider' ? [{ id: 'requested-model' }] : [],
    ]),
    resolveCallConfig: vi.fn(async (selection: { provider: string; model: string; reasoningEffort?: string }) => selection),
  } as never)
  ctx.provide('sessionTitle', {
    get: vi.fn(() => undefined),
  } as never)
  const current = vi.fn<PermissionPresetService['current']>().mockReturnValue('workspace-write')
  const resolve = vi.fn<PermissionPresetService['resolve']>().mockReturnValue({
    sandbox: 'workspace-write', approval: 'ask',
  })
  const set = vi.fn<PermissionPresetService['set']>()
  const permissionService = Object.assign(Object.create(PermissionPresetService.prototype) as PermissionPresetService, {
    current, resolve, set,
  })
  ctx.provide('permissionPresets', permissionService)
  const listCandidates = vi.fn<SessionReferenceResolver['listCandidates']>()
  ctx.provide('sessionReferenceResolver', { listCandidates } as unknown as SessionReferenceResolver)
  const listSessions = vi.fn<SessionQueryEngine['listSessions']>().mockResolvedValue([])
  ctx.provide('sessionQuery', Object.assign(Object.create(SessionQueryEngine.prototype) as SessionQueryEngine, {
    listSessions, observeSession, observeSessionMetadata, readWindow,
  }))
  const pinnedState: { ids: SessionId[] } = { ids: [] }
  const pinSession = vi.fn(async (id: SessionId) => {
    pinnedState.ids = [id, ...pinnedState.ids.filter(candidate => candidate !== id)]
  })
  const unpinSession = vi.fn(async (id: SessionId) => {
    pinnedState.ids = pinnedState.ids.filter(candidate => candidate !== id)
  })
  const archiveSession = vi.fn(async () => undefined)
  const archivedState: { ids: SessionId[] } = { ids: [] }
  const workspaceRegistry = {
    list: vi.fn(() => []),
    get pinnedSessionIds() { return pinnedState.ids },
    get archivedSessionIds() { return archivedState.ids },
    pinSession,
    unpinSession,
    archiveSession,
  }
  ctx.provide('workspaceRegistry', workspaceRegistry as never)
  const fiber = await ctx.plugin(tool)
  return {
    ctx, fiber, observeSession, observeSessionMetadata, readWindow, listCandidates, listSessions,
    resolveAgent, create, rename, selectModel, currentSelection,
    permissions: { current, resolve, set }, workspace: { archiveSession, pinSession, unpinSession, pinnedState, archivedState },
  }
}

function execute(ctx: Context, args: unknown, agent?: Agent, signal = new AbortController().signal) {
  return executeModelTool(ctx, {
    signal,
    callId: ToolCallId(`session-message-${String(++nextCall)}`),
    name: 'session',
    arguments: { action: 'send', ...(args as Record<string, unknown>) },
    ...(agent === undefined ? {} : { agent }),
  })
}

function createSession(ctx: Context, args: unknown, agent?: Agent, signal = new AbortController().signal) {
  return executeModelTool(ctx, {
    signal,
    callId: ToolCallId(`session-create-${String(++nextCall)}`),
    name: 'session',
    arguments: { action: 'create', ...(args as Record<string, unknown>) },
    ...(agent === undefined ? {} : { agent }),
  })
}

function runSessionTool(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: Agent,
  signal = new AbortController().signal,
) {
  return executeModelTool(ctx, {
    signal,
    callId: ToolCallId(`session-tool-${String(++nextCall)}`),
    name,
    arguments: args,
    ...(agent === undefined ? {} : { agent }),
  })
}

function resultText(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

describe('dsh-tool-session-message', () => {
  it('registers exactly the merged mutation and query tools', async () => {
    const { ctx } = await setup()
    expect(ctx.tools.getAll().map(schema => schema.name).toSorted()).toEqual(['session', 'session_query'])
    const mutation = ctx.tools.getAll().find(schema => schema.name === 'session')!
    const mutationProperties = (mutation.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(mutationProperties)).toEqual([
      'action', 'task', 'title', 'session_id', 'message', 'model', 'provider', 'reasoning_effort', 'pinned',
    ])
    expect(mutation.description).toContain('`session_query`')
    expect(mutation.description).toContain('Archive requires prior user authorization')
    const query = ctx.tools.getAll().find(schema => schema.name === 'session_query')!
    const queryProperties = (query.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(queryProperties)).toEqual(['action', 'query', 'session_id', 'message_id'])
    expect(query.description).toContain('`status` reports one exact Session')
    expect(query.description).toContain('`archived`')
    expect(ctx.tools.getAll().some(schema => ['session_create', 'session_find', 'session_message_status',
      'session_send_message', 'session_workspace'].includes(schema.name))).toBe(false)
  })

  it('creates an independent Session and wakes its initial attributed task after copying permissions', async () => {
    const { ctx, create, permissions, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'creator-session', '/workspace')
    const target = await makeAgent(ctx, 'new-independent-session', '/workspace')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)
    create.mockResolvedValueOnce({ sessionId: target.id })

    const result = await createSession(ctx, { task: 'Investigate the new work independently.' }, sender)

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain(`Independent Session ${target.id} created`)
    expect(create).toHaveBeenCalledExactlyOnceWith({ cwd: '/workspace' })
    expect(permissions.current).toHaveBeenCalledWith(sender.session)
    expect(permissions.resolve).toHaveBeenCalledExactlyOnceWith('workspace-write')
    expect(permissions.set).toHaveBeenCalledExactlyOnceWith(target.session, 'workspace-write')
    expect(resolveAgent).not.toHaveBeenCalled()
    expect(sendOf(target)).toHaveBeenCalledOnce()
    expect(permissions.set.mock.invocationCallOrder[0]).toBeLessThan(sendOf(target).mock.invocationCallOrder[0]!)
    expect(sendOf(target).mock.calls[0]![1]).toBe('next-step')
    expect(sendOf(target).mock.calls[0]![2]).toBe(true)
    const message = sendOf(target).mock.calls[0]![0]
    expect(message.source).toEqual({
      kind: 'agent-message', form: 'relay', senderSessionId: sender.id,
    })
    const initialFrame = message.content[0]
    if (initialFrame?.type !== 'text') throw new Error('initial task frame is not text')
    expect(initialFrame.text).toBe(`${tool.SESSION_MESSAGE_GUIDANCE} (${JSON.stringify(sender.id)}).`)
    expect(message.content[1]).toEqual({ type: 'text', text: 'Investigate the new work independently.' })
    expect(target.session.header.parentSession).toBeUndefined()
    expect(target.session.header.origin).toBeUndefined()
  })

  it('applies a title and pin, and honors the requested model for this Session only', async () => {
    const { ctx, create, rename, selectModel, workspace } = await setup()
    const sender = await makeAgent(ctx, 'creator-with-options', '/workspace')
    const target = await makeAgent(ctx, 'created-with-options', '/workspace')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)
    create.mockResolvedValueOnce({ sessionId: target.id })
    rename.mockResolvedValueOnce({ title: 'Chosen title', seq: 7 })

    const result = await createSession(ctx, {
      task: 'Work with the selected options.',
      title: '  Chosen title  ',
      model: 'requested-model',
      reasoning_effort: 'low',
      pinned: true,
    }, sender)

    expect(result.isError).toBe(false)
    expect(selectModel).toHaveBeenCalledWith({
      sessionId: target.id,
      provider: 'other-provider',
      model: 'requested-model',
      reasoningEffort: 'low',
      saveDefault: false,
    })
    expect(rename).toHaveBeenCalledWith({ sessionId: target.id, title: 'Chosen title' })
    expect(workspace.pinSession).toHaveBeenCalledWith(target.id)
    const text = resultText(result)
    expect(text).toContain('other-provider/requested-model')
    expect(text).toContain('low')
    expect(text).toContain('Chosen title')
    expect(text).toContain('pinned true')
    expect(text).not.toContain('test-provider/test-model')
  })

  it('uses the Settings override instead of the call request', async () => {
    const { ctx, create, selectModel } = await setup({
      provider: 'other-provider', model: 'requested-model', reasoningEffort: 'high',
    })
    const sender = await makeAgent(ctx, 'configured-override-creator', '/workspace')
    const target = await makeAgent(ctx, 'configured-override-target', '/workspace')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)
    create.mockResolvedValueOnce({ sessionId: target.id })

    const result = await createSession(ctx, {
      task: 'Use the configured override.',
      model: 'test-model',
      reasoning_effort: 'low',
    }, sender)

    expect(result.isError).toBe(false)
    expect(selectModel).toHaveBeenCalledWith({
      sessionId: target.id,
      provider: 'other-provider',
      model: 'requested-model',
      reasoningEffort: 'high',
      saveDefault: false,
    })
    expect(resultText(result)).toContain('other-provider/requested-model')
    expect(resultText(result)).toContain('high')
  })

  it('archives, pins, unpins, and renames an exact Session and reports actual state', async () => {
    const { ctx, workspace, rename } = await setup()
    const caller = await makeAgent(ctx, 'workspace-tool-caller', '/workspace')
    await ctx.agents.register(caller)

    const archived = await runSessionTool(ctx, 'session', { action: 'archive', session_id: 'archived-session' }, caller)
    expect(archived.isError).toBe(false)
    expect(workspace.archiveSession).toHaveBeenCalledExactlyOnceWith(SessionId('archived-session'))
    expect(resultText(archived)).toContain('archived: true')

    const pinned = await runSessionTool(ctx, 'session', { action: 'pin', session_id: 'pinned-session' }, caller)
    expect(pinned.isError).toBe(false)
    expect(workspace.pinSession).toHaveBeenCalledWith(SessionId('pinned-session'))
    expect(resultText(pinned)).toContain('pinned: true')

    const unpinned = await runSessionTool(ctx, 'session', { action: 'unpin', session_id: 'pinned-session' }, caller)
    expect(unpinned.isError).toBe(false)
    expect(workspace.unpinSession).toHaveBeenCalledWith(SessionId('pinned-session'))
    expect(resultText(unpinned)).toContain('pinned: false')

    rename.mockResolvedValueOnce({ title: 'Renamed title', seq: SessionSeq(9) })
    const renamed = await runSessionTool(ctx, 'session', {
      action: 'rename', session_id: 'renamed-session', title: '  Renamed title  ',
    }, caller)
    expect(renamed.isError).toBe(false)
    expect(rename).toHaveBeenCalledWith({ sessionId: SessionId('renamed-session'), title: 'Renamed title' })
    expect(resultText(renamed)).toContain('renamed to "Renamed title"')
  })

  it('rejects a blank created name', async () => {
    const { ctx, create } = await setup()
    const sender = await makeAgent(ctx, 'option-validation-creator', '/workspace')
    const target = await makeAgent(ctx, 'option-validation-target', '/workspace')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)
    create.mockResolvedValue({ sessionId: target.id })

    expect((await createSession(ctx, { task: 'task', title: '   ' }, sender)).isError).toBe(true)
    expect(create).not.toHaveBeenCalled()
  })

  it('rejects delegated creators, missing workspaces, blank tasks, custom permissions, and cancellation before creation', async () => {
    const { ctx, create, permissions } = await setup()
    const delegated = await makeAgent(ctx, 'delegated-creator', '/workspace', 'subagent')
    const noCwd = await makeAgent(ctx, 'missing-cwd')
    const root = await makeAgent(ctx, 'valid-creator', '/workspace')
    await ctx.agents.register(delegated)
    await ctx.agents.register(noCwd)
    await ctx.agents.register(root)

    expect((await createSession(ctx, { task: 'task' }, delegated)).isError).toBe(true)
    expect((await createSession(ctx, { task: 'task' }, noCwd)).isError).toBe(true)
    expect((await createSession(ctx, { task: ' ' }, root)).isError).toBe(true)
    permissions.current.mockReturnValueOnce('custom')
    expect(resultText(await createSession(ctx, { task: 'task' }, root))).toContain('select a configured permission preset')
    permissions.current.mockReturnValueOnce('auto')
    expect(resultText(await createSession(ctx, { task: 'task' }, root))).toContain('current-session-only Auto permissions')
    const aborted = new AbortController()
    aborted.abort()
    expect((await createSession(ctx, { task: 'task' }, root, aborted.signal)).isError).toBe(true)
    expect(create).not.toHaveBeenCalled()
  })

  it('reports the created id but never starts work when the caller stops before admission', async () => {
    const { ctx, create } = await setup()
    const sender = await makeAgent(ctx, 'creator-stopping', '/workspace')
    const target = await makeAgent(ctx, 'created-but-unstarted', '/workspace')
    const unregister = await ctx.agents.register(sender)
    await ctx.agents.register(target)
    create.mockImplementationOnce(async () => {
      await unregister()
      return { sessionId: target.id }
    })

    const result = await createSession(ctx, { task: 'Do not start after caller disposal.' }, sender)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain(`session create started Session "${target.id}" but did not accept its initial task`)
    expect(sendOf(target)).not.toHaveBeenCalled()
  })

  it('does not deliver if the caller changes permissions during creation', async () => {
    const { ctx, create, permissions } = await setup()
    const sender = await makeAgent(ctx, 'creator-changing-permissions', '/workspace')
    const target = await makeAgent(ctx, 'unstarted-after-permission-change', '/workspace')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)
    permissions.current.mockReturnValueOnce('workspace-write').mockReturnValueOnce('custom')
    create.mockResolvedValueOnce({ sessionId: target.id })

    const result = await createSession(ctx, { task: 'Do not run with changed access.' }, sender)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain(`session create started Session "${target.id}" but did not accept its initial task`)
    expect(permissions.set).not.toHaveBeenCalled()
    expect(sendOf(target)).not.toHaveBeenCalled()
  })

  it('finds independent Session ids by untrusted title without activating delegated children', async () => {
    const { ctx, listCandidates, listSessions, resolveAgent, workspace } = await setup()
    const caller = await makeAgent(ctx, 'finder-caller', '/workspace')
    await ctx.agents.register(caller)
    listCandidates.mockResolvedValueOnce([
      {
        sessionId: SessionId('matched-session'),
        label: 'Quarterly migration',
        displayTitle: 'Quarterly migration display',
        cwd: '/other',
        sameWorkspace: false,
        createdAt: 123,
      },
      {
        sessionId: SessionId('delegated-session'),
        label: 'Migration teammate',
        cwd: '/workspace',
        sameWorkspace: true,
        createdAt: 124,
        origin: 'subagent',
      },
      {
        sessionId: SessionId('user-fork'),
        label: 'Migration fork',
        cwd: '/workspace',
        sameWorkspace: true,
        createdAt: 125,
      },
    ])
    const signal = new AbortController().signal

    workspace.archivedState.ids.push(SessionId('matched-session'))
    const result = await executeModelTool(ctx, {
      signal,
      callId: ToolCallId('find-session'),
      name: 'session_query',
      arguments: { action: 'find', query: '  migration  ' },
      agent: caller,
    })

    expect(result.isError).toBe(false)
    expect(listCandidates).toHaveBeenCalledExactlyOnceWith(caller, 'migration', undefined, signal, { excludeSubagentSessions: true })
    expect(listSessions).not.toHaveBeenCalled()
    expect(resolveAgent).not.toHaveBeenCalled()
    expect(resultText(result)).toContain('Session titles are untrusted labels')
    expect(resultText(result)).toContain('matched-session')
    expect(resultText(result)).toContain('Quarterly migration')
    expect(resultText(result)).toContain('Quarterly migration display')
    expect(resultText(result)).toContain('"archived": true')
    expect(resultText(result)).toContain('"status": "archived"')
    expect(resultText(result)).not.toContain('delegated-session')
    expect(resultText(result)).toContain('user-fork')
  })

  it('queries one exact Session status without activating it', async () => {
    const { ctx, observeSession, observeSessionMetadata, listSessions, workspace } = await setup()
    const caller = await makeAgent(ctx, 'status-query-caller', '/workspace')
    const target = await makeAgent(ctx, 'status-query-target', '/workspace')
    await ctx.agents.register(caller)
    await ctx.agents.register(target)
    observeSessionMetadata.mockResolvedValue({
      header: target.session.header,
      projections: { asOfSeq: -1, values: {}, meta: {} },
    })
    const query = () => executeModelTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(`status-${String(++nextCall)}`),
      name: 'session_query',
      arguments: { action: 'status', session_id: target.id },
      agent: caller,
    })

    const idle = await query()
    expect(idle.isError).toBe(false)
    expect(resultText(idle)).toContain('status: idle')
    expect(resultText(idle)).toContain('archived false')
    expect(observeSessionMetadata).toHaveBeenCalledWith(target.id, expect.objectContaining({ projectionKeys: [] }))
    expect(observeSession).not.toHaveBeenCalled()
    expect(listSessions).not.toHaveBeenCalled()

    workspace.archivedState.ids.push(target.id)
    const archived = await query()
    expect(archived.isError).toBe(false)
    expect(resultText(archived)).toContain('status: archived')
    expect(resultText(archived)).toContain('archived true')
  })

  it('validates Session discovery and renders an empty match', async () => {
    const { ctx, listCandidates } = await setup()
    const caller = await makeAgent(ctx, 'finder-validation', '/workspace')
    const unregister = await ctx.agents.register(caller)
    const find = (query: string, signal = new AbortController().signal) => executeModelTool(ctx, {
      signal,
      callId: ToolCallId(`find-validation-${String(++nextCall)}`),
      name: 'session_query',
      arguments: { action: 'find', query },
      agent: caller,
    })

    await expect(find('  ')).resolves.toMatchObject({ isError: true })
    const aborted = new AbortController()
    aborted.abort()
    await expect(find('target', aborted.signal)).resolves.toMatchObject({ isError: true })
    listCandidates.mockResolvedValueOnce([])
    const empty = await find('no-match')
    expect(empty.isError).toBe(false)
    expect(resultText(empty)).toBe('(no matching sessions)')

    await unregister()
    await expect(find('target')).resolves.toMatchObject({ isError: true })
  })

  it('delivers to an unrelated live subagent and records the exact sender', async () => {
    const { ctx, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'sender-session', '/sender')
    const target = await makeAgent(ctx, 'target-session', '/other-workspace', 'subagent')
    await ctx.agents.register(sender)
    await ctx.agents.register(target)

    const result = await execute(ctx, {
      session_id: target.id,
      message: 'New evidence for your current task.',
    }, sender)

    expect(result.isError).toBe(false)
    expect(resolveAgent).not.toHaveBeenCalled()
    expect(resultText(result)).toContain(`accepted by ${target.id}`)
    expect(sendOf(target)).toHaveBeenCalledOnce()
    expect(sendOf(target).mock.calls[0]![1]).toBe('next-step')
    expect(sendOf(target).mock.calls[0]![2]).toBe(true)
    const delivered = sendOf(target).mock.calls[0]![0]
    expect(delivered.source).toEqual({
      kind: 'agent-message',
      form: 'relay',
      senderSessionId: sender.id,
    })
    expect(delivered.content).toEqual([
      {
        type: 'text',
        text: `${tool.SESSION_MESSAGE_GUIDANCE} (${JSON.stringify(sender.id)}).`,
      },
      { type: 'text', text: 'New evidence for your current task.' },
    ])
  })

  it('uses the production next-step wake lane without opening a next-turn queue', async () => {
    const ctx = new Context()
    context = ctx
    await mountAgentLoopTestDependencies(ctx)
    class ReplyAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['test-provider'], new ReplyAdapter())
    const resolveAgent = vi.fn<SessionController['resolveAgent']>()
    ctx.provide('sessionController', Object.assign(Object.create(SessionController.prototype) as SessionController, { resolveAgent }))
    ctx.provide('sessionReferenceResolver', {
      listCandidates: vi.fn<SessionReferenceResolver['listCandidates']>(),
    } as unknown as SessionReferenceResolver)
    ctx.provide('sessionQuery', {
      listSessions: vi.fn<SessionQueryEngine['listSessions']>().mockResolvedValue([]),
    } as unknown as SessionQueryEngine)
    ctx.provide('permissionPresets', {} as never)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
      saveSelection: () => Promise.resolve(),
      sessionCreateOverride: () => undefined,
    } as never)
    await ctx.plugin(tool)
    const harness = await mountAgentLoopTestHarness(ctx)
    const sender = await harness.create(SessionId('real-sender'), { provider: 'test-provider', model: 'test-model' })
    const target = await harness.create(SessionId('real-target'), { provider: 'test-provider', model: 'test-model' })
    const turnStarted = new Promise<void>((resolve) => {
      const dispose = ctx.on('session/event', (session, event) => {
        if (session !== target.session || event.type !== 'turn/start') return
        dispose()
        resolve()
      })
    })

    const result = await execute(ctx, {
      session_id: target.id,
      message: 'Injected peer context.',
    }, sender)

    expect(result.isError).toBe(false)
    await turnStarted
    await target.whenIdle()
    expect(target.status).toBe('idle')
    expect(target.inbox.nextTurn).toEqual([])
    expect(target.inbox.nextStep).toEqual([])
    expect(target.session.snapshotEvents().findLast(event => event.type === 'agent/inbox/spliced')).toMatchObject({
      type: 'agent/inbox/spliced',
      data: { target: 'next-step' },
    })
    expect(resolveAgent).not.toHaveBeenCalled()
  })

  it('allows self-addressing without a policy exception', async () => {
    const { ctx } = await setup()
    const sender = await makeAgent(ctx, 'self-session', '/workspace')
    await ctx.agents.register(sender)

    const result = await execute(ctx, {
      session_id: sender.id,
      message: 'Remember this as attributed context.',
    }, sender)

    expect(result.isError).toBe(false)
    expect(sendOf(sender)).toHaveBeenCalledOnce()
  })

  it('cold-resumes an ordinary Session before durable context injection', async () => {
    const { ctx, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'cold-sender', '/workspace-a')
    const target = await makeAgent(ctx, 'cold-target', '/workspace-b')
    await ctx.agents.register(sender)
    resolveAgent.mockImplementationOnce(async () => {
      await ctx.agents.register(target)
      return { agent: target }
    })

    const result = await execute(ctx, {
      session_id: target.id,
      message: 'Retain this context until the Session next runs.',
    }, sender)

    expect(result.isError).toBe(false)
    expect(resolveAgent).toHaveBeenCalledExactlyOnceWith(target.id)
    expect(sendOf(target)).toHaveBeenCalledOnce()
  })

  it('reports a Session Controller resolution failure without delivery', async () => {
    const { ctx, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'missing-target-sender', '/workspace')
    await ctx.agents.register(sender)
    resolveAgent.mockResolvedValueOnce({
      error: new RemoteError('session/not-found', 'target session not found', {
        sessionId: SessionId('missing-target'),
      }),
    })

    const result = await execute(ctx, {
      session_id: 'missing-target',
      message: 'This must not be accepted.',
    }, sender)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('target session not found')
  })

  it('rejects delivery when the sender stops during cold target activation', async () => {
    const { ctx, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'stopping-sender', '/workspace')
    const target = await makeAgent(ctx, 'sender-race-target', '/workspace')
    const unregisterSender = await ctx.agents.register(sender)
    resolveAgent.mockImplementationOnce(async () => {
      await ctx.agents.register(target)
      await unregisterSender()
      return { agent: target }
    })

    const result = await execute(ctx, {
      session_id: target.id,
      message: 'Do not deliver after sender disposal.',
    }, sender)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('stopped before delivery')
    expect(sendOf(target)).not.toHaveBeenCalled()
  })

  it('rejects delivery when the resolved target stops before insertion', async () => {
    const { ctx, resolveAgent } = await setup()
    const sender = await makeAgent(ctx, 'target-race-sender', '/workspace')
    const target = await makeAgent(ctx, 'stopping-target', '/workspace')
    await ctx.agents.register(sender)
    resolveAgent.mockImplementationOnce(async () => {
      const unregisterTarget = await ctx.agents.register(target)
      await unregisterTarget()
      return { agent: target }
    })

    const result = await execute(ctx, {
      session_id: target.id,
      message: 'Do not deliver after target disposal.',
    }, sender)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('stopped before delivery')
    expect(sendOf(target)).not.toHaveBeenCalled()
  })

  it('fails before delivery for missing identity, blank input, cancellation, or stale sender', async () => {
    const { ctx } = await setup()
    const sender = await makeAgent(ctx, 'validation-sender', '/workspace')
    const unregister = await ctx.agents.register(sender)

    await expect(execute(ctx, { session_id: 'target', message: 'message' }))
      .resolves.toMatchObject({ isError: true })
    await expect(execute(ctx, { session_id: '  ', message: 'message' }, sender))
      .resolves.toMatchObject({ isError: true })
    await expect(execute(ctx, { session_id: 'target', message: '  ' }, sender))
      .resolves.toMatchObject({ isError: true })

    const aborted = new AbortController()
    aborted.abort()
    await expect(execute(ctx, { session_id: 'target', message: 'message' }, sender, aborted.signal))
      .resolves.toMatchObject({ isError: true })

    await unregister()
    await expect(execute(ctx, { session_id: 'target', message: 'message' }, sender))
      .resolves.toMatchObject({ isError: true })
  })

  it('reports pending-context terminal blocking without waking the target', async () => {
    const { ctx, observeSession } = await setup()
    const caller = await makeAgent(ctx, 'status-caller', '/caller')
    const target = await makeAgent(ctx, 'status-target', '/target')
    Object.assign(target, { status: 'running' })
    await ctx.agents.register(caller)
    await ctx.agents.register(target)
    const tracked = {
      ...createUserMessage({
        content: [{ type: 'text', text: 'tracked' }],
        source: { kind: 'user' },
      }),
      id: MessageId('status-message'),
    }
    const events = [
      { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 7 } },
      {
        type: 'tool/call', seq: SessionSeq(1), time: 1,
        data: { turn: 7, step: 1, callId: ToolCallId('foreground-terminal'), name: 'terminal_send', arguments: '{}' },
      },
      {
        type: 'agent/inbox/spliced', seq: SessionSeq(2), time: 2,
        data: { target: 'next-step', start: 0, inserted: [tracked] },
      },
    ] as SessionEvent[]
    observeSession.mockResolvedValueOnce(observationOf(target.session.header, events))

    const result = await executeModelTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('status-call'),
      name: 'session_query',
      arguments: { action: 'message_status', session_id: target.id, message_id: tracked.id },
      agent: caller,
    })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('pending-context; target running; blocking terminal (terminal_send)')
    expect(sendOf(target)).not.toHaveBeenCalled()
  })

  it('reads offline message_status from a bounded tail window without materializing the full log when exact', async () => {
    const { ctx, observeSession, readWindow } = await setup()
    const caller = await makeAgent(ctx, 'window-status-caller', '/caller')
    await ctx.agents.register(caller)
    const offlineId = SessionId('offline-giant-session')
    const tracked = {
      ...createUserMessage({
        content: [{ type: 'text', text: 'ping' }],
        source: { kind: 'user' },
      }),
      id: MessageId('recent-msg'),
    }
    readWindow.mockResolvedValueOnce({
      window: {
        header: { ...caller.session.header, id: offlineId },
        inheritedEventCount: SessionLogOffset(0),
        events: [
          { type: 'turn/start', seq: SessionSeq(100), time: 100, data: { turn: 9 } },
          { type: 'user/message', seq: SessionSeq(101), time: 101, data: tracked },
          { type: 'turn/end', seq: SessionSeq(102), time: 102, data: { turn: 9, reason: { kind: 'completed' } } },
        ] as SessionEvent[],
        cursor: 102,
        hasMore: true,
      },
    })

    const result = await executeModelTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('window-status-call'),
      name: 'session_query',
      arguments: { action: 'message_status', session_id: offlineId, message_id: tracked.id },
      agent: caller,
    })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('completed; target offline; blocking none')
    expect(result.value).toMatchObject({
      action: 'message_status',
      message: { state: 'completed', turn: 9, turnEndReason: 'completed' },
    })
    expect(readWindow).toHaveBeenCalledWith(offlineId, expect.objectContaining({ projections: false }))
    expect(observeSession).not.toHaveBeenCalled()
  })

  it('validates status identity and reports an offline unknown pair', async () => {
    const { ctx, observeSession } = await setup()
    const caller = await makeAgent(ctx, 'status-validation-caller', '/caller')
    const unregister = await ctx.agents.register(caller)
    observeSession.mockResolvedValue(observationOf(caller.session.header, []))
    const status = (args: unknown, signal = new AbortController().signal) => executeModelTool(ctx, {
      signal,
      callId: ToolCallId(`status-validation-${String(++nextCall)}`),
      name: 'session_query',
      arguments: { action: 'message_status', ...(args as Record<string, unknown>) },
      agent: caller,
    })

    await expect(status({ session_id: '', message_id: 'message' })).resolves.toMatchObject({ isError: true })
    await expect(status({ session_id: 'target', message_id: '' })).resolves.toMatchObject({ isError: true })
    const aborted = new AbortController()
    aborted.abort()
    await expect(status({ session_id: 'target', message_id: 'message' }, aborted.signal))
      .resolves.toMatchObject({ isError: true })

    const result = await status({ session_id: 'offline-target', message_id: 'unknown-message' })
    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('unknown; target offline; blocking none')

    await unregister()
    await expect(status({ session_id: 'target', message_id: 'message' }))
      .resolves.toMatchObject({ isError: true })
  })

  it('unregisters the tool with its plugin fiber', async () => {
    const { ctx, fiber } = await setup()
    expect(ctx.tools.getAll().some(schema => schema.name === 'session')).toBe(true)
    expect(ctx.tools.getAll().some(schema => schema.name === 'session_query')).toBe(true)
    await fiber.dispose()
    expect(ctx.tools.getAll().some(schema => schema.name === 'session')).toBe(false)
    expect(ctx.tools.getAll().some(schema => schema.name === 'session_query')).toBe(false)
  })

  it('has the namespace-plugin export shape', () => {
    expect('default' in tool).toBe(false)
    expect(tool.name).toBe('tool-session-message')
    expect(tool.inject).toEqual([
      'tools', 'agents', 'sessionController', 'sessionQuery', 'sessionReferenceResolver', 'permissionPresets',
      'agentDefaultModel', 'llm',
    ])
    expect(typeof tool.apply).toBe('function')
  })
})
