import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeClaudeSystemPlacement } from '../src/providers/claude-wire.js'

const built = (messages: unknown[]) => ({ body: JSON.stringify({ messages }) })
const roles = (body: string): unknown[] => (JSON.parse(body) as { messages: { role: unknown }[] }).messages.map(message => message.role)

test('rewrites a system message after an assistant text', () => {
  const request = built([
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { role: 'system', content: 'guidance', clear_at: 'next_user_message' },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ])
  const body = sanitizeClaudeSystemPlacement(request).body
  assert.deepEqual(roles(body), ['assistant', 'user', 'user'])
  assert.match(body, /<system-reminder>guidance<\/system-reminder>/)
  assert.doesNotMatch(body, /"role":"system"/)
})

test('rewrites a system message before another user', () => {
  const request = built([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'system', content: 'persona update' },
    { role: 'user', content: [{ type: 'text', text: 'two' }] },
  ])
  const body = sanitizeClaudeSystemPlacement(request).body
  assert.deepEqual(roles(body), ['user', 'user', 'user'])
  assert.match(body, /<system-reminder>persona update<\/system-reminder>/)
})

test('keeps a system message between a user and an assistant', () => {
  const request = built([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'system', content: 'context' },
    { role: 'assistant', content: [{ type: 'text', text: 'two' }] },
  ])
  const body = sanitizeClaudeSystemPlacement(request).body
  assert.deepEqual(roles(body), ['user', 'system', 'assistant'])
  assert.match(body, /"role":"system"/)
})

test('keeps a system message at the end after a user', () => {
  const request = built([
    { role: 'user', content: [{ type: 'text', text: 'one' }] },
    { role: 'system', content: 'context' },
  ])
  const body = sanitizeClaudeSystemPlacement(request).body
  assert.deepEqual(roles(body), ['user', 'system'])
})
