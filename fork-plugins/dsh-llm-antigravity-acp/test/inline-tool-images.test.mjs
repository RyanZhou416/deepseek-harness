import assert from 'node:assert/strict';
import test from 'node:test';
import { AcpTurn } from '../src/conversation.js';
import { inputPrompt, replayPrompt, replayPromptChunks } from '../src/history.js';
import { AntigravityRuntime, buildInlineToolResultPrompt } from '../src/runtime.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function imageBlock(attachmentId, offloaded = false) {
    return {
        type: 'image',
        attachment: { attachmentId, mediaType: 'image/png', bytes: 128 },
        ...(offloaded ? { offloaded: true } : {}),
    };
}

function createDeliverRuntime(options = {}) {
    const warnings = [];
    const infos = [];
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
            inlineImageCancelGraceMs: options.graceMs ?? 10,
            inlineImageCancelTimeoutMs: options.timeoutMs ?? 60,
        },
        canReadImages: () => options.canReadImages ?? true,
        readImage: options.readImage ?? (async (block) => ({
            data: `b64:${block.attachment.attachmentId}`,
            mimeType: 'image/png',
        })),
        log: {
            info: msg => infos.push(msg),
            warn: msg => warnings.push(msg),
            error: () => {},
        },
    };
    runtime.nextTurnTag = () => 't-next';
    runtime.pinUsageCursors = () => {};
    return { runtime, warnings, infos };
}

function makeConv(pendingEntries, opts = {}) {
    const turn = new AcpTurn('t-prev', true);
    if (opts.finished)
        turn.finished = true;
    for (const entry of pendingEntries) {
        turn.pendingCalls.set(entry.id, entry);
        turn.calls.set(entry.id, entry);
    }
    const prevPrompt = deferred();
    if (opts.prevAlreadySettled)
        prevPrompt.resolve();
    const conv = {
        key: 'conv-img-test',
        sessionId: 'acp-warm-1',
        engineMode: 'native',
        promptGen: 1,
        promptSettled: prevPrompt.promise,
        turn,
        reportedToolCalls: new Map([['tc-1', { name: 'mcp_dsh_read_image' }]]),
        advertisedTools: [],
        advertisedToolNames: new Set(),
        knownTools: new Map(),
        health: { beginTurnCalled: 0, beginTurn() { this.beginTurnCalled += 1; } },
        reanswer: { key: 'k1', granted: 0, blocks: [], blocksAreReplay: false, awaiting: false, freshSession: false, rounds: 1 },
    };
    return { conv, prevPrompt };
}

test('buildInlineToolResultPrompt pairs each image directly after its tool_result and bounds oversized companion text', () => {
    const huge = 'L'.repeat(150_000);
    const blocks = buildInlineToolResultPrompt([
        {
            id: 'call-1',
            name: 'read_image',
            isError: false,
            text: '<path>a.png</path>\n[image att-1]',
            images: [{ attachmentId: 'att-1', data: 'AAA', mimeType: 'image/png' }],
        },
        {
            id: 'call-2',
            name: 'pwsh',
            isError: false,
            text: huge,
            images: [],
        },
        {
            id: 'call-3',
            name: 'read_image',
            isError: false,
            text: '<path>b.png</path>\n[image att-2]',
            images: [{ attachmentId: 'att-2', data: 'BBB', mimeType: 'image/jpeg' }],
        },
    ], { suffix: 'tool-delta', hasInlineImages: true });

    const types = blocks.map(b => b.type);
    const imgIndices = types.map((t, i) => (t === 'image' ? i : -1)).filter(i => i >= 0);
    assert.equal(imgIndices.length, 2);
    assert.ok(blocks[imgIndices[0] - 1].text.includes('id="call-1"'));
    assert.equal(blocks[imgIndices[0]].data, 'AAA');
    assert.ok(blocks[imgIndices[1] - 1].text.includes('id="call-3"'));
    assert.equal(blocks[imgIndices[1]].data, 'BBB');
    assert.equal(blocks[imgIndices[1]].mimeType, 'image/jpeg');

    const pwshBlock = blocks.find(b => b.type === 'text' && b.text.includes('id="call-2"'));
    assert.ok(pwshBlock);
    assert.ok(Buffer.byteLength(pwshBlock.text, 'utf8') < 60_000, 'companion text should be bounded within per-tool budget');

    const last = blocks.at(-1);
    assert.equal(last.type, 'text');
    assert.ok(last.text.includes('tool-delta'));
    assert.ok(last.text.includes('Do NOT re-invoke those image tools'));

    const textOnly = buildInlineToolResultPrompt([
        { id: 'call-9', name: 'pwsh', isError: false, text: 'ok', images: [] },
    ], { hasInlineImages: false });
    assert.ok(textOnly.at(-1).text.includes('Continue the task with these tool results.'));
    assert.ok(!textOnly.at(-1).text.includes('Do NOT re-invoke'));
});

