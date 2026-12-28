import { createHash } from 'node:crypto'
/**
 * Translate between the harness message vocabulary and the Anthropic Messages
 * API wire format used by the claude provider: request message assembly, tool
 * schema mapping, and a push-model SSE-event → StreamChunk state machine
 * ({@link AnthropicStreamTranslator}) so tests need no streams.
 */

import {
  EMPTY_RESPONSE_CODE,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../compat.js'
import { classifyClaudeSseFailure, claudeFailureError, claudeFinishFailure, STREAM_INCOMPLETE_CODE } from '../providers/claude-failure.js'
import type { ClaudeSseErrorObject } from '../providers/claude-failure.js'
import { CLAUDE_PROTOCOL_PROFILE } from '../providers/claude-protocol.js'
import type { ClaudeProtocolProfile } from '../providers/claude-protocol.js'
import type { ClaudeRefusalProbe } from '../providers/claude-failure.js'
import { CLAUDE_CONTINUATION_VERSION } from '../claude-engine/continuation.js'
import type { ClaudeContinuationV1 } from '../claude-engine/continuation.js'
import type { ClaudeAccountRef } from '../claude-core/account-ref.js'
import { pluginLlmError } from '../llm-error.js'
export type { ClaudeRefusalProbe as AnthropicRefusalProbe } from '../providers/claude-failure.js'

/**
 * The identity facts one accepted Claude response records beside its blocks.
 *
 * The adapter's own state is the only source of these: the account reference the salt derives, the
 * identity generation in force, and the span's harness session and committed wire session. The
 * request id belongs to the response itself, so the translator adds it.
 */
export interface ClaudeContinuationMetadata {
  /** The account the turn was served for, as the store's verifiable reference. */
  readonly accountRef: ClaudeAccountRef
  /** The identity generation in force when the turn was served. */
  readonly spanEpoch: number
  /** The harness session the turn belongs to. */
  readonly harnessSessionId: string
  /** The wire session the turn was served under. */
  readonly wireSessionId: string
}

// The finish-reason map is merge-extensible so an adapter can surface a provider's own
// reasons. A refusal is one: the model answered, declined, and stopped, which a caller
// must be able to tell apart from a turn that completed.
declare module '@deepseek-ai/dsh-llm' {
  interface FinishReasonMap {
    'refusal': { kind: 'refusal' }
  }
}
import type {
  ContentBlock,
  ReplayEnvelope,
  StreamChunk,
  TokenUsage,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type {
  JsonValue,
  MessageContent,
  TextBlock,
  ToolDefinition as ClaudeToolDefinition,
  ToolResultBlock,
} from '@tormentalabs/claude-code-wire-compat'

/**
 * Block types the public package surface derives but does not name directly.
 * Each alias extracts from an exported union so the shapes cannot drift.
 */
type WireBlock = Exclude<MessageContent, string>[number]
type WireImageBlock = Extract<WireBlock, { type: 'image' }>
type WireResultBlock = Extract<NonNullable<ToolResultBlock['content']>, readonly unknown[]>[number]
type WireSchemaTool = Extract<ClaudeToolDefinition, { input_schema: unknown }>
type WireBase64MediaType = Extract<WireImageBlock['source'], { type: 'base64' }>['media_type']
import { parseSse } from './sse.js'
import type { ResolvedToolResultBlock, TranslatableMessage } from './resolved.js'

/**
 * Tags wrapping a mid-conversation system message where it sits in the history.
 */
export // The genuine client substitutes this when stripping blank text leaves a message empty.
const NO_CONTENT_TEXT = '(no content)'
/** Anthropic prompt cache lifetime ('5m' default or '1h'). */
export type PromptCacheTtl = '5m' | '1h'
export const DEFAULT_PROMPT_CACHE_TTL: PromptCacheTtl = '5m'
export const SYSTEM_REMINDER_OPEN = '<system-reminder>'
export const SYSTEM_REMINDER_CLOSE = '</system-reminder>'

/**
 * The genuine client's own text for the `tool_result` it synthesizes when a
 * `tool_use` in the request has no result to answer it.
 */
export const MISSING_TOOL_RESULT_TEXT = '[Tool result missing due to internal error]'

/**
 * Failure code for a response the harness cannot complete a turn from: a stop
 * reason this adapter has no way to continue, or server-tool content with
 * nothing the harness can present or answer. Deliberately outside every
 * subscription route's retryable set, so the request is not repeated
 * automatically and the turn fails instead of passing as a completed one.
 */
export const UNSUPPORTED_RESPONSE_CODE = 'UNSUPPORTED_RESPONSE'

/**
 * One Anthropic request message. The Claude Code identity and billing blocks
 * are emitted by the wire builder, never here.
 */
interface AnthropicMessage {
  role: 'user' | 'assistant' | 'system'
  /**
   * A mid-conversation system message carries its text as a plain string, which is what
   * the genuine client sends; every other message carries blocks.
   */
  content: WireBlock[] | string
  /** Clears a mid-conversation system message once the next user message arrives. */
  clear_at?: 'next_user_message'
}

/**
 * Image source. Under the vision limit this is base64; a Files API upload
 * uses the documented `{ type: "file", file_id }` source.
 */
function anthropicImageSource(part: { mediaType: string; dataBase64: string; fileId?: string }): WireImageBlock['source'] {
  if (part.fileId !== undefined && part.fileId.length > 0) return { type: 'file', file_id: part.fileId }
  // The attachment service verifies the MIME type; the wire validator narrows
  // it to the four image media types the API accepts.
  return { type: 'base64', media_type: part.mediaType as WireBase64MediaType, data: part.dataBase64 }
}

/** Preserve native image blocks, retaining the existing text-only wire shape. */
const VALID_ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]+$/

/**
 * Normalize tool-call IDs that violate Anthropic's `^[a-zA-Z0-9_-]+$` constraint
 * deterministically so cross-provider histories replay without HTTP 400.
 */
function normalizeAnthropicToolId(id: string): string {
  if (VALID_ANTHROPIC_TOOL_ID.test(id)) return id
  const digest = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 24)
  return `toolu_norm_${digest}`
}

function toolResultContent(block: ResolvedToolResultBlock): string | WireResultBlock[] {
  // Upstream #271: Anthropic rejects images inside `is_error: true` tool_result blocks.
  if (block.isError === true || !block.content.some(part => part.type === 'image' && 'dataBase64' in part)) {
    return block.content.map(part => (part.type === 'text' ? part.text : '')).join('')
  }
  const content: WireResultBlock[] = []
  for (const part of block.content) {
    if (part.type === 'text' && part.text.trim().length > 0) content.push({ type: 'text', text: part.text })
    if (part.type === 'image' && 'dataBase64' in part) {
      content.push({ type: 'image', source: anthropicImageSource(part) })
    }
  }
  return content
}

