import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { toAnthropicMessages, toAnthropicSystem } from '../src/translate/anthropic.js'
import { ToolCallId } from '../src/compat.js'

describe('merged translate/anthropic upstream regression fixes', () => {
  it('#270: skips whitespace-only system strings and leading system messages', () => {
    assert.deepEqual(toAnthropicSystem('   \n\t  ', []), [])
    assert.deepEqual(
      toAnthropicSystem('real system', [
        { role: 'system', content: [{ type: 'text', text: '   ' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ]),
      [{ type: 'text', text: 'real system' }],
    )
  })

  it('#242: deterministically normalizes non-matching tool-call IDs across tool_use and tool_result', () => {
    const messages = toAnthropicMessages([
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('call:bad.id/1'), name: 'read', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: ToolCallId('call:bad.id/1'),
          content: [{ type: 'text', text: 'ok' }],
        }],
      },
    ])
    const assistantBlocks = messages[1].content as Array<{ type: string; id?: string }>
    const userBlocks = messages[2].content as Array<{ type: string; tool_use_id?: string }>
    assert.equal(assistantBlocks[0].type, 'tool_use')
    assert.match(assistantBlocks[0].id!, /^[a-zA-Z0-9_-]+$/)
    assert.equal(userBlocks[0].tool_use_id, assistantBlocks[0].id)
  })

  it('#271: strips images from failed (isError) tool_result blocks', () => {
    const messages = toAnthropicMessages([
      { role: 'user', content: [{ type: 'text', text: 'check' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('toolu_1'), name: 'view', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: ToolCallId('toolu_1'),
          isError: true,
          content: [
            { type: 'text', text: 'failed to decode' },
            { type: 'image', mediaType: 'image/png', dataBase64: 'AAAA' },
          ],
        }],
      },
    ])
    const userBlocks = messages[2].content as Array<{ type: string; content?: unknown; is_error?: boolean }>
    assert.equal(userBlocks[0].type, 'tool_result')
    assert.equal(userBlocks[0].is_error, true)
    assert.equal(userBlocks[0].content, 'failed to decode')
  })
})