import assert from 'node:assert/strict'
import test from 'node:test'

import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { BETA_REGISTRY_2_1_288, CLAUDE_CODE_2_1_288_PROFILE } from '@tormentalabs/claude-code-wire-compat'
import type { BuiltClaudeCodeRequest } from '@tormentalabs/claude-code-wire-compat'
import type { ClaudeSession } from '../src/auth/store.js'
import { supportsMidConversationSystem } from '../src/providers/claude.js'
import { buildClaudeWireRequest } from '../src/providers/claude-wire.js'
import { toAnthropicMessages } from '../src/translate/anthropic.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'

/** An opening instruction (belongs in `system`), a turn, then mid-conversation context. */
function conversation(): TranslatableMessage[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'opening instruction' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'system', content: [{ type: 'text', text: 'mid-conversation context' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ]
}

test('a capable model receives mid-conversation context as a system message', () => {
  const wire = toAnthropicMessages(conversation(), 'claude-opus-5', true)

  // The opening instruction is the operator's, and the system slot owns it.
  assert.equal(wire.some(message => message.role === 'system' && message.content === 'opening instruction'), false)

  const system = wire.filter(message => message.role === 'system')
  assert.equal(system.length, 1)
  // The client sends the text as a plain string and clears it after the next user turn,
  // rather than folding it into another message.
  assert.equal(system[0]?.content, 'mid-conversation context')
  assert.equal(system[0]?.clear_at, 'next_user_message')
  assert.deepEqual(wire.map(message => message.role), ['user', 'system', 'assistant', 'user'])
})

test('a model without the capability keeps the reminder-block fallback', () => {
  const wire = toAnthropicMessages(conversation(), 'claude-opus-5', false)

  assert.equal(wire.filter(message => message.role === 'system').length, 0)
  const reminder = wire.find(message => message.role === 'user' && Array.isArray(message.content)
    && message.content.some(block => block.type === 'text' && block.text.includes('mid-conversation context')))
  assert.ok(reminder, 'the text still reaches the request')
  const text = (reminder.content as readonly { type: string; text?: string }[])
    .map(block => block.text ?? '')
    .join('')
  assert.match(text, /<system-reminder>mid-conversation context<\/system-reminder>/)
})

test('two adjacent system messages use the reminder form', () => {
  const wire = toAnthropicMessages([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'system', content: [{ type: 'text', text: 'note' }] },
    { role: 'system', content: [{ type: 'text', text: 'another note' }] },
    { role: 'user', content: [{ type: 'text', text: 'two' }] },
  ], 'claude-opus-5', true)

  // Neither is sandwiched between a user and an assistant, so both become
  // user-role reminders rather than a system role the provider refuses.
  assert.deepEqual(wire.map(message => message.role), ['user'])
  assert.match(JSON.stringify(wire), /<system-reminder>note<\/system-reminder>/)
  assert.match(JSON.stringify(wire), /<system-reminder>another note<\/system-reminder>/)
})

test('a system message after a user but before another user uses the reminder form', () => {
  const wire = toAnthropicMessages([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'system', content: [{ type: 'text', text: 'persona update' }] },
    { role: 'user', content: [{ type: 'text', text: 'two' }] },
  ], 'claude-opus-5', true)

  assert.deepEqual(wire.map(message => message.role), ['user'])
  assert.match(JSON.stringify(wire), /<system-reminder>persona update<\/system-reminder>/)
})

test('a system message after an assistant text uses the reminder form', () => {
  const wire = toAnthropicMessages([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
    { role: 'system', content: [{ type: 'text', text: 'apply patch guidance' }] },
    { role: 'user', content: [{ type: 'text', text: 'three' }] },
  ], 'claude-opus-5', true)

  assert.deepEqual(wire.map(message => message.role), ['user', 'assistant', 'user'])
  assert.match(JSON.stringify(wire), /<system-reminder>apply patch guidance<\/system-reminder>/)
})