/** Parse a tool call's raw JSON arguments into Anthropic's object-shaped `input`. */
function parseToolInput(raw: string): JsonValue {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      // JSON.parse yields JSON by construction; the cast narrows the parse boundary.
      return parsed as JsonValue
    }
    return {}
  } catch {
    // The model produced malformed JSON; an empty object keeps the request valid.
    return {}
  }
}

/**
 * Move a user message's `tool_result` blocks into one contiguous run at the
 * front, preserving the relative order of both groups.
 *
 * Anthropic answers every `tool_use` against the blocks that *lead* the next
 * message, so a block of any other kind before or between the results reads
 * as a call left unanswered and the request is rejected. The harness merges
 * everything queued for one user turn into a single message, and a parallel
 * tool batch arrives as one result message per call, so any context spliced
 * mid-batch lands between two results. Restoring the run here keeps that
 * independent of delivery order. Order *among* the results does not matter.
 * @param message - one assembled user message, reordered in place.
 */
function leadWithToolResults(message: AnthropicMessage): void {
  // A mid-conversation system message carries its text as a string, so it has nothing
  // to reorder; every other message reaching here carries blocks.
  if (!Array.isArray(message.content)) return
  const firstOther = message.content.findIndex(block => block.type !== 'tool_result')
  if (firstOther === -1) return
  if (!message.content.slice(firstOther).some(block => block.type === 'tool_result')) return
  message.content = [
    ...message.content.filter(block => block.type === 'tool_result'),
    ...message.content.filter(block => block.type !== 'tool_result'),
  ]
}

/**
 * Index of the first non-system message; `messages.length` when every message
 * is a system one.
 *
 * A system message before the conversation starts is the operator's opening
 * instruction and belongs in the `system` slot. One that arrives later is
 * mid-conversation context, and hoisting it into `system` would move bytes in
 * front of the whole history — invalidating every cached turn behind it — so
 * it stays where it is, as a reminder block in `messages`.
 * @param messages - ordered conversation messages.
 * @returns the boundary index separating the two.
 */
function conversationStart(messages: readonly TranslatableMessage[]): number {
  const index = messages.findIndex(message => message.role !== 'system')
  return index === -1 ? messages.length : index
}

/** Per-block Claude replay metadata stored on the assistant message. */
interface ClaudeThinkingReplay {
  signature?: string
  redacted?: string
}

/**
 * One server-tool block an earlier response captured, with the position it must
 * be re-emitted at.
 */
interface ClaudeServerReplay {
  /**
   * Position in the assembled message's own block order: the block is re-emitted
   * ahead of the harness block at this index. A response that ended at a
   * generation limit records the position the message keeps after assembly
   * drops its tool calls ({@link AnthropicStreamTranslator}), so an envelope
   * written before that rebasing names the response's own position instead.
   */
  index: number
  /** The response block, replayed unchanged. */
  block: unknown
}

/** Replay state recovered from one Claude assistant message. */
interface ClaudeReplay {
  /** One entry per harness block, aligned with the message's own blocks. */
  blocks: readonly ClaudeThinkingReplay[]
  /** Server-tool blocks to splice back in, in arrival order. */
  serverBlocks: readonly ClaudeServerReplay[]
}

/** Nothing to replay: another provider's message, another model, or no envelope. */
const NO_CLAUDE_REPLAY: ClaudeReplay = { blocks: [], serverBlocks: [] }

/**
 * The block types captured for replay. Nothing else recorded in the envelope is
 * sent back: an unrecognized payload has no defined place in a request.
 */
const SERVER_BLOCK_TYPES: ReadonlySet<string> = new Set(['server_tool_use', 'tool_search_tool_result'])

/**
 * Read the replay state captured from an earlier Claude response.
 *
 * The envelope is this adapter's own: another provider's replay state, or a
 * signature minted for a different model, is ignored. Thinking blocks are
 * bound to the model that produced them.
 */
function claudeReplayBlocks(message: TranslatableMessage, model: string | undefined): ClaudeReplay {
  const source = message.source
  if (source?.kind !== 'model' || source.provider !== 'claude') return NO_CLAUDE_REPLAY
  if (model !== undefined && source.model !== model) return NO_CLAUDE_REPLAY
  const envelope = source.replayState
  if (typeof envelope !== 'object' || envelope === null) return NO_CLAUDE_REPLAY
  const record = envelope as {
    response?: { kind?: unknown; version?: unknown; serverBlocks?: unknown }
    blocks?: unknown
  }
  if (record.response?.kind !== 'claude' || record.response.version !== 1 || !Array.isArray(record.blocks)) return NO_CLAUDE_REPLAY
  return {
    blocks: record.blocks.map((entry): ClaudeThinkingReplay => {
      if (typeof entry !== 'object' || entry === null) return {}
      const raw = entry as Record<string, unknown>
      const signature = typeof raw.signature === 'string' && raw.signature.length > 0 ? raw.signature : undefined
      const redacted = typeof raw.redacted === 'string' && raw.redacted.length > 0 ? raw.redacted : undefined
      return {
        ...signature === undefined ? {} : { signature },
        ...redacted === undefined ? {} : { redacted },
      }
    }),
    serverBlocks: claudeServerReplayBlocks(record.response.serverBlocks),
  }
}

/**
 * Read the server-tool blocks a response captured.
 *
 * These entries are durable adapter data on their way back to the wire, so each
 * position and each block is checked first; an entry of any other shape is
 * dropped rather than replayed unvalidated.
 */
function claudeServerReplayBlocks(value: unknown): readonly ClaudeServerReplay[] {
  if (!Array.isArray(value)) return []
  const entries: ClaudeServerReplay[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const raw = entry as Record<string, unknown>
    const index = raw.index
    const block = raw.block
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) continue
    if (typeof block !== 'object' || block === null || Array.isArray(block)) continue
    const type = (block as Record<string, unknown>).type
    if (typeof type !== 'string' || !SERVER_BLOCK_TYPES.has(type)) continue
    entries.push({ index, block })
  }
  return entries
}

/**
 * Retake one captured response block as wire content.
 *
 * The envelope carries the block exactly as the response sent it, and both
 * captured types are members of the wire library's message-content union, so
 * the capture goes back onto the wire unchanged.
 * @param entry - the replay entry recorded in the envelope.
 * @returns the captured block as message content.
 */
function serverReplayBlock(entry: ClaudeServerReplay): WireBlock {
  return entry.block as WireBlock
}

/**
 * Whether the wire accepts a mid-conversation system message at one position.
 *
 * The provider requires the system role to follow a user message or an
 * assistant message ending in a server tool result, and to precede an assistant
 * message or end the array. Anywhere else the same text is sent as a user-role
 * `<system-reminder>` instead, which the wire accepts at every position.
 * @param previous - the previously assembled wire message, when one exists.
 * @param next - the next harness message, when one exists.
 * @returns true when the system role is legal between those messages.
 */
