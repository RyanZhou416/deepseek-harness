/**
 * Per-conversation ACP session state and the turn pump that maps one ACP
 * prompt turn onto DSH model steps.
 *
 * An ACP prompt turn can span many model calls: the agent calls a DSH tool
 * through the MCP bridge, the call parks, and the pump ends the current DSH
 * step with `finish(tool-calls)`. DSH runs the tool through its own pipeline
 * and opens the next step with the result, which resolves the parked call and
 * resumes the same ACP turn. Parked calls that outlive the agent's MCP
 * deadline are relayed through the `dsh_await_result` tool.
 * @module dsh-llm-antigravity-acp/conversation
 */
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm';
import { AGENT_TOOL_PREFIX, CALL_TOOL_NAME } from "./history.js";
import { labeled } from "./labels.js";
import { MarkdownFileUriNormalizer } from "./markdown-normalize.js";
import { AsyncQueue, deferred } from "./util.js";
export { CALL_TOOL_NAME };
/** Agent-side transport retry notice streamed as message text, e.g. `⚠ API error (attempt 1): …`. */
const AGENT_RETRY_NOTICE = /^\s*⚠\s*(?:Error:\s*)?API error \(attempt \d+\)/i;
/** Prefix of `AGENT_RETRY_NOTICE` while its opening words arrive across chunks. */
const AGENT_RETRY_PREFIX = /^\s*⚠\s*(?:e(?:r(?:r(?:o(?:r:?)?)?)?)?\s*)?(?:a(?:p(?:i(?:\s+e(?:r(?:r(?:o(?:r(?:\s*\((?:a(?:t(?:t(?:e(?:m(?:p(?:t(?:\s*\d*)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;
/** Lone warning prefix (`⚠` or `⚠ Error:`) before the notice body arrives. */
const WARNING_PREFIX = /^\s*⚠(?:\s*e(?:r(?:r(?:o(?:r:?)?)?)?)?)?\s*$/i;
/** First sentence of the notice agy inserts when one generation hits its own output cap. */
const OUTPUT_LIMIT_HEAD = 'your previous response was cut off because it exceeded the output token limit';
/** Second sentence of that same notice. */
const OUTPUT_LIMIT_TAIL = 'please continue from where you left off, keeping your response shorter';
/** Terminal step error agy streams as message text when upstream connection attempts fail. */
const NETWORK_ISSUE_MESSAGE = 'There was a network issue connecting to the server, please try again.';
const NETWORK_ISSUE_HEAD = 'there was a network issue connecting to the server, please try again';
/** Terminal step error agy streams as message text when upstream rejects the turn for high traffic. */
const HIGH_TRAFFIC_MESSAGE = 'Our servers are experiencing high traffic right now, please try again in a minute.';
const HIGH_TRAFFIC_HEAD = 'our servers are experiencing high traffic right now, please try again in a minute';
/** Terminal 429 overload notice agy 1.5.22+ streams as message text after exhausting its internal retries. */
const RESOURCE_EXHAUSTED_PREFIX = 'RESOURCE_EXHAUSTED';
/** Streamed gRPC status prefixes emitted by agy 1.5.22+ on terminal executor failures. */
const GRPC_NOTICE_PREFIXES = [
    { prefix: RESOURCE_EXHAUSTED_PREFIX, code: 'RATE_LIMIT' },
    { prefix: 'INVALID_ARGUMENT', code: 'TRANSPORT', requireDetail: /request contains an invalid argument/i },
    { prefix: 'INTERNAL', code: 'SERVER' },
    { prefix: 'UNAVAILABLE', code: 'SERVER' },
    { prefix: 'DEADLINE_EXCEEDED', code: 'TIMEOUT' },
];
/** Terminal step error agy streams when upstream discards a generation attempt mid-stream. */
const DISCARDED_GENERATION_MESSAGE = 'A response attempt was discarded due to a generation error.';
const DISCARDED_GENERATION_HEAD = 'a response attempt was discarded due to a generation error';
/** Collapse agy's warning mark and line breaks so the notice can be recognized across chunks. */
function noticeText(raw) {
    return raw.replace(/⚠/g, ' ').replace(/\bError:/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}
function matchTerminalNotice(raw, text, head, code, message, final) {
    const full = `${head}.`;
    const marked = raw.includes('⚠');
    if (text === full || (marked && text.startsWith(`${full} `))) {
        // Without `⚠`, hold until `final` so a model reply that quotes the sentence
        // and continues explaining it is emitted intact.
        return marked || final ? { kind: 'error', code, message } : { kind: 'hold' };
    }
    if (text === head) {
        return final ? { kind: 'error', code, message } : { kind: 'hold' };
    }
    if (!final && full.startsWith(text)) {
        return { kind: 'hold' };
    }
    return undefined;
}
/**
 * Classify text against agy's output-cap continuation notice.
 * `drop` is only that notice, `hold` is still a prefix of it, `emit` is model text.
 */
export function classifyOutputLimitNotice(raw) {
    const text = noticeText(raw);
    if (text.length === 0)
        return 'emit';
    const stripped = text.replace(/\s*retries remaining:\s*\d*\s*$/i, '').trim();
    const retry = text.slice(stripped.length).trim();
    if (retry.length > 0 && !/^retries remaining:\s*\d*$/i.test(retry))
        return 'emit';
    if (stripped.length === 0)
        return /^retries remaining:\s*\d+$/i.test(text) ? 'drop' : 'emit';
    const full = `${OUTPUT_LIMIT_HEAD} ${OUTPUT_LIMIT_TAIL}`;
    if (stripped === full || stripped === OUTPUT_LIMIT_HEAD || stripped === OUTPUT_LIMIT_TAIL)
        return 'drop';
    if (full.startsWith(stripped) && stripped.startsWith('your previous'))
        return 'hold';
    if (OUTPUT_LIMIT_TAIL.startsWith(stripped) && stripped.startsWith('please continue from where you left off'))
        return 'hold';
    if ('retries remaining:'.startsWith(text) && text.startsWith('retries'))
        return 'hold';
    return 'emit';
}
/**
 * Classify buffered `agent_message_chunk` text against agy's non-model notices.
 * @param raw - buffered message text since the last emitted or dropped chunk.
 * @param final - true when the message stream ended or switched away from text.
 * @returns how the turn should handle `raw`.
 */
export function classifyAgentNotice(raw, final = false) {
    const outputLimit = classifyOutputLimitNotice(raw);
    if (outputLimit === 'drop')
        return { kind: 'drop' };
    if (outputLimit === 'hold')
        return final ? { kind: 'emit' } : { kind: 'hold' };
    if (AGENT_RETRY_NOTICE.test(raw))
        return { kind: 'drop' };
    const warningBody = raw.trim().replace(/^⚠\s*(?:Error:\s*)?/i, '');
    if (raw.includes('⚠') && warningBody.length > 0) {
        const upperBody = warningBody.toUpperCase();
        for (const spec of GRPC_NOTICE_PREFIXES) {
            const match = new RegExp(`^${spec.prefix}\\b`, 'i').exec(warningBody);
            if (match !== null) {
                // agy's terminal notice after its own retry loop; hold until the line ends.
                const start = raw.toUpperCase().indexOf(spec.prefix);
                const lineEnded = start >= 0 && /\n/.test(raw.slice(start));
                if (!final && !lineEnded)
                    return { kind: 'hold' };
                const firstLine = (warningBody.split('\n')[0] ?? warningBody).trim();
                if (spec.requireDetail !== undefined && !spec.requireDetail.test(firstLine))
                    break;
                return { kind: 'error', code: spec.code, message: firstLine };
            }
            if (!final && spec.prefix.startsWith(upperBody)) {
                return { kind: 'hold' };
            }
        }
    }
    if (!final && (WARNING_PREFIX.test(raw) || AGENT_RETRY_PREFIX.test(raw.trim()))) {
        return { kind: 'hold' };
    }
    const text = noticeText(raw);
    if (text.length === 0)
        return { kind: 'emit' };
    const network = matchTerminalNotice(raw, text, NETWORK_ISSUE_HEAD, 'TRANSPORT', NETWORK_ISSUE_MESSAGE, final);
    if (network !== undefined)
        return network;
    const traffic = matchTerminalNotice(raw, text, HIGH_TRAFFIC_HEAD, 'RATE_LIMIT', HIGH_TRAFFIC_MESSAGE, final);
    if (traffic !== undefined)
        return traffic;
    const discarded = matchTerminalNotice(raw, text, DISCARDED_GENERATION_HEAD, 'TRANSPORT', DISCARDED_GENERATION_MESSAGE, final);
    if (discarded !== undefined)
        return discarded;
    return { kind: 'emit' };
}
/** Tool the agent calls to keep waiting on a relayed DSH tool result. */
export const AWAIT_TOOL_NAME = 'dsh_await_result';
/** MCP descriptor of {@link AWAIT_TOOL_NAME}. */
export const AWAIT_TOOL = {
    name: AWAIT_TOOL_NAME,
    description: 'Wait for the result of a harness tool call that reported it is still running. Call this only when a tool result tells you to, passing the call_id it gave.',
    inputSchema: {
        type: 'object',
        properties: { call_id: { type: 'string', description: 'The call id from the still-running notice.' } },
        required: ['call_id'],
    },
};
/** MCP descriptor of {@link CALL_TOOL_NAME} (~340B, stays below agy's lazy cutoff). */
export const CALL_TOOL = {
    name: CALL_TOOL_NAME,
    description: 'Invoke any harness tool by exact name when mcp_dsh_<name> is absent from your direct tool declarations.',
    inputSchema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: 'Exact DSH tool name without mcp_dsh_ prefix.' },
            arguments: { type: 'object', description: 'Arguments object matching that tool schema.' },
        },
        required: ['name'],
    },
};
/** Maximum in-place continuation prompts sent per turn when `agy` ends a turn right after a native permission denial. */
export const MAX_PERMISSION_CONTINUATIONS = 2;
/** Maximum in-place continuation prompts sent for one step when `agy` ends a turn with no non-whitespace visible output or tool calls. */
export const MAX_EMPTY_END_TURN_CONTINUATIONS = 1;
/**
 * Maximum self-healing serialized-tool retries per identical request after upstream
 * aborts generation with a bare generic `INVALID_ARGUMENT (code 400): Request contains
 * an invalid argument.`. Caps total tries at `1 + MAX_INVALID_ARG_SERIAL_RETRIES` (3)
 * instead of burning 5 identical blind cold replays.
 */
export const MAX_INVALID_ARG_SERIAL_RETRIES = 2;
/** Pattern matching upstream's bare generic HTTP 400 with no field or schema detail. */
const BARE_INVALID_ARGUMENT_DETAIL = /\bINVALID_ARGUMENT\b[\s\S]{0,60}\bRequest contains an invalid argument\b/i;
/**
 * Whether an error is upstream's bare generic `INVALID_ARGUMENT (code 400): Request
 * contains an invalid argument.` (observed mid-stream on `gemini-4-neon` when emitting
 * parallel `call_mcp_tool` calls, especially alongside `todo_write`).
 * Specific 400 diagnostics (such as unsupported image MIME types or context limits) return false.
 * @param error - thrown failure from a turn or JSON-RPC call.
 * @returns true only for the bare generic 400.
 */
export function isBareInvalidArgumentError(error) {
    if (error === undefined || error === null)
        return false;
    const code = error?.code;
    if (code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'UPSTREAM_INVALID_ARGUMENT')
        return false;
    const message = error instanceof Error ? error.message : String(error);
    return BARE_INVALID_ARGUMENT_DETAIL.test(message);
}
/**
 * Protocol-level retry hint appended to the final ACP prompt block after a bare
 * `INVALID_ARGUMENT (code 400)` abort so the retry avoids deterministic parallel
 * `call_mcp_tool` generation without disabling parallel tools on normal turns.
 * @param attempt - 1-based serialized retry index (`0` returns `undefined`).
 * @param hasTools - whether the current request exposes tools.
 * @returns notice text to append, or `undefined` on the initial normal attempt.
 */
export function serialToolRetryHint(attempt, hasTools = true) {
    if (!Number.isInteger(attempt) || attempt <= 0)
        return undefined;
    if (!hasTools) {
        return '[HARNESS_NOTICE] The previous generation attempt for this step was aborted mid-stream by the upstream server with HTTP 400 (INVALID_ARGUMENT). Retry this step with a concise, direct response.';
    }
    if (attempt === 1) {
        return [
            '[HARNESS_NOTICE] The previous generation attempt for this step was aborted mid-stream by the upstream server with HTTP 400 (INVALID_ARGUMENT), which commonly occurs when streaming multiple parallel MCP tool calls (especially alongside todo_write).',
            'To complete this step reliably:',
            '1. Emit AT MOST ONE tool call in this response (do NOT call multiple tools in parallel).',
            '2. Skip calling todo_write in this step if you need to call another tool (you can update todos in a later step).',
            'This restriction applies ONLY to this single retry step; once this step succeeds, resume normal parallel tool calling and todo_write freely on all subsequent steps. Proceed directly with the single most important next action.',
        ].join('\n');
    }
    return [
        '[HARNESS_NOTICE] Two consecutive generation attempts for this step were aborted mid-stream by the upstream server with HTTP 400 (INVALID_ARGUMENT).',
        'You MUST avoid parallel tool calls and large combined tool payloads in this step:',
        '1. Emit ONLY ONE small, self-contained tool call (NEVER combine todo_write with another tool, and NEVER emit multiple tool calls in one response).',
        '2. If no single small tool call is safe, reply briefly in plain text stating the next concrete step without calling any tool.',
        'This restriction applies ONLY to this single retry step; once this step succeeds, resume normal parallel tool calling and todo_write freely on all subsequent steps.',
    ].join('\n');
}
/**
 * Return a new prompt-block array with a trailing text notice appended when `notice` is non-empty.
 * Does not mutate the caller's array.
 * @param blocks - ACP prompt blocks.
 * @param notice - optional notice text.
 * @returns original blocks when `notice` is empty, otherwise a shallow copy with the notice block appended.
 */
export function appendPromptNotice(blocks, notice) {
    if (typeof notice !== 'string' || notice.trim().length === 0)
        return blocks;
    return [...blocks, { type: 'text', text: `\n\n${notice}` }];
}
/**
 * Retryable failure emitted while serialized-tool recovery retries remain for a bare
 * `INVALID_ARGUMENT (code 400)`. Uses a short 1s retry hint so DSH retries promptly.
 * @param cause - underlying bare 400 failure.
 * @returns retryable `TRANSPORT` LlmError.
 */
export function upstreamInvalidArgumentRetryError(cause) {
    const raw = cause instanceof Error ? cause.message : String(cause);
    return new LlmError(labeled('TRANSPORT', raw), 'TRANSPORT', { cause, providerRetryAfterMs: 1_000 });
}
/**
 * Non-retryable terminal failure raised once serialized-tool recovery retries are exhausted
 * for a bare `INVALID_ARGUMENT (code 400)`.
 * @param cause - underlying bare 400 failure.
 * @returns non-retryable `UPSTREAM_INVALID_ARGUMENT` LlmError with actionable guidance.
 */
export function upstreamInvalidArgumentExhaustedError(cause) {
    return new LlmError(labeled('UPSTREAM_INVALID_ARGUMENT', '上游流式生成工具调用时连续触发 HTTP 400 (INVALID_ARGUMENT)，已自动尝试单工具串行重试仍未恢复；本次工具调用未执行。建议临时切换模型/思考档位跑过此步，或明确指示先只执行单个小步骤（跳过 todo_write）。'), 'UPSTREAM_INVALID_ARGUMENT', { cause });
}
/**
 * Failure that ends one step as degraded, so the harness request-retry layer
 * asks for the identical request again about a second later and the plugin
 * re-answers inside the same ACP session.
 * @returns the tagged failure with the harness retry hint.
 */
export function degradedRouteError() {
    return new LlmError(labeled('DEGRADED_ROUTE', '上游把这次回答分到了降级线路，已在原会话重新生成。'), 'DEGRADED_ROUTE', { providerRetryAfterMs: 1_000 });
}
/**
 * Failure that ends a step whose degraded tool call never recovered within the
 * automatic re-answer budget; the tool was never executed.
 * @returns the terminal failure.
 */
export function degradedExhaustedError() {
    return new LlmError(labeled('DEGRADED_ROUTE_EXHAUSTED', '上游连续把这次回答分到了降级线路；本次工具调用没有执行，请稍后重试。'), 'DEGRADED_ROUTE_EXHAUSTED');
}
/**
 * Whether a failure asks for (or reports the end of) an automatic re-answer.
 * Neither is upstream quota: such failures must never cool an account down,
 * fail a step over to another account, or reset the ACP session.
 * @param error - the failure.
 * @returns true for {@link degradedRouteError} and {@link degradedExhaustedError}.
 */
export function isReanswerFailure(error) {
    const code = error?.code;
    return code === 'DEGRADED_ROUTE' || code === 'DEGRADED_ROUTE_EXHAUSTED';
}
/** One running ACP prompt turn. */
export class AcpTurn {
    turnTag;
    nativeMode;
    events = new AsyncQueue();
    /** Calls handed to DSH whose results have not arrived yet. */
    pendingCalls = new Map();
    /** Calls the agent issued during this turn. */
    calls = new Map();
    /** DSH steps this turn has ended with `tool-calls`. */
    toolSteps = 0;
    /** Long-decode continuations sent in this turn. */
    continuations = 0;
    /** In-place continuations sent after `agy` aborted `session/prompt` on a denied native built-in tool call. */
    permissionContinuations = 0;
    /** In-place continuations sent after `agy` ended a turn with empty or whitespace-only text and no tool calls. */
    emptyContinuations = 0;
    /** Unhandled native built-in permission denials since the last visible text or MCP tool park. */
    pendingNativeDenials = [];
    /** Most recent native built-in permission denial in this turn, used as visible fallback after continuation cap. */
    lastNativeDenial;
    /** Most recent MCP tool permission denial in this turn, so a zero-output abort surfaces PERMISSION_DENIED instead of EMPTY_RESPONSE. */
    lastMcpDenial;
    /** The agent ended the prompt. */
    finished = false;
    /** The active `session/prompt` RPC has settled (resolved or rejected), even if earlier events remain unread in `events`. */
    promptDone = false;
    /** Parked call ids currently answered with a still-running notice while waiting for `dsh_await_result`. */
    relayingCallIds = new Set();
    /** Text buffered while `relaying` is active; discarded on `dsh_await_result` or flushed if the turn moves on without awaiting. */
    relaySuppressedText = '';
    /** Thought chunks buffered while `relaying` is active; discarded on `dsh_await_result` or flushed if the turn moves on without awaiting. */
    relaySuppressedThought = '';
    /** The turn produced visible text or a tool call. */
    produced = false;
    /** Agent-side transport retry notices dropped from the output. */
    retryNotices = 0;
    /** Terminal transport or overload failure reported as message text by agy. */
    agentFailure;
    /** Message text that may still be the start of an agy status notice. */
    noticeHold = '';
    /** Model calls inside this turn whose usage was already emitted per-step from SQLite. */
    emittedCalls = 0;
    /** Cumulative raw token counts already emitted per-step from SQLite during this turn. */
    emittedRaw = {
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
    };
    /** Usage read from the session DB for the step that is ending, not yet reported. */
    stagedUsage;
    /** Built-in non-MCP toolCallIds already traced to `reasoning` in `native` mode. */
    tracedToolCallIds = new Set();
    nextCall = 0;
    /**
     * @param turnTag - unique per-turn hex tag used in synthesized call ids (`agy_<turnTag>_<n>`).
     * @param nativeMode - whether to emit concise `[agy]` reasoning traces for built-in tool calls.
     */
    constructor(turnTag, nativeMode = false) {
        this.turnTag = turnTag;
        this.nativeMode = nativeMode;
    }
    /** Whether any parked call is currently waiting for the agent to issue `dsh_await_result`. */
    get relaying() {
        return this.relayingCallIds.size > 0;
    }
    set relaying(value) {
        if (value) {
            this.relayingCallIds.add('__legacy__');
        }
        else {
            this.relayingCallIds.clear();
            this.relaySuppressedText = '';
            this.relaySuppressedThought = '';
        }
    }
    /** Mark a parked call as waiting for `dsh_await_result` after the relay timer fired. */
    beginRelay(callId) {
        this.relayingCallIds.add(callId);
    }
    /** Clear relay suppression for a specific call id once awaited or resolved. */
    endRelay(callId) {
        this.relayingCallIds.delete(callId);
        if (this.relayingCallIds.size === 0) {
            this.relaySuppressedText = '';
            this.relaySuppressedThought = '';
        }
    }
    /**
     * Release relay suppression when the agent moves on (new tool call or turn end)
     * instead of calling `dsh_await_result`, optionally restoring buffered output.
     */
    clearRelay(flushSuppressed = true) {
        const thought = this.relaySuppressedThought;
        const text = this.relaySuppressedText;
        this.relayingCallIds.clear();
        this.relaySuppressedThought = '';
        this.relaySuppressedText = '';
        if (!flushSuppressed)
            return { thought: '', text: '' };
        return { thought, text };
    }
    recordOrPushText(text) {
        if (text.length === 0)
            return;
        if (this.relaying)
            this.relaySuppressedText += text;
        else
            this.events.push({ kind: 'text', text });
    }
    recordOrPushThought(text) {
        if (text.length === 0)
            return;
        if (this.relaying)
            this.relaySuppressedThought += text;
        else
            this.events.push({ kind: 'thought', text });
    }
    /**
     * Record one batch of per-step model usage read from the local session DB.
     * @param batch - per-step usage batch consumed since the previous cursor.
     */
    recordStepBatch(batch) {
        this.emittedCalls += batch.calls;
        this.emittedRaw.inputTokens += batch.usage.inputTokens ?? 0;
        this.emittedRaw.outputTokens += batch.usage.outputTokens ?? 0;
        this.emittedRaw.cachedReadTokens += batch.usage.cachedReadTokens ?? 0;
        this.emittedRaw.cachedWriteTokens += batch.usage.cachedWriteTokens ?? 0;
        this.emittedRaw.thoughtTokens += batch.usage.thoughtTokens ?? 0;
    }
    /**
     * Hold usage a read consumed for the step that is ending, so it is reported exactly
     * once: the degradation gate and the end-of-turn check read the same batch the step
     * reports, and a second read would find nothing left.
     * @param sample - usage of the model steps read so far in this step.
     */
    stageStepUsage(sample) {
        const staged = this.stagedUsage;
        if (staged === undefined) {
            this.stagedUsage = { calls: sample.calls, usage: { ...sample.usage }, steps: [...sample.steps] };
            return;
        }
        staged.calls += sample.calls;
        staged.steps.push(...sample.steps);
        staged.usage.inputTokens = (staged.usage.inputTokens ?? 0) + (sample.usage.inputTokens ?? 0);
        staged.usage.outputTokens = (staged.usage.outputTokens ?? 0) + (sample.usage.outputTokens ?? 0);
        staged.usage.cachedReadTokens = (staged.usage.cachedReadTokens ?? 0) + (sample.usage.cachedReadTokens ?? 0);
        staged.usage.cachedWriteTokens = (staged.usage.cachedWriteTokens ?? 0) + (sample.usage.cachedWriteTokens ?? 0);
        staged.usage.thoughtTokens = (staged.usage.thoughtTokens ?? 0) + (sample.usage.thoughtTokens ?? 0);
        staged.usage.totalTokens = (staged.usage.totalTokens ?? 0) + (sample.usage.totalTokens ?? 0);
    }
    /**
     * Take the usage staged for the step that is ending.
     * @returns the staged sample and clears it.
     */
    takeStepUsage() {
        const staged = this.stagedUsage;
        this.stagedUsage = undefined;
        return staged;
    }
    /**
     * Whether an earlier read already staged usage for the step that is ending: the
     * tool gate and the end-of-turn check read the generation this step reports.
     */
    hasStagedUsage() {
        return this.stagedUsage !== undefined;
    }
    /**
     * Drop the usage staged for a step that will never be delivered, counting it as
     * already emitted so a later fallback subtraction never reports it twice.
     */
    discardStagedUsage() {
        const staged = this.takeStepUsage();
        if (staged !== undefined)
            this.recordStepBatch(staged);
    }
    /**
     * Record one denied native built-in tool call so an immediate zero-output
     * `end_turn` from `agy` can continue in-place instead of failing with `EMPTY_RESPONSE`.
     * @param denial - the refused native built-in call details.
     */
    noteNativeDenial(denial) {
        this.pendingNativeDenials.push(denial);
        this.lastNativeDenial = denial;
    }
    /**
     * Record one refused MCP tool permission request so a subsequent zero-output
     * `end_turn` surfaces `PERMISSION_DENIED` rather than retrying as `EMPTY_RESPONSE`.
     * @param denial - the refused MCP tool details.
     */
    noteMcpDenial(denial) {
        this.lastMcpDenial = denial;
    }
    /**
     * Register one agent tool call.
     * @param name - DSH tool name.
     * @param args - parsed arguments.
     * @returns the parked call.
     */
    park(name, args) {
        // If the agent issued a new tool call while a prior relay flag was active,
        // clear relay suppression so subsequent output is never silently swallowed.
        const restored = this.clearRelay(true);
        if (restored.thought.length > 0)
            this.events.push({ kind: 'thought', text: restored.thought });
        if (restored.text.length > 0)
            this.events.push({ kind: 'text', text: restored.text });
        const held = this.recoverNoticeHold();
        if (held.length > 0)
            this.events.push({ kind: 'text', text: held });
        this.agentFailure = undefined;
        this.pendingNativeDenials.length = 0;
        this.lastMcpDenial = undefined;
        const call = {
            id: ToolCallId(`agy_${this.turnTag}_${++this.nextCall}`),
            name,
            argumentsJson: JSON.stringify(args),
            result: deferred(),
            activeWaiters: 0,
            relayed: false,
            aborted: false,
        };
        this.calls.set(call.id, call);
        this.events.push({ kind: 'park', call });
        return call;
    }
    /**
     * Route one ACP session update into the event queue.
     * @param update - the agent notification.
     */
    onUpdate(update) {
        const text = update.content?.type === 'text' ? update.content.text ?? '' : '';
        if (update.sessionUpdate === 'agent_message_chunk' && text.length > 0) {
            this.consumeMessage(text);
            return;
        }
        if (update.sessionUpdate === 'agent_thought_chunk') {
            const held = this.recoverNoticeHold();
            if (held.length > 0)
                this.recordOrPushText(held);
            if (text.length > 0)
                this.recordOrPushThought(text);
            return;
        }
        if (this.nativeMode
            && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
            && typeof update.toolCallId === 'string'
            && update.toolCallId.length > 0
            && !this.tracedToolCallIds.has(update.toolCallId)) {
            const summary = summarizeNativeBuiltinToolUpdate(update);
            if (summary !== undefined) {
                this.tracedToolCallIds.add(update.toolCallId);
                const held = this.recoverNoticeHold();
                if (held.length > 0)
                    this.recordOrPushText(held);
                this.recordOrPushThought(`\n[agy] ${summary}\n`);
            }
        }
    }
    /**
     * Keep a message chunk out of the chat while it matches or may still complete an agy status notice.
     * @param text - one streamed message chunk.
     */
    consumeMessage(text) {
        if (this.noticeHold.length === 0 && this.agentFailure !== undefined && text.trim().length === 0) {
            return;
        }
        const combined = this.noticeHold + text;
        const verdict = classifyAgentNotice(combined, false);
        if (verdict.kind === 'hold') {
            this.noticeHold = combined;
            return;
        }
        this.noticeHold = '';
        if (verdict.kind === 'drop') {
            this.retryNotices++;
            return;
        }
        if (verdict.kind === 'error') {
            this.retryNotices++;
            this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code);
            return;
        }
        if (combined.trim().length > 0) {
            this.agentFailure = undefined;
            this.pendingNativeDenials.length = 0;
            this.lastMcpDenial = undefined;
        }
        this.recordOrPushText(combined);
    }
    /**
     * Release a held prefix once the message stream moves on.
     * A finished agy notice is counted and discarded (or recorded on `agentFailure`); anything else is returned for emission.
     * @returns model text to show, or an empty string.
     */
    recoverNoticeHold() {
        if (this.noticeHold.length === 0)
            return '';
        const held = this.noticeHold;
        this.noticeHold = '';
        const verdict = classifyAgentNotice(held, true);
        if (verdict.kind === 'drop') {
            this.retryNotices++;
            return '';
        }
        if (verdict.kind === 'error') {
            this.retryNotices++;
            this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code);
            return '';
        }
        if (this.agentFailure !== undefined && WARNING_PREFIX.test(held)) {
            return '';
        }
        if (held.trim().length > 0) {
            this.agentFailure = undefined;
            this.pendingNativeDenials.length = 0;
            this.lastMcpDenial = undefined;
        }
        return held;
    }
    /**
     * Abandon every parked call with an error result.
     * @param reason - message delivered to the agent.
     */
    abandon(reason) {
        this.clearRelay(false);
        for (const call of this.calls.values()) {
            call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true });
        }
        this.pendingCalls.clear();
    }
}
function summarizeNativeBuiltinToolUpdate(update) {
    const meta = update._meta;
    const mcpServer = update.mcpServerName ?? meta?.mcpServerName ?? meta?.serverName ?? meta?.server;
    if (typeof mcpServer === 'string' && mcpServer.length > 0)
        return undefined;
    if (typeof update.mcpToolName === 'string' && update.mcpToolName.length > 0)
        return undefined;
    if (typeof meta?.mcpToolName === 'string' && meta?.mcpToolName.length > 0)
        return undefined;
    const rawName = typeof update.name === 'string' && update.name.trim().length > 0
        ? update.name.trim()
        : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '');
    const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : '';
    if (rawName.startsWith('mcp_') || rawTitle.startsWith('mcp_'))
        return undefined;
    let detail = '';
    if (Array.isArray(update.locations) && typeof update.locations[0]?.path === 'string') {
        detail = update.locations[0].path.trim();
    }
    else if (update.rawInput !== null && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
        const rec = update.rawInput;
        const candidate = rec.Path ?? rec.path ?? rec.CommandLine ?? rec.command ?? rec.query;
        if (typeof candidate === 'string')
            detail = candidate.replace(/\s+/gu, ' ').trim();
    }
    if (detail.length > 100)
        detail = `${detail.slice(0, 99)}…`;
    const head = rawTitle.length > 0
        ? (rawName.length > 0 && rawTitle !== rawName && !rawTitle.includes(rawName) ? `${rawName}: ${rawTitle}` : rawTitle)
        : (rawName.length > 0 ? rawName : (typeof update.kind === 'string' && update.kind.length > 0 && update.kind !== 'other' ? update.kind : ''));
    if (head.length === 0)
        return undefined;
    const full = detail.length > 0 && !head.includes(detail) ? `${head} (${detail})` : head;
    return full.length > 160 ? `${full.slice(0, 159)}…` : full;
}
/**
 * Map one completed prompt or step sample to DSH token usage. When a single
 * sample spanned `calls` internal model steps (tool rounds or continuations),
 * prompt buckets are normalized by `calls` so DSH's native ContextMeter reflects
 * single-request context occupancy rather than the multi-step sum.
 *
 * `agy acp` reports `inputTokens` as uncached input only, disjoint from
 * `cachedReadTokens` and `cachedWriteTokens`, so every bucket is kept as
 * reported and the total is their sum.
 * @param usage - the agent's step or turn usage.
 * @param calls - model calls executed inside this sample (>= 1).
 * @param decodeMs - summed provider output streaming time in ms across the sample's model calls.
 * @returns DSH usage.
 */
export function toTokenUsage(usage, calls = 1, decodeMs) {
    if (usage === undefined)
        return undefined;
    const scale = Math.max(1, calls);
    const input = Math.max(0, Math.round((usage.inputTokens ?? 0) / scale));
    const cacheRead = Math.max(0, Math.round((usage.cachedReadTokens ?? 0) / scale));
    const cacheWrite = Math.max(0, Math.round((usage.cachedWriteTokens ?? 0) / scale));
    const output = Math.max(0, usage.outputTokens ?? 0);
    const reasoning = usage.thoughtTokens !== undefined && usage.thoughtTokens > 0
        ? Math.min(output, usage.thoughtTokens)
        : undefined;
    return {
        inputTokens: input,
        outputTokens: output,
        ...usage.cachedReadTokens !== undefined || cacheRead > 0 ? { cacheReadTokens: cacheRead } : {},
        ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
        ...reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {},
        ...decodeMs !== undefined && Number.isFinite(decodeMs) && decodeMs > 0 ? { decodeMs: Math.round(decodeMs) } : {},
        totalTokens: input + cacheRead + cacheWrite + output,
    };
}
/**
 * Stream one DSH step out of the running turn.
 * @param turn - the running ACP turn.
 * @param host - owner effects.
 * @param signal - DSH cancellation.
 * @yields DSH stream chunks ending with one finish chunk.
 */
export async function* pumpStep(turn, host, signal) {
    let index = 0;
    let open;
    let textNormalizer;
    const close = function* () {
        if (open === undefined)
            return;
        if (open.type === 'text' && textNormalizer !== undefined) {
            const flushed = textNormalizer.flush();
            if (flushed.length > 0) {
                open.text += flushed;
                yield { type: 'text-delta', index: open.index, text: flushed };
            }
            textNormalizer = undefined;
        }
        const block = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text };
        yield { type: 'block-end', index: open.index, block };
        open = undefined;
    };
    const append = function* (type, text) {
        if (open?.type !== type) {
            yield* close();
            open = { index: index++, type, text: '' };
            textNormalizer = type === 'text' ? new MarkdownFileUriNormalizer() : undefined;
            yield { type: 'block-start', index: open.index, blockType: type };
        }
        if (type === 'text') {
            const normalized = textNormalizer.push(text);
            if (normalized.length > 0) {
                open.text += normalized;
                yield { type: 'text-delta', index: open.index, text: normalized };
            }
            return;
        }
        open.text += text;
        yield { type: 'reasoning-delta', index: open.index, text };
    };
    let sawStepThought = false;
    let heldZeroThoughtText = '';
    let leadingWhitespace = '';
    let emittedVisibleText = false;
    let stepEmptyContinuations = 0;
    const emitText = function* (text) {
        if (text.length === 0)
            return;
        if (!emittedVisibleText) {
            if (text.trim().length === 0) {
                leadingWhitespace += text;
                return;
            }
            const combined = leadingWhitespace + text;
            leadingWhitespace = '';
            turn.produced = true;
            emittedVisibleText = true;
            yield* append('text', combined);
            return;
        }
        turn.produced = true;
        yield* append('text', text);
    };
    const flushHeldText = function* () {
        if (heldZeroThoughtText.length === 0)
            return;
        const text = heldZeroThoughtText;
        heldZeroThoughtText = '';
        yield* emitText(text);
    };
    for (;;) {
        const ready = await turn.events.wait(signal);
        if (!ready) {
            host.cancel();
            turn.abandon('The harness cancelled this request.');
            heldZeroThoughtText = '';
            leadingWhitespace = '';
            yield* close();
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        if (turn.events.peek()?.kind !== 'text') {
            const held = turn.recoverNoticeHold();
            if (held.length > 0) {
                if (turn.relaying) {
                    turn.recordOrPushText(held);
                }
                else if (host.holdZeroThoughtText === true && !sawStepThought && !emittedVisibleText) {
                    heldZeroThoughtText += held;
                }
                else {
                    yield* emitText(held);
                }
            }
        }
        const event = turn.events.shift();
        switch (event.kind) {
            case 'thought':
                sawStepThought = true;
                yield* flushHeldText();
                yield* append('reasoning', event.text);
                break;
            case 'text':
                if (host.holdZeroThoughtText === true && !sawStepThought && !emittedVisibleText) {
                    heldZeroThoughtText += event.text;
                }
                else {
                    yield* emitText(event.text);
                }
                break;
            case 'park': {
                yield* flushHeldText();
                leadingWhitespace = '';
                turn.produced = true;
                yield* close();
                const batch = [event.call];
                // Parallel calls of one model response arrive within a short window.
                while (await turn.events.wait(signal, host.parkSettleMs)) {
                    const next = turn.events.peek();
                    if (next?.kind !== 'park')
                        break;
                    turn.events.shift();
                    batch.push(next.call);
                }
                for (const call of batch) {
                    const blockIndex = index++;
                    turn.pendingCalls.set(call.id, call);
                    yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
                    yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson };
                    yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } };
                }
                const stepSample = await host.consumeStepUsage?.({ final: false });
                if (stepSample !== undefined) {
                    const usage = toTokenUsage(stepSample.usage, stepSample.calls, stepSample.decodeMs);
                    if (usage !== undefined)
                        yield { type: 'usage', usage };
                }
                turn.toolSteps++;
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            case 'done': {
                // If the turn ended while relay suppression was still active (for example the
                // model answered directly without calling `dsh_await_result`), flush buffered
                // output rather than silently dropping the entire response.
                if (turn.relaying || turn.relaySuppressedThought.length > 0 || turn.relaySuppressedText.length > 0) {
                    const restored = turn.clearRelay(true);
                    if (restored.thought.length > 0) {
                        sawStepThought = true;
                        yield* flushHeldText();
                        yield* append('reasoning', restored.thought);
                    }
                    if (restored.text.length > 0) {
                        yield* flushHeldText();
                        yield* emitText(restored.text);
                    }
                }
                if (turn.agentFailure !== undefined) {
                    heldZeroThoughtText = '';
                    leadingWhitespace = '';
                    turn.finished = true;
                    yield* close();
                    throw turn.agentFailure;
                }
                const stop = event.result.stopReason;
                if (stop === 'max_tokens' && turn.continuations < host.maxContinuations) {
                    yield* flushHeldText();
                    turn.continuations++;
                    void host.continuePrompt().then(result => turn.events.push({ kind: 'done', result }), (error) => turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) }));
                    break;
                }
                if (stop === 'end_turn' && turn.pendingNativeDenials.length > 0) {
                    const denials = turn.pendingNativeDenials.splice(0);
                    const maxPermCont = host.maxPermissionContinuations ?? MAX_PERMISSION_CONTINUATIONS;
                    if (host.continueAfterPermissionDenial !== undefined && turn.permissionContinuations < maxPermCont) {
                        yield* flushHeldText();
                        turn.permissionContinuations++;
                        void host.continueAfterPermissionDenial(denials).then(result => turn.events.push({ kind: 'done', result }), (error) => turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) }));
                        break;
                    }
                }
                if (stop === 'end_turn'
                    && !emittedVisibleText
                    && heldZeroThoughtText.trim().length === 0
                    && turn.lastNativeDenial === undefined
                    && turn.lastMcpDenial === undefined) {
                    const maxEmptyCont = host.maxEmptyContinuations ?? MAX_EMPTY_END_TURN_CONTINUATIONS;
                    if (host.continueAfterEmptyEndTurn !== undefined && stepEmptyContinuations < maxEmptyCont) {
                        heldZeroThoughtText = '';
                        leadingWhitespace = '';
                        yield* close();
                        stepEmptyContinuations++;
                        turn.emptyContinuations++;
                        void host.continueAfterEmptyEndTurn().then(result => turn.events.push({ kind: 'done', result }), (error) => turn.events.push({ kind: 'error', error: error instanceof Error ? error : new Error(String(error)) }));
                        break;
                    }
                }
                if (stop === 'end_turn' && host.verifyEndTurn !== undefined) {
                    const hadZeroThoughtHold = !sawStepThought && heldZeroThoughtText.trim().length > 0 && !emittedVisibleText;
                    if (await host.verifyEndTurn(hadZeroThoughtHold) === 'degrade') {
                        // The degraded answer is discarded: held text never reaches the
                        // transcript, and the step fails so the harness re-asks the same
                        // request. Reasoning already streamed stays.
                        heldZeroThoughtText = '';
                        leadingWhitespace = '';
                        turn.finished = true;
                        yield* close();
                        throw degradedRouteError();
                    }
                }
                yield* flushHeldText();
                leadingWhitespace = '';
                const stepProduced = emittedVisibleText;
                if (stop === 'end_turn' && !stepProduced && turn.lastNativeDenial !== undefined) {
                    const d = turn.lastNativeDenial;
                    const fallback = `Operation refused by DSH sandbox policy (${d.sandboxMode}): ${d.tool} (${d.reason}).`;
                    turn.produced = true;
                    emittedVisibleText = true;
                    yield* append('text', fallback);
                }
                turn.finished = true;
                yield* close();
                const calls = turn.toolSteps + turn.continuations + turn.permissionContinuations + turn.emptyContinuations + 1;
                host.recordUsage(event.result.usage, calls);
                const finalSample = await host.consumeStepUsage?.({ final: true });
                let usage;
                if (finalSample !== undefined) {
                    usage = toTokenUsage(finalSample.usage, finalSample.calls, finalSample.decodeMs);
                }
                else if (turn.emittedCalls > 0 && event.result.usage !== undefined) {
                    const total = event.result.usage;
                    const remInput = Math.max(0, (total.inputTokens ?? 0) - turn.emittedRaw.inputTokens);
                    const remOutput = Math.max(0, (total.outputTokens ?? 0) - turn.emittedRaw.outputTokens);
                    const remCacheRead = Math.max(0, (total.cachedReadTokens ?? 0) - turn.emittedRaw.cachedReadTokens);
                    const remCacheWrite = Math.max(0, (total.cachedWriteTokens ?? 0) - turn.emittedRaw.cachedWriteTokens);
                    const remThought = Math.max(0, (total.thoughtTokens ?? 0) - turn.emittedRaw.thoughtTokens);
                    const rem = {
                        inputTokens: remInput,
                        outputTokens: remOutput,
                        ...total.cachedReadTokens !== undefined ? { cachedReadTokens: remCacheRead } : {},
                        cachedWriteTokens: remCacheWrite,
                        thoughtTokens: remThought,
                        totalTokens: remInput + remCacheRead + remCacheWrite + remOutput,
                    };
                    const remCalls = Math.max(1, calls - turn.emittedCalls);
                    usage = toTokenUsage(rem, remCalls);
                }
                else {
                    usage = toTokenUsage(event.result.usage, calls);
                }
                if (usage !== undefined)
                    yield { type: 'usage', usage };
                if (stop === 'end_turn' && !emittedVisibleText && turn.lastMcpDenial !== undefined) {
                    const d = turn.lastMcpDenial;
                    throw new LlmError(labeled('PERMISSION_DENIED', `Antigravity MCP tool call refused (${d.tool}: ${d.reason})`), 'PERMISSION_DENIED');
                }
                if (stop === 'end_turn' && !emittedVisibleText) {
                    throw new LlmError(labeled('EMPTY_RESPONSE', 'Antigravity ended the turn without visible output'), 'EMPTY_RESPONSE');
                }
                switch (stop) {
                    case 'end_turn':
                        yield { type: 'finish', reason: { kind: 'stop' } };
                        return;
                    case 'max_tokens':
                        yield { type: 'finish', reason: { kind: 'max-tokens' } };
                        return;
                    case 'cancelled':
                        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Antigravity cancelled the turn', code: 'ABORTED' } } };
                        return;
                    case 'refusal':
                        yield { type: 'finish', reason: { kind: 'error', failure: { message: labeled('REFUSAL', 'Antigravity refused the request'), code: 'REFUSAL' } } };
                        return;
                    default:
                        yield { type: 'finish', reason: { kind: 'error', failure: { message: `Antigravity stopped: ${stop}`, code: 'PROVIDER_ERROR' } } };
                        return;
                }
            }
            case 'error':
                turn.finished = true;
                yield* close();
                throw event.error;
        }
    }
}
/**
 * Notice returned to the agent when a DSH tool outlives the MCP call deadline.
 * @param call - the still-running call.
 * @returns MCP result instructing the agent to keep waiting.
 */
export function relayNotice(call) {
    return {
        content: [{
                type: 'text',
                text: `The harness is still running tool call ${call.id} (${call.name}). Call ${AGENT_TOOL_PREFIX}${AWAIT_TOOL_NAME} with {"call_id":"${call.id}"} now to receive its result. Do not repeat the original call and do not answer the user before the result arrives.`,
            }],
    };
}
