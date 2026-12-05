import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { isAtOrBeforeBoundary, withDropBlock } from '../src/providers/claude-wire.js'
import { toAnthropicMessages } from '../src/translate/anthropic.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'

test('the recovery directive adds the beta and the drop_block field to the built body', () => {
  const built = {
    body: JSON.stringify({ thinking: { type: 'adaptive', budget_tokens: 1024 }, messages: [] }),
    headers: [['anthropic-beta', 'oauth-2025-04-20']] as const,
  }
  const recovered = withDropBlock(built)
  const body = JSON.parse(recovered.body)
  assert.deepEqual(body.thinking.block_binding, { prefix_mismatch_behavior: 'drop_block' })
  assert.equal(body.thinking.type, 'adaptive')
  const beta = recovered.headers.find(([name]) => name === 'anthropic-beta')?.[1]
  assert.equal(beta, 'oauth-2025-04-20,thinking-binding-controls-2026-08-01')
})

test('an already declared beta is not repeated', () => {
  const built = {
    body: JSON.stringify({ thinking: { type: 'adaptive' } }),
    headers: [['anthropic-beta', 'thinking-binding-controls-2026-08-01,oauth-2025-04-20']] as const,
  }
  const recovered = withDropBlock(built)
  assert.equal(recovered.headers[0][1], 'thinking-binding-controls-2026-08-01,oauth-2025-04-20')
})

test('a request without a thinking parameter cannot carry the directive', () => {
  assert.throws(() => withDropBlock({ body: JSON.stringify({ messages: [] }), headers: [] }), /no thinking parameter/)
})

test('a boundary orders message ids and excludes later messages', () => {
  assert.equal(isAtOrBeforeBoundary('{{message:2}}', '{{message:9}}'), true)
  assert.equal(isAtOrBeforeBoundary('{{message:9}}', '{{message:9}}'), true)
  assert.equal(isAtOrBeforeBoundary('{{message:10}}', '{{message:9}}'), false)
  assert.equal(isAtOrBeforeBoundary(undefined, '{{message:9}}'), false)
  assert.equal(isAtOrBeforeBoundary('{{message:2}}', undefined), false)
})

const signedReasoning = {
  role: 'assistant',
  id: MessageId('{{message:7}}'),
  content: [
    { type: 'reasoning', text: 'the earlier reasoning' },
    { type: 'text', text: 'the earlier answer' },
  ],
  source: {
    kind: 'model',
    provider: 'claude',
    model: 'claude-opus-5-5',
    replayState: {
      response: { kind: 'claude', version: 1 },
      blocks: [{ signature: 'recorded-signature' }],
    },
  } as Message['source'],
} satisfies TranslatableMessage

test('a message at or before the boundary loses its replayed thinking block', () => {
  const kept = toAnthropicMessages([signedReasoning], 'claude-opus-5-5')
  const keptBlocks = kept[0].content
  assert.ok(Array.isArray(keptBlocks))
  assert.ok(keptBlocks.some(block => block.type === 'thinking'))

  const dropped = toAnthropicMessages(
    [signedReasoning],
    'claude-opus-5-5',
    false,
    message => isAtOrBeforeBoundary(message.id === undefined ? undefined : String(message.id), '{{message:7}}'),
  )
  const droppedBlocks = dropped[0].content
  assert.ok(Array.isArray(droppedBlocks))
  assert.ok(!droppedBlocks.some(block => block.type === 'thinking'))
})

test('a message after the boundary keeps its replayed thinking block', () => {
  const kept = toAnthropicMessages(
    [signedReasoning],
    'claude-opus-5-5',
    false,
    message => isAtOrBeforeBoundary(message.id === undefined ? undefined : String(message.id), '{{message:3}}'),
  )
  const keptBlocks = kept[0].content
  assert.ok(Array.isArray(keptBlocks))
  assert.ok(keptBlocks.some(block => block.type === 'thinking'))
})