function isLegalSystemPlacement(
  previous: AnthropicMessage | undefined,
  next: TranslatableMessage | undefined,
): boolean {
  const previousLegal = previous !== undefined
    && (previous.role === 'user' || endsInServerToolResult(previous))
  const nextLegal = next === undefined || next.role === 'assistant'
  return previousLegal && nextLegal
}

/** Whether one wire assistant message ends in a server-produced tool result. */
function endsInServerToolResult(previous: AnthropicMessage): boolean {
  if (previous.role !== 'assistant' || !Array.isArray(previous.content) || previous.content.length === 0) return false
  const last = previous.content[previous.content.length - 1]
  return last !== undefined && typeof last.type === 'string' && last.type.endsWith('_tool_result')
}

/**
 * Convert harness messages into Anthropic messages. Consecutive same-role
 * messages merge into one message with multiple content blocks; tool results
 * arrive as user messages with `tool_result` blocks, which a merged user
 * message keeps in one leading run ({@link leadWithToolResults}); system-role
 * messages before the conversation starts are handled by
 * {@link toAnthropicSystem} and skipped here, while a later one rides in
 * place as a user-role `<system-reminder>` block (the wire contract models no
 * system-role message).
 * Signed thinking blocks are replayed for the same Claude model; unsigned
 * reasoning is omitted because the API rejects a thinking block with no
 * signature. Images must arrive pre-resolved ({@link TranslatableMessage});
 * an unresolved ImageBlock is skipped because its bytes are unreachable here.
 * A tool result whose `tool_use` was narrated away (a settled subagent's
 * closing message) is narrated the same way, because the wire validator
 * rejects any `tool_result` whose call id is not in the request; conversely a
 * `tool_use` with no result is answered by the synthesized error result the
 * genuine client adds ({@link MISSING_TOOL_RESULT_TEXT}). Both repairs touch
 * only the assembled request, never the history.
 * @param messages - ordered conversation messages with resolved images.
 * @param model - the model this request targets. Thinking signatures are
 *   model-bound, so a signature from another model is not replayed.
 * @param midConversationSystem - whether this model accepts a mid-conversation system
 *   message. The caller answers with the same predicate that decides the beta header, so
 *   the message and the header cannot disagree.
 * @param dropThinking - marks messages whose recorded thinking signatures belong to a
 *   replaced prefix and must not be replayed. Absent replays every captured signature.
 * @returns Anthropic messages in conversation order.
 */
export function toAnthropicMessages(
  messages: readonly TranslatableMessage[],
  model?: string,
  midConversationSystem = false,
  dropThinking?: (message: TranslatableMessage) => boolean,
): AnthropicMessage[] {
  const out: AnthropicMessage[] = []
  const start = conversationStart(messages)
  for (const [index, message] of messages.entries()) {
    // A leading system message is an opening instruction; toAnthropicSystem
    // owns those. A later one rides here so the cached prefix ahead of it
    // stays byte-identical.
    if (message.role === 'system' && index < start) continue
    if (message.role === 'system' && midConversationSystem) {
      // The genuine client sends mid-conversation context as a system message the server
      // drops once the next user message arrives, which is what keeps the cached prefix
      // ahead of it intact. Gating this on the model's capability is what the client does
      // too, and the same predicate decides the beta header, so the two agree.
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
      // The provider accepts the system role only between a user message (or
      // an assistant ending in a server tool result) and an assistant message
      // or the end of the array. In-history tool-guidance and persona updates
      // can land after an assistant text or before another user message; those
      // positions are refused, so the same text continues below as a user-role
      // <system-reminder>, which is accepted anywhere.
      if (text.trim().length > 0 && isLegalSystemPlacement(out.at(-1), messages[index + 1])) {
        out.push({ role: 'system', content: text, clear_at: 'next_user_message' })
        continue
      }
    }
    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user'
    if (message.role === 'tool' && 'toolCallId' in message) {
      const toolMsg = message as TranslatableMessage & { toolCallId: unknown; isError?: boolean }
      const toolBlock: ResolvedToolResultBlock = {
        type: 'tool-result',
        toolCallId: toolMsg.toolCallId as ResolvedToolResultBlock['toolCallId'],
        content: message.content as ResolvedToolResultBlock['content'],
        ...(toolMsg.isError === true ? { isError: true } : {}),
      }
      const trBlock = {
        type: 'tool_result' as const,
        tool_use_id: normalizeAnthropicToolId(String(toolBlock.toolCallId)),
        content: toolResultContent(toolBlock),
        ...(toolBlock.isError === true ? { is_error: true } : {}),
      }
      const last = out[out.length - 1]
      if (last !== undefined && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(trBlock)
      } else {
        out.push({ role: 'user', content: [trBlock] })
      }
      continue
    }
    const recorded = claudeReplayBlocks(message, model)
    // A recovered session omits thinking blocks whose prefix the provider
    // replaced: the signatures stay in the log, but replaying them would fail the
    // same check the recovery just cleared. Server-tool captures are not
    // thinking and keep their positions.
    const replay = dropThinking?.(message) === true
      ? { blocks: [], serverBlocks: recorded.serverBlocks }
      : recorded
    const blocks: WireBlock[] = []
    let droppedBlankText = false
    let serverCursor = 0
    for (const [blockIndex, block] of message.content.entries()) {
      // A captured server-tool block is re-emitted ahead of the harness block at the
      // position it recorded, which is where the response carried it.
      while (serverCursor < replay.serverBlocks.length && replay.serverBlocks[serverCursor].index <= blockIndex) {
        blocks.push(serverReplayBlock(replay.serverBlocks[serverCursor]))
        serverCursor += 1
      }
      switch (block.type) {
        case 'text':
          // The genuine client drops a text block whose content is absent or
          // whitespace-only before sending, and substitutes a placeholder when that
          // leaves a message with no blocks. The API rejects such a block outright
          // ("text content blocks must contain non-whitespace text"), so forwarding
          // one fails the whole conversation rather than the single block.
          if (block.text.trim().length === 0) {
            droppedBlankText = true
            break
          }
          blocks.push({
            type: 'text',
            text: message.role === 'system'
              ? `${SYSTEM_REMINDER_OPEN}${block.text}${SYSTEM_REMINDER_CLOSE}`
              : block.text,
          })
          break
        case 'tool-call':
          // Anthropic accepts `tool_use` only in assistant messages, and only
          // when a matching `tool_result` follows. A tool call in any other
          // role is replayed narrative — a settled subagent's closing message
          // spliced into the parent as a user-role notice carries the calls it
          // died holding, which no result will ever answer — so it rides as
          // descriptive text instead of a call the API would reject.
          blocks.push(role === 'assistant'
            ? {
                type: 'tool_use',
                id: normalizeAnthropicToolId(String(block.id)),
                name: block.name,
                input: parseToolInput(block.arguments),
              }
            : { type: 'text', text: `[tool call ${block.name}: ${block.arguments}]` })
          break
        case 'tool-result':
          blocks.push({
            type: 'tool_result',
            tool_use_id: normalizeAnthropicToolId(String(block.toolCallId)),
            content: toolResultContent(block),
            ...block.isError === true ? { is_error: true } : {},
          })
          break
        case 'image':
          if ('dataBase64' in block) {
            blocks.push({ type: 'image', source: anthropicImageSource(block) })
          }
          // An unresolved ImageBlock carries only an attachment reference; the
          // adapter resolves images before translation, so this is skipped.
          break
        case 'reasoning': {
          const prior = replay.blocks[blockIndex]
          if (prior?.redacted !== undefined) {
            blocks.push({ type: 'redacted_thinking', data: prior.redacted })
            break
          }
          if (prior?.signature !== undefined) {
            blocks.push({ type: 'thinking', thinking: block.text, signature: prior.signature })
          }
          // Unsigned reasoning cannot be replayed: the API rejects a thinking
          // block that has no signature.
          break
        }
        default:
          break
      }
    }
    // A captured block that arrived after the last harness block still belongs after it.
    while (serverCursor < replay.serverBlocks.length) {
      blocks.push(serverReplayBlock(replay.serverBlocks[serverCursor]))
      serverCursor += 1
    }
    if (blocks.length === 0 && droppedBlankText) {
      // Stripping blank text left nothing behind: the genuine client keeps the message
      // and substitutes a placeholder rather than sending an empty content array.
      blocks.push({ type: 'text', text: NO_CONTENT_TEXT })
    }
    if (blocks.length === 0) continue
    const last = out[out.length - 1]
    if (
      last !== undefined &&
      last.role === role &&
      Array.isArray(last.content)
    ) {
      last.content.push(...blocks)
    } else {
      out.push({ role, content: blocks })
    }
  }
  synthesizeMissingToolResults(out)
  for (const message of out) {
    if (message.role === 'user' && Array.isArray(message.content)) {
      leadWithToolResults(message)
    }
  }
  narrateOrphanToolResults(out)
  return out
}

