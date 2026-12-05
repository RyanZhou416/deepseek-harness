import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toAnthropicMessages } from '../src/translate/anthropic.js'
import type { TranslatableMessage } from '../src/translate/resolved.js'

const assistantText = {
  role: 'assistant',
  content: [{ type: 'text', text: 'done' }],
} satisfies TranslatableMessage

const guidance: TranslatableMessage = {
  role: 'system',
  content: [{ type: 'text', text: 'Prefer apply_patch over separate edit calls.' }],
}

const user: TranslatableMessage = {
  role: 'user',
  content: [{ type: 'text', text: 'next prompt' }],
}

test('a system message after an assistant text becomes a user-role reminder', () => {
  const wire = toAnthropicMessages([assistantText, guidance, user], 'claude-opus-5-5', true)
  assert.equal(wire[0].role, 'assistant')
  assert.ok(wire.slice(1).every(message => message.role === 'user'))
  const text = JSON.stringify(wire.slice(1))
  assert.match(text, /<system-reminder>/)
  assert.match(text, /Prefer apply_patch/)
  assert.ok(!wire.some(message => message.role === 'system'))
})

test('a system message after a user message keeps the system role', () => {
  const wire = toAnthropicMessages([user, guidance], 'claude-opus-5-5', true)
  assert.deepEqual(wire.map(message => message.role), ['user', 'system'])
  assert.equal(wire[1].clear_at, 'next_user_message')
})