test('dated and dotted ids normalize to the same catalogue decision', () => {
  // The compat builder normalizes dated suffixes and dotted versions before its catalogue lookup;
  // this route must make the same decision or it sends a system-role message the beta cannot cover.
  assert.equal(supportsMidConversationSystem('claude-sonnet-4-5-20250929'), false)
  assert.equal(supportsMidConversationSystem('claude-opus-5-20260101'), true)
  assert.equal(supportsMidConversationSystem('claude-opus-4.8'), true)
  assert.equal(supportsMidConversationSystem('claude-sonnet-5-20260101'), true)
})

test('the pinned catalogue decides the capability for every model and its 1M-marked id', () => {
  // The capability was a duplicated local list until the catalogue became the source. Pin the
  // whole catalogue rather than a few names, and pin the marker: the request-time `[1m]` suffix
  // is not part of the catalogue key, so it never changes the answer either way.
  for (const [model, entry] of Object.entries(CLAUDE_CODE_2_1_288_PROFILE.supportedModels)) {
    const capable = entry.capabilities.includes('mid_conv_system')
    assert.equal(supportsMidConversationSystem(model), capable, `${model} follows its catalogue entry`)
    assert.equal(supportsMidConversationSystem(`${model}[1m]`), capable, `${model} keeps its entry under the marker`)
  }
})

test('Sonnet 5, Sonnet 5.5 and Opus 5.5 accept the mid-conversation form', () => {
  // The duplicated list this replaced admitted no Sonnet and no 5.5 entry.
  for (const model of [
    'claude-sonnet-5',
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-opus-4-8',
    'claude-opus-5',
    'claude-fable-5',
    'claude-fable-5-1',
    'claude-mythos-5-1',
  ]) {
    assert.equal(supportsMidConversationSystem(model), true, model)
    assert.equal(supportsMidConversationSystem(`${model}[1m]`), true, `${model} stays capable under the marker`)
  }
  // Mythos 5 is catalogued with an empty capability list, which the catalogue reads as a
  // denial even though the library predicate fallback would admit the id.
  for (const model of [
    'claude-mythos-5',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-sonnet-4-5',
    'claude-haiku-4-5',
    'claude-3-5-haiku',
  ]) {
    assert.equal(supportsMidConversationSystem(model), false, model)
    assert.equal(supportsMidConversationSystem(`${model}[1m]`), false, `${model} stays incapable under the marker`)
  }
})

test('a marked capable model gets the mid-conversation form from the same predicate', () => {
  // The caller answers with the marker-stripped predicate, so a marked id cannot send the
  // in-history form without the beta the builder composes for the plain id.
  const wire = toAnthropicMessages(conversation(), 'claude-sonnet-5[1m]', true)
  assert.deepEqual(wire.map(message => message.role), ['user', 'system', 'assistant', 'user'])
  assert.equal(wire[1]?.clear_at, 'next_user_message')
})

/** One account session; this test never reaches the transport. */
const SESSION: ClaudeSession = {
  // A realistic token is never a substring of another header value, which the builder's
  // token-isolation check refuses.
  accessToken: 'synthetic-access-token-0123456789abcdef0123456789abcdef0123456789abcdef',
  refreshToken: 'refresh-token',
  expiresAt: Date.now() + 3_600_000,
  scopes: 'user:inference',
  accountUuid: 'uuid-1',
  deviceId: 'dev-1',
  subscriptionType: 'max',
}

/** The client declares its session as a UUID in both places it appears. */
const WIRE_SESSION_ID = '11111111-1111-4111-8111-111111111111'