/**
 * Answer every `tool_use` the assembled request carries with a `tool_result`.
 *
 * The wire contract requires the result of a call in the message that follows
 * it, and a history can keep a call without one — a crash whose tail repair ran
 * before the closed step, a fork seed. The genuine client answers such a call
 * with a fixed error result; this adds it either ahead of the content of the
 * message that follows the call, or as the user message that follows it. A call
 * whose result is present anywhere in the request is left alone, as in
 * `reconcileResponsesToolCalls`. The repair is local to the assembled request:
 * the durable history is never written.
 * @param messages - the assembled messages, repaired in place.
 */
function synthesizeMissingToolResults(messages: AnthropicMessage[]): void {
  const calls = new Set<string>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_use') calls.add(String(block.id))
      if (block.type === 'tool_result') answered.add(String(block.tool_use_id))
    }
  }
  const missing = new Set([...calls].filter(id => !answered.has(id)))
  if (missing.size === 0) return
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const repair: WireBlock[] = []
    for (const block of message.content) {
      if (block.type !== 'tool_use' || !missing.delete(String(block.id))) continue
      repair.push({
        type: 'tool_result',
        tool_use_id: String(block.id),
        content: MISSING_TOOL_RESULT_TEXT,
        is_error: true,
      })
    }
    if (repair.length === 0) continue
    const next = messages[index + 1]
    if (next?.role === 'user' && Array.isArray(next.content)) {
      next.content = [...repair, ...next.content]
      continue
    }
    messages.splice(index + 1, 0, { role: 'user', content: repair })
  }
}

/** Narrate tool results whose `tool_use` block did not make it into the request. */
function narrateOrphanToolResults(messages: readonly AnthropicMessage[]): void {
  const calls = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_use') calls.add(String(block.id))
    }
  }
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const [index, block] of message.content.entries()) {
      if (block.type !== 'tool_result' || calls.has(String(block.tool_use_id))) continue
      const text = typeof block.content === 'string'
        ? block.content
        : (block.content ?? []).map(part => part.type === 'text' ? part.text : '').join('')
      message.content[index] = { type: 'text', text: `[tool result ${String(block.tool_use_id)}: ${text}]` }
    }
  }
}

/**
 * Build the Anthropic `system` array: the explicit system prompt, then any
 * system-role messages preceding the conversation. The wire builder places
 * the Claude Code billing and identity blocks ahead of these and owns cache
 * breakpoint placement.
 * @param system - explicit system prompt, when set.
 * @param messages - conversation messages; the system-role text preceding the
 *   conversation is appended, and a later one is left to {@link toAnthropicMessages}.
 * @returns the caller system content blocks.
 */
export function toAnthropicSystem(system?: string, messages?: readonly TranslatableMessage[]): TextBlock[] {
  const blocks: TextBlock[] = []
  if (system !== undefined && system.trim().length > 0) blocks.push({ type: 'text', text: system })
  const history = messages ?? []
  for (const message of history.slice(0, conversationStart(history))) {
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim().length > 0) blocks.push({ type: 'text', text: block.text })
    }
  }
  return blocks
}

/**
 * Map harness tool schemas to Anthropic tools, in name order.
 *
 * `tools` renders at position 0 of the cached prefix, so any reordering
 * invalidates every cache entry behind it — `system` and the whole
 * conversation included. Registration order belongs to the caller and plugin
 * load order can differ between processes, so the wire order is fixed here
 * instead. Anthropic selects a tool by name; the array order carries nothing.
 * @param tools - tool schemas from the request.
 * @returns Anthropic `tools` array entries, ordered by tool name.
 */
/**
 * The placeholder the client sends to keep deferred tool loading active.
 *
 * It is an ordinary custom tool carrying `defer_loading`, not a built-in tool
 * type: the request carries the same `{name, description, input_schema,
 * defer_loading}` entry a caller could declare for itself. The description is
 * the client's own text, and the empty object schema is what it declares.
 */
const DEFERRED_TOOL_PLACEHOLDER = {
  name: 'DeferredToolPlaceholder',
  description: 'Reserved placeholder that keeps deferred tool loading active; never call this tool.',
  input_schema: { type: 'object', properties: {} },
  defer_loading: true,
} as const

