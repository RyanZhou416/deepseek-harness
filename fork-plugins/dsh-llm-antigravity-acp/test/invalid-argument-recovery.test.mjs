import assert from 'node:assert/strict';
import test from 'node:test';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { AntigravityAdapter } from '../src/adapter.js';
import {
    appendPromptNotice,
    classifyAgentNotice,
    isBareInvalidArgumentError,
    MAX_INVALID_ARG_SERIAL_RETRIES,
    serialToolRetryHint,
    upstreamInvalidArgumentExhaustedError,
    upstreamInvalidArgumentRetryError,
} from '../src/conversation.js';
import { labeled } from '../src/labels.js';
import { AntigravityRuntime } from '../src/runtime.js';

test('isBareInvalidArgumentError matches only bare generic upstream HTTP 400 errors', () => {
    const notice = classifyAgentNotice('\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n', false);
    assert.equal(notice.kind, 'error');
    const noticeErr = new LlmError(labeled(notice.code, notice.message), notice.code);
    assert.equal(isBareInvalidArgumentError(noticeErr), true);

    const rpcErr = new Error('transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.: INVALID_ARGUMENT (code 400): Request contains an invalid argument.');
    assert.equal(isBareInvalidArgumentError(rpcErr), true);

    assert.equal(isBareInvalidArgumentError(new LlmError('INVALID_ARGUMENT (code 400): Unsupported image mime type.', 'PROVIDER_ERROR')), false);
    assert.equal(isBareInvalidArgumentError(new LlmError('INVALID_ARGUMENT (code 400): Request contains an invalid argument.', 'CONTEXT_WINDOW_EXCEEDED')), false);
    assert.equal(isBareInvalidArgumentError(upstreamInvalidArgumentExhaustedError(noticeErr)), false);
    assert.equal(isBareInvalidArgumentError(new LlmError('network reset', 'TRANSPORT')), false);
    assert.equal(isBareInvalidArgumentError(null), false);
    assert.equal(isBareInvalidArgumentError(undefined), false);
});

test('serialToolRetryHint and appendPromptNotice stay silent on attempt 0 and escalate on retries without mutating blocks', () => {
    assert.equal(serialToolRetryHint(0, true), undefined);
    assert.equal(serialToolRetryHint(-1, true), undefined);

    const first = serialToolRetryHint(1, true);
    assert.ok(first && first.includes('AT MOST ONE tool call') && first.includes('todo_write'));
    assert.ok(first.includes('ONLY to this single retry step') && first.includes('resume normal parallel tool calling'));

    const second = serialToolRetryHint(2, true);
    assert.ok(second && second.includes('Two consecutive generation attempts') && second.includes('ONLY ONE small'));
    assert.ok(second.includes('ONLY to this single retry step') && second.includes('resume normal parallel tool calling'));

    const noTools = serialToolRetryHint(1, false);
    assert.ok(noTools && noTools.includes('concise, direct response') && !noTools.includes('todo_write'));

    const base = [{ type: 'text', text: 'hello' }];
    assert.equal(appendPromptNotice(base, undefined), base);
    const appended = appendPromptNotice(base, first);
    assert.equal(base.length, 1);
    assert.equal(appended.length, 2);
    assert.equal(appended[0], base[0]);
    assert.equal(appended[1].type, 'text');
    assert.ok(appended[1].text.includes(first));
});

test('retry policy retries upstreamInvalidArgumentRetryError but stops on upstreamInvalidArgumentExhaustedError', () => {
    const adapter = new AntigravityAdapter({}, 'Antigravity', () => false);
    const policy = adapter.providerRetryPolicy('antigravity');
    assert.equal(policy.mode, 'normal');

    const retryErr = upstreamInvalidArgumentRetryError(new Error('INVALID_ARGUMENT (code 400): Request contains an invalid argument.'));
    assert.equal(retryErr.code, 'TRANSPORT');
    assert.equal(retryErr.failure.providerRetryAfterMs, 1_000);
    assert.equal(policy.retryableCodes.includes(retryErr.code), true);

    const exhaustedErr = upstreamInvalidArgumentExhaustedError(retryErr);
    assert.equal(exhaustedErr.code, 'UPSTREAM_INVALID_ARGUMENT');
    assert.ok(exhaustedErr.message.startsWith('[上游参数中断] '));
    assert.equal(policy.retryableCodes.includes(exhaustedErr.code), false);
});

