import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import type SessionReferenceResolver from '@deepseek-ai/dsh-session-reference'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ToolSessionMessage from '../src/index.ts'
import { executeModelTool } from './execute-call.ts'
import { projectionRegistryFixture, toolExecutorFixture } from './host-services.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('tool-session-message through a real Loader composition', () => {
  it('loads from cordis.yml and delivers attributed model-visible content', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tool-session-message-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      '- name: fixture-session-data',
      "- name: '@deepseek-ai/dsh-session-store'",
      '- name: fixture-session-projections',
      "- name: '@deepseek-ai/dsh-agent'",
      "- name: '@deepseek-ai/dsh-system-prompt'",
      "- name: '@deepseek-ai/dsh-tools'",
      '- name: fixture-tool-executor',
      '- name: fixture-session-controller',
      '- name: fixture-session-reference',
      '- name: fixture-session-query',
      '- name: fixture-permission-presets',
      '- name: fixture-agent-default-model',
      '- name: fixture-llm',
      "- name: '@deepseek-ai/dsh-tool-session-message'",
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    context.loader.internal = Object.assign(Object.create(null) as NonNullable<typeof context.loader.internal>, {
      version: 'v2',
      async import(specifier: string) {
        switch (specifier) {
          case '@deepseek-ai/dsh-session-store': return { default: SessionStore }
          case 'fixture-session-data': return { default: MemorySessionDataService }
          case '@deepseek-ai/dsh-agent': return { default: AgentRegistry }
          case '@deepseek-ai/dsh-system-prompt': return { default: SystemPrompt }
          case '@deepseek-ai/dsh-tools': return { default: ToolRuntime }
          case '@deepseek-ai/dsh-tool-session-message': return ToolSessionMessage
          case 'fixture-session-projections': return projectionRegistryFixture
          case 'fixture-tool-executor': return toolExecutorFixture
          case 'fixture-session-controller':
            return {
              name: 'fixture-session-controller',
              apply(ctx: Context) {
                ctx.provide('sessionController', {
                  resolveAgent: () => Promise.reject(new Error('fixture should use the live target')),
                } as unknown as SessionController)
              },
            }
          case 'fixture-session-reference':
            return {
              name: 'fixture-session-reference',
              apply(ctx: Context) {
                ctx.provide('sessionReferenceResolver', {
                  listCandidates: () => Promise.resolve([]),
                } as unknown as SessionReferenceResolver)
              },
            }
          case 'fixture-session-query':
            return {
              name: 'fixture-session-query',
              apply(ctx: Context) {
                // Register as a real Cordis Service so Cordis enforces `inject: [..., 'sessionQuery']` strictly.
                class FixtureSessionQuery extends Service {
                  static readonly inject = ['sessions']
                  constructor(serviceCtx: Context) {
                    super(serviceCtx, 'sessionQuery')
                  }
                  listSessions = () => Promise.resolve([])
                  readWindow = () => Promise.resolve(undefined)
                  observeSessionMetadata = (sessionId: SessionId) => {
                    const live = this.ctx.sessions.get(sessionId)
                    if (live === undefined) return Promise.reject(new Error(`missing session ${sessionId}`))
                    return Promise.resolve({
                      header: live.header,
                      projections: { asOfSeq: -1, values: {}, meta: {} },
                    })
                  }
                  observeSession = async (sessionId: SessionId) => {
                    const live = this.ctx.sessions.get(sessionId)
                    if (live === undefined) throw new Error(`missing session ${sessionId}`)
                    return {
                      header: live.header,
                      events: await live.readEvents(),
                      [Symbol.dispose]: () => {},
                    }
                  }
                }
                ctx.plugin(FixtureSessionQuery)
              },
            }
          case 'fixture-permission-presets':
            return {
              name: 'fixture-permission-presets',
              apply(ctx: Context) { ctx.provide('permissionPresets', {} as never) },
            }
          case 'fixture-agent-default-model':
            return {
              name: 'fixture-agent-default-model',
              apply(ctx: Context) {
                ctx.provide('agentDefaultModel', {
                  currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
                  saveSelection: () => Promise.resolve(),
                  sessionCreateOverride: () => undefined,
                } as never)
              },
            }
          case 'fixture-llm':
            return {
              name: 'fixture-llm',
              apply(ctx: Context) {
                ctx.provide('llm', {
                  listProviders: () => [],
                  listModels: () => Promise.resolve([]),
                  resolveCallConfig: (selection: unknown) => Promise.resolve(selection),
                } as never)
              },
            }
          default: throw new Error(`unexpected Loader import: ${specifier}`)
        }
      },
    })
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    expect(context.tools.getAll().map(schema => schema.name).toSorted()).toEqual([
      'session',
      'session_query',
    ])

    const senderSession = await createLiveSession(context, { id: SessionId('loader-sender'), meta: { cwd: '/sender' } })
    const targetSession = await createLiveSession(context, { id: SessionId('loader-target'), meta: { cwd: '/target' } })
    const sender = { id: senderSession.id, session: senderSession, status: 'idle', ctx: context } as Agent
    const send = vi.fn<Agent['send']>()
    const target = {
      id: targetSession.id,
      session: targetSession,
      status: 'idle',
      ctx: context,
      send,
    } as unknown as Agent
    await context.agents.register(sender)
    await context.agents.register(target)

    const result = await executeModelTool(context, {
      signal: new AbortController().signal,
      callId: ToolCallId('loader-session-message'),
      name: 'session',
      arguments: { action: 'send', session_id: target.id, message: 'Loader-composed delivery.' },
      agent: sender,
    })

    expect(result.isError).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![1]).toBe('next-step')
    expect(send.mock.calls[0]![2]).toBe(true)
    const message = send.mock.calls[0]![0]
    expect(message.source).toEqual({
      kind: 'agent-message',
      form: 'relay',
      senderSessionId: sender.id,
    })
    expect(message.content).toContainEqual({ type: 'text', text: 'Loader-composed delivery.' })

    // Regression: real Cordis Service access via `ctx.sessionQuery` must succeed under Loader isolation.
    const statusResult = await executeModelTool(context, {
      signal: new AbortController().signal,
      callId: ToolCallId('loader-session-status'),
      name: 'session_query',
      arguments: { action: 'status', session_id: target.id },
      agent: sender,
    })
    expect(statusResult.isError).toBe(false)
    expect(statusResult.content[0]?.type).toBe('text')
    expect(statusResult.content[0]?.type === 'text' ? statusResult.content[0].text : '')
      .toContain(`Session ${target.id} status: idle`)

    const msgStatusResult = await executeModelTool(context, {
      signal: new AbortController().signal,
      callId: ToolCallId('loader-message-status'),
      name: 'session_query',
      arguments: { action: 'message_status', session_id: target.id, message_id: 'missing-msg' },
      agent: sender,
    })
    expect(msgStatusResult.isError).toBe(false)
    expect(msgStatusResult.content[0]?.type).toBe('text')
    expect(msgStatusResult.content[0]?.type === 'text' ? msgStatusResult.content[0].text : '')
      .toContain('session message missing-msg: unknown')
  })
})