export function toAnthropicTools(tools: readonly ToolSchema[]): ClaudeToolDefinition[] {
  const mapped: ClaudeToolDefinition[] = [...tools]
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    .map(tool => ({
      name: tool.name,
      ...tool.description === undefined ? {} : { description: tool.description },
      // Harness schemas are JSON by construction; the wire validator re-checks
      // the shape the endpoint accepts.
      input_schema: tool.parameters as WireSchemaTool['input_schema'],
      ...tool.deferLoading === true ? { defer_loading: true } : {},
    }))
  if (!tools.some(tool => tool.deferLoading === true)) return mapped
  if (mapped.some(tool => 'name' in tool && tool.name === DEFERRED_TOOL_PLACEHOLDER.name)) return mapped
  // Second-to-last, which is where the client splices its own placeholder: the
  // entry position is part of the shape a request is compared against.
  const at = Math.max(mapped.length - 1, 0)
  return [...mapped.slice(0, at), DEFERRED_TOOL_PLACEHOLDER, ...mapped.slice(at)]
}

function thinkingTokens(usage: AnthropicUsage | undefined): number | undefined {
  const value = usage?.output_tokens_details?.thinking_tokens
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Usage fields this translator reads. `thinking_tokens` requires beta
 * `thinking-token-count-2026-05-13`. Missing and null counts preserve earlier values.
 */
interface AnthropicUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  output_tokens_details?: { thinking_tokens?: number | null } | null
}

/**
 * Token totals a stream has stated so far, in harness terms. A field holds the last
 * count an event stated, and stays undefined until one does, so a count the stream
 * never mentioned is not invented.
 */
interface ReportedUsage {
  inputTokens?: number | undefined
  outputTokens?: number | undefined
  cacheReadTokens?: number | undefined
  cacheWriteTokens?: number | undefined
  reasoningTokens?: number | undefined
}

/** The subset of Anthropic SSE event shapes this translator reads. */
/**
 * The server's own account of the context edits it applied to this response.
 *
 * Present only while the context-management beta is active and only when an edit ran, so an
 * absent field means the server applied nothing.
 */
interface AnthropicContextManagement {
  readonly applied_edits?: readonly {
    readonly type?: string
    readonly cleared_tool_uses?: number
    readonly cleared_input_tokens?: number
  }[]
}

export interface AnthropicStreamEvent {
  type: string
  index?: number
  message?: {
    id?: string
    usage?: AnthropicUsage
  }
  content_block?: {
    type?: string
    id?: string
    name?: string
    /** Opaque payload of a `redacted_thinking` block. Must be replayed verbatim. */
    data?: string
    /** `server_tool_use` input: the start object's value, or what `input_json_delta` builds. */
    input?: unknown
    /** `tool_search_tool_result` payload. Opaque; replayed verbatim. */
    content?: unknown
    /** The `server_tool_use` call a `tool_search_tool_result` answers. */
    tool_use_id?: string
  }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    /** Cryptographic signature the next request must send back unchanged. */
    signature?: string
    partial_json?: string
    stop_reason?: string
  }
  usage?: AnthropicUsage
  /**
   * The provider's error object, read whole: a refusal can be named by the event's type, by a
   * flat code, or by a code nested under `details`, and the classifier reads all three.
   */
  error?: ClaudeSseErrorObject
  /** The edits the server applied to this response, when it applied any. */
  context_management?: AnthropicContextManagement
}

/** One open harness block under assembly. */
interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  callId: string
  name?: string
  /** Concatenated `signature_delta` payload for a thinking block. */
  signature: string
  /** `redacted_thinking.data`, when this block is a redacted thinking block. */
  redacted?: string
  /** A `tool_use` start object's own `input`, used when no `input_json_delta` streams one. */
  startInput?: unknown
}

/**
 * One open server-tool block under assembly.
 *
 * It never becomes a harness block: the response's own JSON is remembered and
 * sent back unchanged at the position it occupied.
 */
interface OpenServerBlock {
  /** Harness blocks already open when this block arrived: its re-emission position. */
  index: number
  /** The start object, replayed as it arrived. */
  block: Record<string, unknown>
  /** Concatenated `input_json_delta` payload, for a block that streams its input. */
  input: string
}

/** Assemble the final ContentBlock for one open block. */
function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'reasoning':
      return { type: 'reasoning', text: block.text }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: ToolCallId(block.callId),
        name: block.name ?? '',
        arguments: blockArguments(block),
      }
  }
}

/**
 * The argument text one closing tool block reports.
 *
 * A streamed input is the whole value when the provider sent one; a tool whose input was
 * never streamed reports the start object's own value, so a zero-argument call closes as
 * `{}` rather than as an empty string no consumer can parse.
 * @param block - the tool block being closed.
 * @returns the raw JSON argument text.
 */
function blockArguments(block: OpenBlock): string {
  if (block.text.length > 0) return block.text
  if (block.startInput === undefined) return ''
  const serialized = JSON.stringify(block.startInput)
  return serialized === undefined ? '' : serialized
}

/**
 * Whether a tool block's argument text is a complete JSON value.
 *
 * An unclosed or malformed argument stream must never become an executable tool call, so
 * the terminal state checks this before the response can be reported as a success.
 * @param block - the tool block being closed.
 * @returns true when the reported arguments parse as JSON.
 */
function hasCompleteToolArguments(block: OpenBlock): boolean {
  const text = blockArguments(block)
  if (text.length === 0) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    // Only swallow argument parsing: an unparseable argument stream is this block's answer.
    return false
  }
}

/**
 * Classify an Anthropic `error` event into a thrown LlmError.
 *
 * The event carries no status and no headers, so the response-level ordering lives in the
 * Claude failure classifier; this passes the event through with the caller's
 * {@link ClaudeRefusalProbe}, which is the only thing that can say whether the response a
 * 200 carried was itself a refusal.
 * @param error - the wire error object.
 * @param isRefusal - the caller's classification of this event against the
 *   response it arrived on.
 * @param profile - the compatibility profile the request was built from.
 * @param outputDelivered - whether output for this request already reached the Host.
 * @returns the mapped error.
 */
function anthropicFailure(
  error: ClaudeSseErrorObject | undefined,
  isRefusal: ClaudeRefusalProbe | undefined,
  profile: ClaudeProtocolProfile,
  outputDelivered: boolean,
): LlmError {
  const type = error?.type ?? 'unknown_error'
  const message = error?.message ?? `Anthropic reported ${type}`
  const decision = classifyClaudeSseFailure({
    error,
    profile,
    outputDelivered,
    ...isRefusal === undefined ? {} : { isRefusal },
  })
  return claudeFailureError(decision, message)
}