/**
 * Create a lightweight mocked AntigravityRuntime that exercises attempt() + pump()
 * across multiple retries without spawning an external agy process.
 */
function createMockRuntime(promptBehavior) {
    const warnings = [];
    const runtime = Object.create(AntigravityRuntime.prototype);
    runtime.conversations = new Map();
    runtime.turnBudgets = new Map();
    runtime.tenants = new Map();
    runtime.slots = new Map();
    runtime.overrides = {};
    runtime.host = {
        config: {
            provider: 'antigravity',
            engineMode: 'native',
            promptCloak: false,
            coldSwitchSettleMs: 0,
            degradeAction: 'off',
            longDecodeContinuations: 0,
        },
        readImage: async () => undefined,
        log: {
            info: () => {},
            warn: msg => warnings.push(msg),
            error: () => {},
        },
    };
    runtime.sessions = {
        get: () => undefined,
        forget: () => {},
        put: () => {},
    };
    runtime.pool = {
        touch: () => {},
    };
    runtime.engineMode = () => 'native';
    runtime.effectivePromptCloak = () => false;
    runtime.defaultEffort = () => 'high';
    runtime.effectiveEffort = (_model, effort) => effort ?? 'high';
    runtime.nextTurnTag = () => 't1';
    runtime.pinUsageCursors = () => {};
    runtime.resetUsageReading = () => {};
    runtime.releaseTenant = () => {};
    runtime.persistConversation = () => {};
    runtime.recordUsage = () => {};
    runtime.noteUsage = () => {};
    runtime.fastDecodeWallTps = () => undefined;
    runtime.tryResumePersistedSession = async () => false;
    runtime.select = async () => false;

    const sentPrompts = [];
    let sessionSeq = 0;
    const fakeProc = {
        closeSession: async () => {},
        cancel: async () => {},
        prompt: async (sessionId, blocks) => {
            sentPrompts.push({ sessionId, blocks: blocks.map(b => b.text ?? '').join('\n') });
            return await promptBehavior(sentPrompts.length - 1, convRef.current);
        },
    };
    const convRef = { current: undefined };
    runtime.ensureSlotReady = async () => fakeProc;
    runtime.openSession = async (conv) => {
        conv.sessionId = `acp-${++sessionSeq}`;
        conv.process = fakeProc;
        conv.engineMode = 'native';
        conv.promptCloak = false;
        conv.dirty = false;
        convRef.current = conv;
    };

    const slot = {
        layout: { id: 'acc-1', workspace: 'C:/ws', geminiDir: 'C:/nonexistent-gemini-dir' },
        engineMode: 'native',
        preflight: { unlock: { status: 'unlocked' } },
    };

    return { runtime, slot, sentPrompts, warnings };
}

function sampleOptions(userText = 'Continue editing WorldVaultUploadDomain.h') {
    return {
        sessionId: 'session-test-invalid-arg',
        purpose: 'main',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        messages: [
            { id: 'u1', role: 'user', content: [{ type: 'text', text: userText }] },
        ],
        tools: [
            { name: 'pwsh', description: 'Run command', parameters: { type: 'object', properties: {} } },
            { name: 'todo_write', description: 'Update todos', parameters: { type: 'object', properties: {} } },
        ],
    };
}

async function drainAttempt(runtime, conv, slot, options) {
    const chunks = [];
    for await (const chunk of runtime.attempt(conv, slot, options)) {
        chunks.push(chunk);
    }
    return chunks;
}