test('a built request keeps clear_at through the cache-control pass and composes its beta', async () => {
  // The pass runs with caching enabled, exactly as the route sends every request, and rebuilds
  // each message to strip its blocks' cache_control. `clear_at` is the message's own field, so
  // dropping it would leave the wire declaring a beta whose body field is absent.
  const options: GenerateOptions = {
    provider: 'claude',
    model: 'claude-opus-5',
    messages: conversation() as never,
    system: 'be terse',
  }
  const built = await buildClaudeWireRequest(
    options,
    SESSION,
    conversation(),
    32_000,
    undefined,
    undefined,
    { sessionId: WIRE_SESSION_ID, atisPin: undefined, previousRequestId: undefined },
    'acct',
  )

  const body = JSON.parse(built.body) as {
    messages: { role: string; content: unknown; clear_at?: string }[]
  }
  const system = body.messages.filter(message => message.role === 'system')
  assert.equal(system.length, 1)
  const systemMessage = system[0]
  assert.ok(systemMessage)
  assert.equal(systemMessage.content, 'mid-conversation context')
  assert.equal(systemMessage.clear_at, 'next_user_message')
  assert.deepEqual(Object.keys(systemMessage), ['role', 'content', 'clear_at'])
  assert.equal('cache_control' in systemMessage, false, 'no breakpoint is placed on the system message')

  // The pass still places its single message breakpoint on the newest user block.
  const newest = body.messages.at(-1)
  assert.ok(newest)
  assert.equal(newest.role, 'user')
  const content = newest.content
  assert.ok(Array.isArray(content), 'the newest user message carries blocks')
  const lastBlock = content.at(-1)
  assert.ok(lastBlock !== null && typeof lastBlock === 'object')
  assert.equal((lastBlock as { text?: string }).text, 'again')
  // The breakpoint's ttl follows the session's scope grant; this case pins its placement.
  assert.equal((lastBlock as { cache_control?: { type?: string } }).cache_control?.type, 'ephemeral')

  const beta = String(built.headers.find(([name]) => name.toLowerCase() === 'anthropic-beta')?.[1] ?? '')
  assert.equal(
    beta.split(',').map(value => value.trim()).includes(BETA_REGISTRY_2_1_288.MID_CONVERSATION_SYSTEM_CLEAR_AT.header),
    true,
    'the request declares the beta that carries the field',
  )
})

/** Whether a built body carries the later system text as its own system-role message. */
function hasInHistorySystemMessage(body: {
  messages: { role: string; content: unknown }[]
}): boolean {
  return body.messages.some(message => message.role === 'system' && message.content === 'mid-conversation context')
}

/** Whether the request's `anthropic-beta` header carries one registry header. */
function declaresBeta(built: BuiltClaudeCodeRequest, header: string): boolean {
  const beta = String(built.headers.find(([name]) => name.toLowerCase() === 'anthropic-beta')?.[1] ?? '')
  return beta.split(',').map(value => value.trim()).includes(header)
}

test('the 1M rows and a discovered id keep the body form and the beta in agreement', async () => {
  // One predicate answers both halves: the builder composes the header from the resolved id and
  // this route decides the body form from the same function. A disagreement leaves a request with
  // a beta whose body field is missing, or a system-role message no beta covers.
  const models = [
    // The four 1M rows the catalogue lists. None of their plain ids carries `mid_conv_system`.
    'claude-sonnet-4-0[1m]',
    'claude-sonnet-4-5[1m]',
    'claude-sonnet-4-6[1m]',
    'claude-opus-4-6[1m]',
    // A discovery-appended id the pinned catalogue does not name.
    'claude-sonnet-6[1m]',
  ]

  for (const model of models) {
    const options: GenerateOptions = {
      provider: 'claude',
      model,
      messages: conversation() as never,
      system: 'be terse',
    }
    const built = await buildClaudeWireRequest(
      options,
      SESSION,
      conversation(),
      32_000,
      undefined,
      undefined,
      { sessionId: WIRE_SESSION_ID, atisPin: undefined, previousRequestId: undefined },
      'acct',
    )
    const body = JSON.parse(built.body) as { messages: { role: string; content: unknown }[] }
    const inHistory = hasInHistorySystemMessage(body)
    const systemBeta = declaresBeta(built, BETA_REGISTRY_2_1_288.MID_CONVERSATION_SYSTEM.header)
    const clearAtBeta = declaresBeta(built, BETA_REGISTRY_2_1_288.MID_CONVERSATION_SYSTEM_CLEAR_AT.header)

    assert.equal(inHistory, systemBeta, `${model}: body form and mid-conversation beta agree`)
    assert.equal(clearAtBeta, systemBeta, `${model}: the clear_at beta accompanies the system beta`)
    assert.equal(inHistory, supportsMidConversationSystem(model), `${model}: the route uses the shared predicate`)
  }
})