/**
 * Push-model Anthropic SSE translator: feed each parsed event object to
 * {@link push} and collect the emitted harness StreamChunks. Block indexes
 * are allocated in first-seen order; `usage` is emitted before the terminal
 * `finish`, and nothing is emitted after it. `error` events throw
 * {@link LlmError}. A stop reason this adapter cannot continue — a paused turn,
 * a server-side compaction, or one it does not model — and a response whose only
 * content was server-tool blocks both end as an error finish carrying
 * {@link UNSUPPORTED_RESPONSE_CODE} rather than an ordinary stop.
 */
export class AnthropicStreamTranslator {
  private blocks = new Map<number, OpenBlock>()
  /** Replay entries aligned with harness block indexes. */
  private replay: ClaudeThinkingReplay[] = []
  /** Server-tool blocks captured for the next request, in arrival order. */
  private serverBlocks: ClaudeServerReplay[] = []
  /** Harness block kind per harness index, so a pruned response can rebase captures. */
  private blockKinds: OpenBlock['kind'][] = []
  /** Open server-tool blocks under assembly, by wire index. */
  private openServerBlocks = new Map<number, OpenServerBlock>()
  private nextIndex = 0
  private sawAnyBlock = false
  /** Token totals every usage object so far has stated, in harness terms. */
  private reportedUsage: ReportedUsage = {}
  private stopReason: 'stop' | 'tool-calls' | 'max-tokens' | 'refusal' = 'stop'
  /** The stop reason that left the turn uncontinuable, for the failure it reports. */
  private unsupportedStopReason: string | undefined
  private usageEmitted = false
  /** Set once `message_stop` produced the terminal finish chunk. */
  terminated = false
  /**
   * Whether any chunk other than the terminal finish has gone out for this response.
   *
   * The first chunk the Host receives commits the attempt, so this is the delivery
   * boundary a later failure reports: a failure after it may not be replayed.
   */
  private delivered = false
  /** Set when a tool block closed with arguments that do not parse as JSON. */
  private incompleteToolSeen = false

  /**
   * @param requestId - the `request-id` response header this stream answers, recorded on
   *   the finish envelope so the request the model saw and the response it produced stay
   *   checkable from the session log. Omitted when the response carried no such header.
   * @param isRefusal - classifies an in-band `error` event against the response it
   *   arrived on. Omitted when the caller has no response to classify against.
   * @param profile - the frozen compatibility profile this stream was opened under.
   * @param continuation - the identity facts this attempt was prepared under, when the
   *   adapter has them; they are recorded with every accepted response.
   */
  constructor(
    private readonly requestId?: string,
    private readonly isRefusal?: ClaudeRefusalProbe,
    private readonly profile: ClaudeProtocolProfile = CLAUDE_PROTOCOL_PROFILE,
    private readonly continuation?: ClaudeContinuationMetadata,
    private readonly onMessageId?: (messageId: string) => void,
  ) {}