test('history inputPrompt and replayPrompt inline non-offloaded tool images and deduplicate against live input', async () => {
    const readImage = async (block) => ({
        data: `img:${block.attachment.attachmentId}`,
        mimeType: 'image/png',
    });
    const toolWithImg = {
        id: 'm-tool-1',
        role: 'tool',
        toolCallId: 'call-img-1',
        content: [
            { type: 'text', text: '<path>shot.png</path>' },
            imageBlock('att-live', false),
            imageBlock('att-offloaded', true),
        ],
    };

    const liveBlocks = await inputPrompt([toolWithImg], readImage);
    const liveImages = liveBlocks.filter(b => b.type === 'image');
    assert.equal(liveImages.length, 1);
    assert.equal(liveImages[0].data, 'img:att-live');

    const historyTool = {
        id: 'm-hist-tool',
        role: 'tool',
        toolCallId: 'call-hist-1',
        content: [
            { type: 'text', text: 'earlier chart' },
            imageBlock('att-hist', false),
            imageBlock('att-live', false),
            imageBlock('att-old-offloaded', true),
        ],
    };
    const replayed = await replayPrompt([historyTool], [toolWithImg], readImage, 100_000);
    const replayedImages = replayed.filter(b => b.type === 'image').map(b => b.data);
    assert.deepEqual(replayedImages, ['img:att-hist', 'img:att-live']);

    const chunked = await replayPromptChunks([historyTool], [toolWithImg], readImage, { singleChunkBudget: 100_000 });
    assert.deepEqual(chunked.finalBlocks.filter(b => b.type === 'image').map(b => b.data), ['img:att-hist', 'img:att-live']);
});

test('deliverResults keeps text-only tool calls on the normal MCP path without cancelling', async () => {
    const { runtime } = createDeliverRuntime();
    const call = { id: 'call-pwsh', name: 'pwsh', result: deferred() };
    const { conv } = makeConv([call]);
    const cancelled = [];
    const prompted = [];
    const proc = {
        cancel: sid => cancelled.push(sid),
        prompt: (sid, blocks) => {
            prompted.push({ sid, blocks });
            return Promise.resolve({ stopReason: 'end_turn' });
        },
    };
    const messages = [
        { id: 'm1', role: 'tool', toolCallId: 'call-pwsh', content: [{ type: 'text', text: 'hello world' }] },
    ];
    const resumed = await runtime.deliverResults(conv, { layout: { geminiDir: '/tmp' } }, messages, proc, [], false);
    assert.equal(resumed, true);
    assert.deepEqual(cancelled, []);
    assert.deepEqual(prompted, []);
    const resolved = await call.result.promise;
    assert.equal(resolved.content[0].text, 'hello world');
});

test('deliverResults cancels parked MCP turn and delivers tool images inline on the same warm session', async () => {
    const { runtime } = createDeliverRuntime();
    const c1 = { id: 'call-img-1', name: 'read_image', result: deferred() };
    const c2 = { id: 'call-pwsh-2', name: 'pwsh', result: deferred() };
    const c3 = { id: 'call-img-3', name: 'read_image', result: deferred() };
    const { conv, prevPrompt } = makeConv([c1, c2, c3]);

    const cancelled = [];
    const prompted = [];
    const proc = {
        cancel: (sid) => {
            cancelled.push(sid);
            // Simulate agy immediately settling the cancelled turn (~4ms in production)
            queueMicrotask(() => prevPrompt.resolve());
        },
        prompt: (sid, blocks) => {
            prompted.push({ sid, blocks });
            return Promise.resolve({ stopReason: 'end_turn' });
        },
    };
    const messages = [
        {
            id: 'm1',
            role: 'tool',
            toolCallId: 'call-img-1',
            content: [{ type: 'text', text: '<path>one.png</path>' }, imageBlock('att-1')],
        },
        {
            id: 'm2',
            role: 'tool',
            toolCallId: 'call-pwsh-2',
            content: [{ type: 'text', text: 'exit 0' }],
        },
        {
            id: 'm3',
            role: 'tool',
            toolCallId: 'call-img-3',
            content: [{ type: 'text', text: '<path>two.png</path>' }, imageBlock('att-2')],
        },
    ];

    const resumed = await runtime.deliverResults(conv, { layout: { geminiDir: '/tmp' } }, messages, proc, [], false);
    assert.equal(resumed, true);
    assert.deepEqual(cancelled, ['acp-warm-1']);
    assert.equal(prompted.length, 1);
    assert.equal(prompted[0].sid, 'acp-warm-1');

    // Every parked MCP bridge promise must be resolved so McpBridge never leaks
    for (const c of [c1, c2, c3]) {
        const res = await c.result.promise;
        assert.equal(res.isError, false);
    }

    const blocks = prompted[0].blocks;
    const images = blocks.filter(b => b.type === 'image');
    assert.deepEqual(images.map(i => i.data), ['b64:att-1', 'b64:att-2']);
    assert.equal(conv.reportedToolCalls.size, 0);
    assert.equal(conv.health.beginTurnCalled, 1);
    assert.equal(conv.reanswer.blocks, blocks);
    assert.equal(conv.reanswer.blocksAreReplay, false);
});

