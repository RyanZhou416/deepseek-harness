import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { CodexAdapter } from '../src/providers/codex.js'
import { AccountTokenManager } from '../src/providers/accounts.js'
import type { CodexSession } from '../src/auth/store.js'
import { ToolCallId } from '../src/compat.js'

function codexTokens(session: CodexSession): AccountTokenManager<CodexSession> {
  return new AccountTokenManager<CodexSession>({
    provider: 'codex',
    displayName: 'test',
    makeOptions: () => ({ preemptMs: 0, refresh: async () => session, isPermanent: () => false }),
    io: {
      list: async () => [{ key: 'acct', session }],
      get: async () => session,
      save: async () => {},
      remove: async () => {},
    },
  })
}

test('CodexAdapter captures encrypted reasoning items and replays them ahead of matching tool calls', async () => {
  const session: CodexSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    accountId: 'ws-1',
    expiresAt: Date.now() + 86_400_000,
  }
  const bodies: Array<{ input: Array<Record<string, unknown>> }> = []
  let turn = 0
  const adapter = new CodexAdapter({
    tokens: codexTokens(session),
    models: [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }],
    discovery: false,
    streamIdleTimeoutMs: 10_000,
    fetchFn: async (_url, init) => {
      turn += 1
      bodies.push(JSON.parse(String(init?.body)) as { input: Array<Record<string, unknown>> })
      if (turn === 1) {
        const sse = [
          'data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"thinking"}],"encrypted_content":"enc_payload_1","status":"completed"}}',
          'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"bash","arguments":""}}',
          'data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{}"}',
          'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"bash","arguments":"{}"}}',
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5}}}',
          'data: [DONE]',
        ].join('\n\n') + '\n\n'
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const sse = [
        'data: {"type":"response.output_text.delta","delta":"done"}',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":3}}}',
        'data: [DONE]',
      ].join('\n\n') + '\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })

  const sid = 'sess-replay-1' as NonNullable<GenerateOptions['sessionId']>
  const turn1: GenerateOptions = {
    provider: 'codex',
    model: 'gpt-5.1-codex',
    sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }] as GenerateOptions['messages'],
  }
  for await (const _chunk of adapter.streamAccount(turn1, 'acct')) { /* drain */ }

  const turn2: GenerateOptions = {
    provider: 'codex',
    model: 'gpt-5.1-codex',
    sessionId: sid,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'bash', arguments: '{}' }] },
      { role: 'tool', toolCallId: ToolCallId('call_1'), content: [{ type: 'text', text: 'ok' }] },
    ] as GenerateOptions['messages'],
  }
  for await (const _chunk of adapter.streamAccount(turn2, 'acct')) { /* drain */ }

  const input2 = bodies[1]!.input
  const reasoningIdx = input2.findIndex(item => item.type === 'reasoning' && item.encrypted_content === 'enc_payload_1')
  const callIdx = input2.findIndex(item => item.type === 'function_call' && item.call_id === 'call_1')
  assert.ok(reasoningIdx >= 0, 'encrypted reasoning item must be replayed on turn 2')
  assert.ok(callIdx > reasoningIdx, 'replayed reasoning item must precede its function_call')

  // clearReplayState drops the captured reasoning so subsequent requests send none.
  adapter.clearReplayState()
  for await (const _chunk of adapter.streamAccount(turn2, 'acct')) { /* drain */ }
  const input3 = bodies[2]!.input
  assert.equal(input3.some(item => item.type === 'reasoning'), false)
})

test('CodexAdapter does NOT spend reset credits on a reset-less 429 enforcement refusal', async () => {
  const session: CodexSession = {
    accessToken: 'at',
    refreshToken: 'rt',
    accountId: 'ws-1',
    expiresAt: Date.now() + 86_400_000,
  }
  let recoverCalls = 0
  let requests = 0
  const adapter = new CodexAdapter({
    tokens: codexTokens(session),
    models: [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }],
    discovery: false,
    streamIdleTimeoutMs: 10_000,
    recoverQuota: async () => { recoverCalls += 1; return true },
    fetchFn: async () => {
      requests += 1
      // Reset-less 429 (no resets_in_seconds, no retry-after): treated as final refusal.
      return new Response('{"error":{"message":"account restricted"}}', { status: 429 })
    },
  })

  await assert.rejects(async () => {
    for await (const _chunk of adapter.streamAccount({ provider: 'codex', model: 'gpt-5.1-codex', messages: [] }, 'acct')) { /* drain */ }
  })
  assert.equal(recoverCalls, 0, 'must not call recoverQuota on a final refusal without reset window')
  assert.equal(requests, 1, 'must not retry after a final refusal')
})