  private open(wireIndex: number, kind: OpenBlock['kind'], chunks: StreamChunk[], callId = '', name?: string): OpenBlock {
    const block: OpenBlock = {
      index: this.nextIndex++,
      kind,
      text: '',
      callId,
      signature: '',
      ...name === undefined ? {} : { name },
    }
    this.blocks.set(wireIndex, block)
    this.blockKinds[block.index] = kind
    this.sawAnyBlock = true
    chunks.push({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  /** Remember the signature or redacted payload for one closed block. */
  private remember(block: OpenBlock): void {
    const signature = block.signature.length > 0 ? block.signature : undefined
    const redacted = block.redacted !== undefined && block.redacted.length > 0 ? block.redacted : undefined
    this.replay[block.index] = {
      ...signature === undefined ? {} : { signature },
      ...redacted === undefined ? {} : { redacted },
    }
  }

  /** Start capturing a server-tool block, which occupies no harness block index. */
  private openServer(wireIndex: number, block: Record<string, unknown>): void {
    this.openServerBlocks.set(wireIndex, { index: this.nextIndex, block, input: '' })
  }

  /** Finalize one captured server-tool block and keep it for the next request. */
  private closeServer(wireIndex: number): void {
    const open = this.openServerBlocks.get(wireIndex)
    if (open === undefined) return
    this.openServerBlocks.delete(wireIndex)
    // A streamed input replaces whatever the start object carried; without one the start
    // object's own input is the whole value, as it arrived.
    const block = open.input.length === 0
      ? open.block
      : { ...open.block, input: parseToolInput(open.input) }
    this.serverBlocks.push({ index: open.index, block })
  }

  /** The edits the server reported applying to this response, when it reported any. */
  private appliedEdits: AnthropicContextManagement | undefined

  /**
   * The captured server-tool blocks with positions in the assembled message.
   *
   * A capture records how many harness blocks preceded it in the response, which
   * is also where it goes back while the message keeps every block. Assembly
   * drops the tool calls of a response that ended at a generation limit, so that
   * recorded position would name a block the message no longer carries and the
   * next request would emit the captured pair after text it originally led.
   * Rebasing past the dropped blocks ahead of each capture leaves every index a
   * position in the message's own blocks, pruned or not.
   * @returns the captures, in arrival order, at message positions.
   */
  private rebasedServerBlocks(): readonly ClaudeServerReplay[] {
    if (this.stopReason !== 'max-tokens') return this.serverBlocks
    return this.serverBlocks.map((capture) => {
      let dropped = 0
      for (let index = 0; index < capture.index; index++) {
        if (this.blockKinds[index] === 'tool-call') dropped += 1
      }
      return { index: capture.index - dropped, block: capture.block }
    })
  }

  /**
   * Replay envelope for a successful response that carried something the adapter
   * must remember: thinking the next turn has to echo, the context edits the
   * server reported applying, a server-tool block the request has to carry back,
   * or the response's own request id. Omitted when the response carried none of
   * them, so a plain text response with no request id stays free of adapter
   * metadata.
   */
  private replayEnvelope(): ReplayEnvelope | undefined {
    let useful = false
    const blocks: ClaudeThinkingReplay[] = []
    for (let index = 0; index < this.nextIndex; index++) {
      const entry = this.replay[index] ?? {}
      if (entry.signature !== undefined || entry.redacted !== undefined) useful = true
      blocks.push(entry)
    }
    const serverBlocks = this.rebasedServerBlocks()
    // The continuation member is where a later request reads its chain from, so an accepted
    // response records the envelope whenever the adapter prepared these facts, even when the
    // response carried nothing else worth replaying.
    const continuation = this.continuationEnvelope()
    if (
      !useful &&
      this.appliedEdits === undefined &&
      serverBlocks.length === 0 &&
      this.requestId === undefined &&
      continuation === undefined
    ) {
      return undefined
    }
    // The recorded edits ride the same envelope as the thinking signatures: both are what the
    // adapter must remember from a response, and both are opaque to the harness. The field is
    // optional, so an envelope written before it existed still reads as itself.
    return {
      response: {
        kind: 'claude',
        version: 1,
        ...continuation === undefined ? {} : { continuation },
        ...this.appliedEdits === undefined ? {} : { contextManagement: this.appliedEdits },
        // Captured server-tool blocks ride here with the message position each goes back ahead
        // of, beside the per-block entries that stay aligned with the harness blocks. The
        // field is optional too, so an older envelope still reads as itself.
        ...serverBlocks.length === 0 ? {} : { serverBlocks },
        // The response's own request id, beside the rest of the response-level metadata.
        // Optional on the same terms: an envelope written before it existed still reads.
        ...this.requestId === undefined ? {} : { requestId: this.requestId },
      },
      blocks,
    }
  }

  /**
   * The continuation member this attempt's prepared identity facts state.
   *
   * The identifier the next request chains is the response's own `request-id`, which the caller
   * reads from the answered response; a response that carried none records the identity without it,
   * and the reader then skips that turn rather than chaining a value it never saw.
   * @returns the accepted-core continuation, or undefined when the caller prepared no facts.
   */
  private continuationEnvelope(): ClaudeContinuationV1 | undefined {
    const facts = this.continuation
    if (facts === undefined) return undefined
    return {
      v: CLAUDE_CONTINUATION_VERSION,
      accountRef: facts.accountRef,
      spanEpoch: facts.spanEpoch,
      harnessSessionId: facts.harnessSessionId,
      wireSessionId: facts.wireSessionId,
      ...this.requestId === undefined ? {} : { requestId: this.requestId },
    }
  }

  /**
   * Fold one event's usage into the stream's totals.
   *
   * Counts are totals, not increments. A later number, including zero, replaces
   * that field; absent/null fields retain their earlier values. Input and cache
   * counters stay disjoint, as required by the harness usage contract.
   * @param usage - the usage object the event carried.
   */
  private mergeUsage(usage: AnthropicUsage | undefined): void {
    if (usage === undefined) return
    const totals = this.reportedUsage
    totals.inputTokens = usage.input_tokens ?? totals.inputTokens
    totals.outputTokens = usage.output_tokens ?? totals.outputTokens
    totals.cacheReadTokens = usage.cache_read_input_tokens ?? totals.cacheReadTokens
    totals.cacheWriteTokens = usage.cache_creation_input_tokens ?? totals.cacheWriteTokens
    const reasoning = thinkingTokens(usage)
    if (reasoning !== undefined) totals.reasoningTokens = reasoning
  }

  private emitUsage(chunks: StreamChunk[]): void {
    if (this.usageEmitted) return
    this.usageEmitted = true
    const totals = this.reportedUsage
    const usage: TokenUsage = {
      inputTokens: totals.inputTokens ?? 0,
      outputTokens: totals.outputTokens ?? 0,
      ...totals.cacheReadTokens === undefined ? {} : { cacheReadTokens: totals.cacheReadTokens },
      ...totals.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: totals.cacheWriteTokens },
      ...totals.reasoningTokens === undefined ? {} : { reasoningTokens: totals.reasoningTokens },
    }
    chunks.push({ type: 'usage', usage })
  }

  /**
   * Process one parsed Anthropic SSE event.
   *
   * Everything except the terminal finish counts as delivered output: a usage report, a
   * reasoning fragment and a tool-argument fragment all reach the Host, so they commit the
   * attempt exactly as visible text does.
   * @param event - the parsed event object.
   * @returns the StreamChunks this event produced (possibly none).
   */
  push(event: AnthropicStreamEvent): StreamChunk[] {
    const chunks = this.handle(event)
    if (chunks.some(chunk => chunk.type !== 'finish')) this.delivered = true
    return chunks
  }

  /**
   * Apply one parsed event to this stream's state.
   * @param event - the parsed event object.
   * @returns the StreamChunks this event produced (possibly none).
   */
  private handle(event: AnthropicStreamEvent): StreamChunk[] {
    if (this.terminated) return []
    const chunks: StreamChunk[] = []
    switch (event.type) {
      case 'message_start': {
        if (typeof event.message?.id === 'string' && /^msg_[A-Za-z0-9_]{1,64}$/.test(event.message.id)) {
          this.onMessageId?.(event.message.id)
        }
        this.mergeUsage(event.message?.usage)
        return chunks
      }
      case 'content_block_start': {
        const wireIndex = event.index ?? 0
        const block = event.content_block
        switch (block?.type) {
          case 'text':
            this.open(wireIndex, 'text', chunks)
            break
          case 'thinking':
            this.open(wireIndex, 'reasoning', chunks)
            break
          case 'redacted_thinking': {
            const opened = this.open(wireIndex, 'reasoning', chunks)
            if (typeof block.data === 'string' && block.data.length > 0) opened.redacted = block.data
            break
          }
          case 'tool_use': {
            const opened = this.open(wireIndex, 'tool-call', chunks, block.id ?? '', block.name)
            // A tool with no streamed input carries its whole value on the start object, so the
            // start value is what closes such a block rather than an empty argument string.
            if (block.input !== undefined) opened.startInput = block.input
            chunks.push({
              type: 'tool-call-delta',
              index: opened.index,
              id: ToolCallId(opened.callId),
              ...block.name === undefined ? {} : { name: block.name },
              argumentsDelta: '',
            })
            break
          }
          case 'server_tool_use':
          case 'tool_search_tool_result':
            // A server-run tool block has no harness vocabulary, so it emits no chunk: the
            // response's own JSON is remembered and sent back unchanged where it sat.
            this.openServer(wireIndex, { ...block })
            break
          default:
            break
        }
        return chunks
      }
      case 'content_block_delta': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        const delta = event.delta
        if (delta === undefined) return chunks
        if (block === undefined) {
          // A server-tool block streams its input the way a tool call streams its arguments.
          const server = this.openServerBlocks.get(wireIndex)
          if (server !== undefined && delta.type === 'input_json_delta') {
            server.input += delta.partial_json ?? ''
          }
          return chunks
        }
        switch (delta.type) {
          case 'text_delta':
            block.text += delta.text ?? ''
            chunks.push({ type: 'text-delta', index: block.index, text: delta.text ?? '' })
            break
          case 'thinking_delta':
            block.text += delta.thinking ?? ''
            chunks.push({ type: 'reasoning-delta', index: block.index, text: delta.thinking ?? '' })
            break
          case 'signature_delta':
            block.signature += delta.signature ?? ''
            break
          case 'input_json_delta':
            block.text += delta.partial_json ?? ''
            chunks.push({
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(block.callId),
              ...block.name === undefined ? {} : { name: block.name },
              argumentsDelta: delta.partial_json ?? '',
            })
            break
          default:
            break
        }
        return chunks
      }
      case 'content_block_stop': {
        const wireIndex = event.index ?? 0
        const block = this.blocks.get(wireIndex)
        if (block === undefined) {
          this.closeServer(wireIndex)
          return chunks
        }
        this.blocks.delete(wireIndex)
        // A tool block the provider closed with unparseable arguments cannot become an
        // executable call. The terminal stop reason decides whether that is a truncation the
        // harness prunes or a malformed response, so the fact is recorded here and judged at
        // `message_stop`.
        if (block.kind === 'tool-call' && !hasCompleteToolArguments(block)) this.incompleteToolSeen = true
        this.remember(block)
        chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) })
        return chunks
      }
      case 'message_delta': {
        // The server reports what it cleared on the delta that ends the message, which is the
        // same place the client reads it from.
        if (event.context_management !== undefined) this.appliedEdits = event.context_management
        this.mergeUsage(event.usage)
        const stopReason = event.delta?.stop_reason
        // A delta that states no reason says nothing about how the turn ended, and an empty
        // string is not a reason either; only a stated one moves the terminal state.
        if (stopReason !== undefined && stopReason.length > 0) {
          switch (stopReason) {
            case 'end_turn':
            case 'stop_sequence':
              this.stopReason = 'stop'
              break
            case 'tool_use':
              this.stopReason = 'tool-calls'
              break
            // Both reasons end generation at a limit: keep partial text and let the
            // harness omit tool calls from the truncated turn. A rejected prompt's
            // error event still uses CONTEXT_WINDOW_EXCEEDED in anthropicFailure.
            case 'max_tokens':
            case 'model_context_window_exceeded':
              this.stopReason = 'max-tokens'
              break
            case 'refusal':
              // A refusal is a stop the caller must be able to tell apart from a
              // completed turn; reporting it as an ordinary stop would present a
              // declined request as a finished answer.
              this.stopReason = 'refusal'
              break
            default:
              // `pause_turn` (the server paused for a server-side tool it is still running),
              // `compaction`, and every reason this adapter does not model leave the harness no
              // completed answer: continuing such a turn needs a request this adapter does not
              // build, and reporting an ordinary stop would present it as a finished one.
              this.unsupportedStopReason = stopReason
              break
          }
        }
        return chunks
      }
      case 'message_stop': {
        this.terminated = true
        // The delivery boundary as this terminal event found it: the finish chunk below is
        // this call's own output, not output already handed to the Host.
        const deliveredBefore = this.delivered
        let incompleteTool = this.incompleteToolSeen
        for (const [wireIndex, block] of [...this.blocks]) {
          this.blocks.delete(wireIndex)
          // A generation limit legitimately cuts a tool call short, and the harness drops
          // tool calls from a truncated turn; every other terminal state must present
          // executable arguments or fail rather than hand over a partial call.
          if (block.kind === 'tool-call' && this.stopReason !== 'max-tokens'
            && !hasCompleteToolArguments(block)) incompleteTool = true
          this.remember(block)
          chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) })
        }
        // A server-tool block the stream never closed is still something the next request
        // has to carry, the same way an unclosed harness block is emitted above.
        for (const wireIndex of [...this.openServerBlocks.keys()]) this.closeServer(wireIndex)
        this.emitUsage(chunks)
        if (incompleteTool && this.stopReason !== 'max-tokens') {
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: claudeFinishFailure({
                message: 'Anthropic ended the turn with an incomplete tool call',
                code: 'MALFORMED_RESPONSE',
              }, deliveredBefore),
            },
          })
        } else if (this.unsupportedStopReason !== undefined) {
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: claudeFinishFailure({
                message: `Anthropic ended the turn with unsupported stop reason "${this.unsupportedStopReason}"`,
                code: UNSUPPORTED_RESPONSE_CODE,
              }, deliveredBefore),
            },
          })
        } else if (this.stopReason === 'stop' && !this.sawAnyBlock && this.serverBlocks.length > 0) {
          // Server-tool blocks are not harness content, so this response has nothing to present,
          // and the request declared no server tool whose result the harness could act on. It
          // fails closed instead of taking the empty-response path, which would retry the same
          // request and could still end the turn with nothing shown.
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: claudeFinishFailure({
                message: 'Anthropic returned server-tool content with no harness-visible block',
                code: UNSUPPORTED_RESPONSE_CODE,
              }, deliveredBefore),
            },
          })
        } else if (this.stopReason === 'stop' && !this.sawAnyBlock) {
          chunks.push({
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
            },
          })
        } else {
          const replayState = this.replayEnvelope()
          chunks.push({
            type: 'finish',
            reason: { kind: this.stopReason },
            ...replayState === undefined ? {} : { replayState },
          })
        }
        return chunks
      }
      case 'error':
        throw anthropicFailure(event.error, this.isRefusal, this.profile, this.delivered)
      default:
        // ping and future event types carry no harness content.
        return chunks
    }
  }
}