test('AntigravityRuntime self-heals bare mid-stream INVALID_ARGUMENT on retry 1 with single-tool hint and clears state on success', async () => {
    const { runtime, slot, sentPrompts } = createMockRuntime(async (callIndex, conv) => {
        if (callIndex === 0) {
            conv.turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning parallel calls...' } });
            conv.turn.onUpdate({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n' },
            });
            return { stopReason: 'end_turn' };
        }
        conv.turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered with single step.' } });
        return { stopReason: 'end_turn' };
    });

    const opts = sampleOptions();
    const conv = runtime.createConversation('conv-1', 'main', opts.sessionId);

    // Attempt 0: normal prompt (no hint) -> fails with retryable TRANSPORT
    await assert.rejects(
        () => drainAttempt(runtime, conv, slot, opts),
        err => err instanceof LlmError && err.code === 'TRANSPORT' && err.failure.providerRetryAfterMs === 1_000,
    );
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].blocks.includes('[HARNESS_NOTICE]'), false);
    assert.equal(conv.invalidArgRecovery.attempts, 1);

    // Attempt 1 (retry): receives single-tool serialization hint -> succeeds & resets state
    const chunks = await drainAttempt(runtime, conv, slot, opts);
    assert.equal(sentPrompts.length, 2);
    assert.ok(sentPrompts[1].blocks.includes('AT MOST ONE tool call'));
    assert.ok(sentPrompts[1].blocks.includes('todo_write'));
    assert.equal(conv.invalidArgRecovery.attempts, 0);
    assert.ok(chunks.some(c => c.type === 'text-delta' && c.text.includes('Recovered with single step.')));

    // Next distinct request: clean prompt without any leftover hint
    const nextOpts = {
        ...opts,
        messages: [
            ...opts.messages,
            { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Next step' }] },
        ],
    };
    await drainAttempt(runtime, conv, slot, nextOpts);
    assert.equal(sentPrompts.length, 3);
    assert.equal(sentPrompts[2].blocks.includes('[HARNESS_NOTICE]'), false);
});

test('AntigravityRuntime escalates hint on retry 2 and stops with non-retryable UPSTREAM_INVALID_ARGUMENT after budget exhaustion', async () => {
    const { runtime, slot, sentPrompts } = createMockRuntime(async (_callIndex, conv) => {
        conv.turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } });
        conv.turn.onUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n' },
        });
        return { stopReason: 'end_turn' };
    });

    const opts = sampleOptions();
    const conv = runtime.createConversation('conv-2', 'main', opts.sessionId);

    // Attempt 0 -> retryable TRANSPORT (schedules serial retry 1)
    await assert.rejects(() => drainAttempt(runtime, conv, slot, opts), err => err.code === 'TRANSPORT');
    assert.equal(sentPrompts[0].blocks.includes('[HARNESS_NOTICE]'), false);

    // Attempt 1 -> soft hint, still fails -> retryable TRANSPORT (schedules serial retry 2)
    await assert.rejects(() => drainAttempt(runtime, conv, slot, opts), err => err.code === 'TRANSPORT');
    assert.ok(sentPrompts[1].blocks.includes('AT MOST ONE tool call'));

    // Attempt 2 -> strict hint, still fails -> non-retryable UPSTREAM_INVALID_ARGUMENT
    await assert.rejects(
        () => drainAttempt(runtime, conv, slot, opts),
        err => err instanceof LlmError && err.code === 'UPSTREAM_INVALID_ARGUMENT' && err.message.includes('上游参数中断'),
    );
    assert.equal(sentPrompts.length, 1 + MAX_INVALID_ARG_SERIAL_RETRIES);
    assert.ok(sentPrompts[2].blocks.includes('Two consecutive generation attempts'));
    assert.equal(conv.invalidArgRecovery.attempts, 0);
});

test('AntigravityRuntime resets invalidArgRecovery when a new request key arrives before retry', async () => {
    const { runtime, slot, sentPrompts } = createMockRuntime(async (callIndex, conv) => {
        if (callIndex === 0) {
            conv.turn.onUpdate({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n' },
            });
            return { stopReason: 'end_turn' };
        }
        conv.turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fresh request ok.' } });
        return { stopReason: 'end_turn' };
    });

    const opts1 = sampleOptions('First prompt');
    const conv = runtime.createConversation('conv-3', 'main', opts1.sessionId);

    await assert.rejects(() => drainAttempt(runtime, conv, slot, opts1), err => err.code === 'TRANSPORT');
    assert.equal(conv.invalidArgRecovery.attempts, 1);

    const opts2 = {
        ...opts1,
        messages: [
            { id: 'u-different', role: 'user', content: [{ type: 'text', text: 'Different prompt' }] },
        ],
    };
    await drainAttempt(runtime, conv, slot, opts2);
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentPrompts[1].blocks.includes('[HARNESS_NOTICE]'), false);
    assert.equal(conv.invalidArgRecovery.attempts, 0);
});