test('deliverResults stays on MCP path when image is offloaded, unreadable, or canReadImages is false', async () => {
    for (const scenario of [
        { name: 'offloaded', canReadImages: true, readImage: async () => ({ data: 'X', mimeType: 'image/png' }), block: imageBlock('att-off', true) },
        { name: 'unreadable', canReadImages: true, readImage: async () => undefined, block: imageBlock('att-miss', false) },
        { name: 'readThrows', canReadImages: true, readImage: async () => { throw new Error('ENOENT'); }, block: imageBlock('att-err', false) },
        { name: 'disabled', canReadImages: false, readImage: async () => ({ data: 'X', mimeType: 'image/png' }), block: imageBlock('att-dis', false) },
    ]) {
        const { runtime } = createDeliverRuntime({ canReadImages: scenario.canReadImages, readImage: scenario.readImage });
        const call = { id: `call-${scenario.name}`, name: 'read_image', result: deferred() };
        const { conv } = makeConv([call]);
        const cancelled = [];
        const proc = {
            cancel: sid => cancelled.push(sid),
            prompt: () => { throw new Error('prompt should not be called'); },
        };
        const messages = [{
            id: 'm1',
            role: 'tool',
            toolCallId: call.id,
            content: [{ type: 'text', text: 'meta' }, scenario.block],
        }];
        const resumed = await runtime.deliverResults(conv, { layout: { geminiDir: '/tmp' } }, messages, proc, [], false);
        assert.equal(resumed, true, scenario.name);
        assert.deepEqual(cancelled, [], scenario.name);
        await call.result.promise;
    }
});

test('deliverResults returns false to trigger session rebuild if cancelled turn times out settling', async () => {
    const { runtime, warnings } = createDeliverRuntime({ graceMs: 5, timeoutMs: 20 });
    const call = { id: 'call-stuck', name: 'read_image', result: deferred() };
    // prevPrompt intentionally never settles
    const { conv } = makeConv([call]);
    const cancelled = [];
    const prompted = [];
    const proc = {
        cancel: sid => cancelled.push(sid),
        prompt: (sid, blocks) => {
            prompted.push({ sid, blocks });
            return Promise.resolve({ stopReason: 'end_turn' });
        },
    };
    const messages = [{
        id: 'm1',
        role: 'tool',
        toolCallId: 'call-stuck',
        content: [{ type: 'text', text: 'stuck' }, imageBlock('att-stuck')],
    }];

    const resumed = await runtime.deliverResults(conv, { layout: { geminiDir: '/tmp' } }, messages, proc, [], false);
    assert.equal(resumed, false);
    assert.deepEqual(cancelled, ['acp-warm-1']);
    assert.deepEqual(prompted, []);
    // Parked MCP call is still released even on timeout
    const resolved = await call.result.promise;
    assert.equal(resolved.isError, false);
    assert.ok(warnings.some(w => w.includes('timed out waiting for cancelled tool turn')));
});

test('deliverResults preserves inline tool images when the prior turn already finished', async () => {
    const { runtime } = createDeliverRuntime();
    const call = { id: 'call-ended', name: 'read_image', result: deferred() };
    const { conv } = makeConv([call], { finished: true, prevAlreadySettled: true });
    const cancelled = [];
    const prompted = [];
    const proc = {
        cancel: sid => cancelled.push(sid),
        prompt: (sid, blocks) => {
            prompted.push({ sid, blocks });
            return Promise.resolve({ stopReason: 'end_turn' });
        },
    };
    const messages = [{
        id: 'm1',
        role: 'tool',
        toolCallId: 'call-ended',
        content: [{ type: 'text', text: '<path>late.png</path>' }, imageBlock('att-late')],
    }];

    const resumed = await runtime.deliverResults(conv, { layout: { geminiDir: '/tmp' } }, messages, proc, [], false);
    assert.equal(resumed, true);
    assert.deepEqual(cancelled, [], 'already-finished turn needs no cancel');
    assert.equal(prompted.length, 1);
    const images = prompted[0].blocks.filter(b => b.type === 'image');
    assert.deepEqual(images.map(i => i.data), ['b64:att-late']);
});