/**
 * Consume an Anthropic SSE byte stream and yield harness StreamChunks.
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @param requestId - the response's `request-id` header, when it carried one.
 * @param isRefusal - classifies an in-band `error` event against the response it
 *   arrived on, so a refusal stated inside a 200 is not retried as a rate limit.
 * @param profile - the frozen compatibility profile this request was built under.
 * @param continuation - the identity facts this attempt was prepared under, when the adapter has
 *   them; they are recorded with every accepted response.
 * @returns the chunk stream; throws when the stream ends before `message_stop`, with the
 *   delivery boundary the caller needs to decide whether a replay is still permitted.
 */
export async function* streamAnthropic(
  stream: ReadableStream<Uint8Array>,
  onActivity?: () => void,
  requestId?: string,
  isRefusal?: ClaudeRefusalProbe,
  profile?: ClaudeProtocolProfile,
  continuation?: ClaudeContinuationMetadata,
  onMessageId?: (messageId: string) => void,
): AsyncGenerator<StreamChunk> {
  const translator = new AnthropicStreamTranslator(requestId, isRefusal, profile ?? CLAUDE_PROTOCOL_PROFILE, continuation, onMessageId)
  for await (const sseEvent of parseSse(stream, onActivity)) {
    let event: AnthropicStreamEvent
    try {
      event = JSON.parse(sseEvent.data) as AnthropicStreamEvent
    } catch {
      throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }
    yield* translator.push(event)
    if (translator.terminated) return
  }
  // The body ended without its terminal event. The response was accepted, so this request has
  // certainly been sent and its outcome is unknown: replaying it could submit the same turn
  // twice however little was delivered, and no delivery boundary changes that. A transport
  // failure that never produced a response is a different case, raised by the caller's fetch.
  throw pluginLlmError(
    'Anthropic SSE stream ended before message_stop',
    STREAM_INCOMPLETE_CODE,
    { retryDisposition: 'forbid' },
  )
}
