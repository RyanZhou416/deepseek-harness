import assert from 'node:assert/strict';
import test from 'node:test';
import { Config } from '../src/config.js';
import { AcpTurn, pumpStep } from '../src/conversation.js';
import { fileUriToLocalPath, isInlineImagePath, MarkdownFileUriNormalizer, normalizeMarkdownFileUris } from '../src/markdown-normalize.js';
import { AntigravityRuntime, filterToolsForEngineMode, NATIVE_OVERLAPPING_DSH_TOOLS } from '../src/runtime.js';
import { mountBridge } from '../src/acp-session.js';
import { deferred } from '../src/util.js';

async function collectStep(turn, host = {}, signal = new AbortController().signal) {
    const chunks = [];
    for await (const chunk of pumpStep(turn, {
        parkSettleMs: 5,
        maxContinuations: 1,
        continuePrompt: async () => ({ stopReason: 'end_turn' }),
        cancel: () => {},
        recordUsage: () => {},
        ...host,
    }, signal)) {
        chunks.push(chunk);
    }
    return chunks;
}

test('markdown-normalize converts file:// links, images, and ref definitions across chunks while leaving code untouched', () => {
    assert.equal(fileUriToLocalPath('file:///D:/repo/a%20b/chart.png'), 'D:/repo/a b/chart.png');
    assert.equal(fileUriToLocalPath('file:///D:/repo/foo.cpp#L10-L25'), 'D:/repo/foo.cpp#L10-L25');
    assert.equal(fileUriToLocalPath('file://D:/repo/two-slash.png'), 'D:/repo/two-slash.png');
    assert.equal(fileUriToLocalPath('file:///D:\\repo\\win\\back.png'), 'D:/repo/win/back.png');
    assert.equal(fileUriToLocalPath('file:///D:/repo/100%_done%20v2.png'), 'D:/repo/100%_done v2.png');
    assert.equal(fileUriToLocalPath('file:///home/user/pic.png'), '/home/user/pic.png');
    assert.equal(fileUriToLocalPath('file://localhost/C:/tmp/a.png'), 'C:/tmp/a.png');
    assert.equal(fileUriToLocalPath('file://filesrv/share/a.png'), '//filesrv/share/a.png');
    assert.equal(fileUriToLocalPath('https://example.com/a.png'), undefined);
    assert.equal(isInlineImagePath('D:/repo/a b/chart.png'), true);
    assert.equal(isInlineImagePath('D:/repo/shot.WEBP'), true);
    assert.equal(isInlineImagePath('D:/repo/icon.svg#L10'), false);
    assert.equal(isInlineImagePath('D:/repo/battle.html'), false);
    assert.equal(isInlineImagePath('D:/repo/.png'), false);

    // Streaming `[label]text` at line start must flush immediately without waiting for newline.
    const streamNorm = new MarkdownFileUriNormalizer();
    assert.equal(streamNorm.push('[分析]这是一段实时流式输出'), '[分析]这是一段实时流式输出');
    assert.equal(streamNorm.flush(), '');

    const input = [
        '查看图片：![设计图](file:///D:/My%20Project/Temp/01_overview.png "总览")',
        '未编码空格路径：![宽图](file:///D:/My Project/Temp/02 chart.png)',
        '以及源码：[CityDetail.cpp](file:///D:/My%20Project/src/CityDetail.cpp#L42-L60)',
        '尖括号形式：[说明](<file:///C:/Users/Test/a b.md#L3>)',
        '',
        '[ref1]: file:///D:/My%20Project/docs/spec.md',
        '',
        '行内代码保留 `![ignore](file:///D:/secret.png)` 和 ``[ignore2](file:///D:/a.ts)``。',
        '',
        '```markdown',
        '![codeblock](file:///D:/inside_fence.png)',
        '[fence-link](file:///D:/inside_fence.ts#L1)',
        '```',
        '',
        '代码块之后恢复：[ok.png](file:///D:/after.png)',
        '- 视图 A：[battle_window_v4_precise.png](file:///D:/My%20Project/Temp/battle_window_v4_precise.png)',
        '- 视图 B：[battle_window_v4_fog.png](<D:/My Project/Temp/battle_window_v4_fog.png>)',
        '- 裸路径图：[bare.webp](D:/My Project/Temp/bare.webp)',
        '- HTML 原型：[battle_window_v4.html](file:///D:/My%20Project/Temp/battle_window_v4.html)',
        '- SVG 源码行号保留链接：[icon.svg](file:///D:/My%20Project/icon.svg#L12-L20)',
        '- 远程图片保持链接：[remote.png](https://example.com/remote.png)',
        '- 已带叹号不重复：![already.png](file:///D:/already.png)',
        '- 嵌套点击图保持结构：[![thumb.png](file:///D:/thumb.png)](file:///D:/full.png)',
        '- 转义括号不提升：\\[escaped.png](file:///D:/escaped.png)',
        '- 带行内代码标签：[`code_label.png`](file:///D:/code_label.png)',
        '[line_start.png](file:///D:/line_start.png)',
        '- POSIX 尖括号图：[unix.png](</tmp/my dir/unix.png>)',
        '- 非图片本地路径保持原样：[notes.md](D:/docs/notes.md)',
        '[unclosed bracket',
        '下一行继续：[recovered1.png](file:///D:/recovered1.png)',
        '[unclosed `tick',
        '',
        '空行后恢复：[recovered2.jpg](file:///D:/recovered2.jpg)',
    ].join('\n');

    const expected = [
        '查看图片：![设计图](<D:/My Project/Temp/01_overview.png> "总览")',
        '未编码空格路径：![宽图](<D:/My Project/Temp/02 chart.png>)',
        '以及源码：[CityDetail.cpp](<D:/My Project/src/CityDetail.cpp#L42-L60>)',
        '尖括号形式：[说明](<C:/Users/Test/a b.md#L3>)',
        '',
        '[ref1]: <D:/My Project/docs/spec.md>',
        '',
        '行内代码保留 `![ignore](file:///D:/secret.png)` 和 ``[ignore2](file:///D:/a.ts)``。',
        '',
        '```markdown',
        '![codeblock](file:///D:/inside_fence.png)',
        '[fence-link](file:///D:/inside_fence.ts#L1)',
        '```',
        '',
        '代码块之后恢复：![ok.png](<D:/after.png>)',
        '- 视图 A：![battle_window_v4_precise.png](<D:/My Project/Temp/battle_window_v4_precise.png>)',
        '- 视图 B：![battle_window_v4_fog.png](<D:/My Project/Temp/battle_window_v4_fog.png>)',
        '- 裸路径图：![bare.webp](<D:/My Project/Temp/bare.webp>)',
        '- HTML 原型：[battle_window_v4.html](<D:/My Project/Temp/battle_window_v4.html>)',
        '- SVG 源码行号保留链接：[icon.svg](<D:/My Project/icon.svg#L12-L20>)',
        '- 远程图片保持链接：[remote.png](https://example.com/remote.png)',
        '- 已带叹号不重复：![already.png](<D:/already.png>)',
        '- 嵌套点击图保持结构：[![thumb.png](<D:/thumb.png>)](<D:/full.png>)',
        '- 转义括号不提升：\\[escaped.png](<D:/escaped.png>)',
        '- 带行内代码标签：![`code_label.png`](<D:/code_label.png>)',
        '![line_start.png](<D:/line_start.png>)',
        '- POSIX 尖括号图：![unix.png](</tmp/my dir/unix.png>)',
        '- 非图片本地路径保持原样：[notes.md](D:/docs/notes.md)',
        '[unclosed bracket',
        '下一行继续：![recovered1.png](<D:/recovered1.png>)',
        '[unclosed `tick',
        '',
        '空行后恢复：![recovered2.jpg](<D:/recovered2.jpg>)',
    ].join('\n');

    assert.equal(normalizeMarkdownFileUris(input), expected);

    // Stress test streaming chunk boundaries (1-char, 3-char, and 7-char chunks)
    for (const step of [1, 3, 7]) {
        const norm = new MarkdownFileUriNormalizer();
        let out = '';
        for (let i = 0; i < input.length; i += step) {
            out += norm.push(input.slice(i, i + step));
        }
        out += norm.flush();
        assert.equal(out, expected, `chunk step=${step} must match one-shot output`);
    }
});

test('pumpStep streams normalized Markdown file:// links and images cleanly', async () => {
    const turn = new AcpTurn('norm01', true);
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '图：![图1](file:' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '///D:/a%20b/1.png) 见 [c.ts](file:///D:/c.ts#L9)' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    const chunks = await collectStep(turn);
    const textBlock = chunks.find(c => c.type === 'block-end' && c.block.type === 'text');
    assert.ok(textBlock);
    assert.equal(textBlock.block.text, '图：![图1](<D:/a b/1.png>) 见 [c.ts](<D:/c.ts#L9>)');
});

test('filterToolsForEngineMode bridges all DSH tools in both native and bridge modes', () => {
    assert.equal(NATIVE_OVERLAPPING_DSH_TOOLS.size, 0);
    const declared = [
        'read', 'write', 'edit', 'bash', 'glob', 'grep', 'working_directory',
        'job_list', 'job_output', 'job_kill',
        'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
        'pwsh', 'apply_patch', 'present',
    ].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }));

    const nativeFiltered = filterToolsForEngineMode(declared, 'native');
    const bridgeFiltered = filterToolsForEngineMode(declared, 'bridge');
    assert.deepEqual(nativeFiltered.map(t => t.name), declared.map(t => t.name));
    assert.deepEqual(bridgeFiltered.map(t => t.name), declared.map(t => t.name));
});

test('Config defaults disable idle killing for main sessions and processes while keeping subagent cleanup', () => {
    const cfg = Config({});
    assert.equal(cfg.idleSessionTtlMs, 0);
    assert.equal(cfg.idleProcessTtlMs, 0);
    assert.equal(cfg.maxLiveSessions, 64);
    assert.equal(cfg.subagentSessionTtlMs, 10_800_000);

    const rt = Object.create(AntigravityRuntime.prototype);
    rt.disposed = false;
    rt.lastLogPruneAt = Date.now();
    rt.retiringTenants = new Map();
    rt.host = { config: cfg, log: { info() {}, warn() {} } };
    rt.pool = { lastUsed: () => 0 };
    let resetCalls = [];
    let stoppedProcs = 0;
    rt.persistConversation = () => {};
    rt.resetSession = async (conv) => { resetCalls.push(conv.key); };
    rt.isIdle = (conv) => conv.turn === undefined && !conv.opening;
    rt.maybePruneAcpLogs = () => {};

    const oldTime = Date.now() - 14_400_000;
    const mainConv = { key: 'main-1', isSubagent: false, accountId: 'default', sessionId: 's-main', turn: undefined, opening: false, lastUsed: oldTime };
    const subConv = { key: 'sub-1', isSubagent: true, accountId: 'default', sessionId: 's-sub', turn: undefined, opening: false, lastUsed: oldTime };
    rt.conversations = new Map([['main-1', mainConv], ['sub-1', subConv]]);
    rt.slots = new Map([['default', {
        layout: { id: 'default' },
        process: { alive: true, stop() { stoppedProcs += 1; } },
        starting: undefined,
        readyAt: oldTime,
        state: 'ready',
    }]]);

    rt.sweep();
    assert.deepEqual(resetCalls, ['sub-1'], 'only idle subagent sessions should be swept by default');
    assert.equal(rt.conversations.has('main-1'), true, 'idle main session must remain alive');
    assert.equal(stoppedProcs, 0, 'idle agy acp process must not be killed by default');
});

test('turn.relaying never silently swallows final answer when model finishes without calling dsh_await_result', async () => {
    const turn = new AcpTurn('relay01', true);
    const call = turn.park('pwsh', { command: 'echo hi' });
    // Step 1 finishes with tool-calls
    const step1 = await collectStep(turn);
    assert.equal(step1.at(-1).reason.kind, 'tool-calls');

    // Simulate 85s relay activating, then model replying directly and ending turn without calling dsh_await_result
    turn.beginRelay(call.id);
    turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking status' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终结论已产出，见 [out.png](file:///D:/out.png)' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    const step2 = await collectStep(turn);
    const textEnd = step2.find(c => c.type === 'block-end' && c.block.type === 'text');
    assert.ok(textEnd, 'buffered final text must be flushed rather than dropped');
    assert.equal(textEnd.block.text, '最终结论已产出，见 ![out.png](<D:/out.png>)');
    assert.equal(step2.at(-1).reason.kind, 'stop');
    assert.equal(turn.relaying, false);
});

test('turn.relaying clears when model parks a new tool call without awaiting the old one', async () => {
    const turn = new AcpTurn('relay02', true);
    const call1 = turn.park('pwsh', { command: 'slow' });
    await collectStep(turn);

    turn.beginRelay(call1.id);
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先检查日志' } });
    const call2 = turn.park('pwsh', { command: 'tail' });
    assert.equal(turn.relaying, false, 'parking a new tool call must unlock relay suppression');
    assert.notEqual(call2.id, call1.id);

    const step2 = await collectStep(turn);
    assert.equal(step2.at(-1).reason.kind, 'tool-calls');
    const textEnd = step2.find(c => c.type === 'block-end' && c.block.type === 'text');
    assert.equal(textEnd?.block.text, '先检查日志');
});

test('empty end_turn on a follow-up step after tool calls raises EMPTY_RESPONSE instead of silent stop', async () => {
    const turn = new AcpTurn('empty02', true);
    turn.park('pwsh', { command: 'echo ok' });
    const step1 = await collectStep(turn);
    assert.equal(step1.at(-1).reason.kind, 'tool-calls');
    assert.equal(turn.produced, true);

    // Step 2: upstream ends turn with zero text and zero tool calls
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });
    await assert.rejects(
        () => collectStep(turn),
        (err) => err?.code === 'EMPTY_RESPONSE',
        'follow-up step with zero visible output must trigger EMPTY_RESPONSE retry rather than silent stop',
    );
});

test('whitespace-only end_turn (e.g. lone newline after reasoning) raises EMPTY_RESPONSE without opening a text block', async () => {
    const turn = new AcpTurn('ws01', true);
    turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning next tool call...' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   \t\n' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    const emitted = [];
    await assert.rejects(async () => {
        for await (const chunk of pumpStep(turn, {
            parkSettleMs: 5,
            maxContinuations: 1,
            continuePrompt: async () => ({ stopReason: 'end_turn' }),
            cancel: () => {},
            recordUsage: () => {},
        }, new AbortController().signal)) {
            emitted.push(chunk);
        }
    }, (err) => err?.code === 'EMPTY_RESPONSE');

    assert.equal(emitted.some(c => c.type === 'block-start' && c.blockType === 'text'), false, 'must not open a text block for whitespace-only output');
    assert.equal(turn.produced, false);
});

test('whitespace-only end_turn recovers via in-place warm continuation when model resumes with tool call or text', async () => {
    const turn = new AcpTurn('ws02', true);
    turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Need to inspect remaining modules.' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    let continuations = 0;
    const chunks = await collectStep(turn, {
        continueAfterEmptyEndTurn: async () => {
            continuations++;
            turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Executing planned tool now.' } });
            turn.park('read', { file_path: 'SimCore/docs/plan.md' });
            return { stopReason: 'end_turn' };
        },
    });

    assert.equal(continuations, 1);
    assert.equal(turn.emptyContinuations, 1);
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
    assert.equal(chunks.some(c => c.type === 'block-start' && c.blockType === 'text'), false, 'discarded leading newline must not leak into output');
    const toolCall = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(toolCall?.block.name, 'read');
});

test('whitespace-only end_turn escalates to EMPTY_RESPONSE after exhausting in-place continuation cap', async () => {
    const turn = new AcpTurn('ws03', true);
    turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    let continuations = 0;
    await assert.rejects(
        () => collectStep(turn, {
            continueAfterEmptyEndTurn: async () => {
                continuations++;
                turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' \n' } });
                return { stopReason: 'end_turn' };
            },
        }),
        (err) => err?.code === 'EMPTY_RESPONSE',
    );
    assert.equal(continuations, 1);
    assert.equal(turn.emptyContinuations, 1);
});

test('leading whitespace followed by real text is preserved verbatim', async () => {
    const turn = new AcpTurn('ws04', true);
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } });
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '真实回复正文' } });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    const chunks = await collectStep(turn);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    const textEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'text');
    assert.equal(textEnd?.block.text, '\n真实回复正文');
});

test('deliverResults detects disconnected MCP waiter and falls back to inline prompt delivery after settling prior turn', async () => {
    const rt = Object.create(AntigravityRuntime.prototype);
    rt.host = {
        config: { inlineImageCancelGraceMs: 5, inlineImageCancelTimeoutMs: 500 },
        canReadImages: () => false,
        log: { info() {}, warn() {} },
    };
    rt.engineMode = () => 'native';
    rt.usedTurnTags = new Set();
    rt.pinUsageCursors = () => {};

    const startedPrompts = [];
    rt.startPrompt = (conv, _proc, blocks) => { startedPrompts.push({ turn: conv.turn, blocks }); };

    let cancelledSessions = 0;
    const prevPrompt = deferred();
    const proc = {
        cancel: () => {
            cancelledSessions += 1;
            setTimeout(() => prevPrompt.resolve(undefined), 5);
        },
    };

    const turn = new AcpTurn('disc01', true);
    const call = turn.park('pwsh', { command: 'long' });
    // Simulate MCP client closing HTTP SSE before result arrived (not relayed)
    call.activeWaiters = 0;
    call.relayed = false;
    call.aborted = true;
    turn.pendingCalls.set(call.id, call);
    turn.events.shift();

    const conv = {
        key: 'main-disc',
        sessionId: 'acp-disc-1',
        engineMode: 'native',
        turn,
        promptGen: 1,
        promptSettled: prevPrompt.promise,
        cancellingTurn: false,
        reportedToolCalls: new Map(),
        advertisedTools: [],
        advertisedToolNames: new Set(),
        knownTools: new Map(),
        health: { beginTurn() {} },
        reanswer: { blocks: [], blocksAreReplay: false },
    };

    const resumed = await rt.deliverResults(
        conv,
        { layout: { geminiDir: '/tmp/no-db' } },
        [{ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'build succeeded' }] }],
        proc,
        [],
        false,
    );

    assert.equal(resumed, true);
    assert.equal(cancelledSessions, 1);
    assert.equal(conv.cancellingTurn, false);
    assert.equal(startedPrompts.length, 1);
    assert.match(startedPrompts[0].blocks[0].text, /build succeeded/);
});

test('mountBridge ignores stray session/update chunks while cancellingTurn is active', () => {
    const turn = new AcpTurn('cancel01', true);
    const conv = {
        purpose: 'main',
        engineMode: 'native',
        sessionCwd: '/tmp',
        advertisedTools: [],
        reportedToolCalls: new Map(),
        cancellingTurn: true,
        turn,
    };
    const { listener } = mountBridge(conv, {
        bridgeUrl: 'http://127.0.0.1:1',
        engineMode: 'native',
        promptCloak: false,
        system: '',
        toolContracts: '',
        registerTenant: () => {},
        observeConfigOptions: () => {},
        permission: () => ({ outcome: 'cancelled' }),
        warn: () => {},
    });

    listener.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale tail' } });
    assert.equal(turn.events.peek(), undefined, 'stale updates during cancellation must be dropped');

    conv.cancellingTurn = false;
    listener.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh text' } });
    assert.deepEqual(turn.events.peek(), { kind: 'text', text: 'fresh text' });
});

test('deliverResults detects ended turn even when prior text chunks sit ahead of done in turn.events', async () => {
    const rt = Object.create(AntigravityRuntime.prototype);
    rt.host = {
        config: { inlineImageCancelGraceMs: 5, inlineImageCancelTimeoutMs: 500 },
        canReadImages: () => false,
        log: { info() {}, warn() {} },
    };
    rt.engineMode = () => 'native';
    rt.usedTurnTags = new Set();
    rt.pinUsageCursors = () => {};

    const startedPrompts = [];
    rt.startPrompt = (conv, _proc, blocks) => { startedPrompts.push({ turn: conv.turn, blocks }); };

    let cancelCalls = 0;
    const proc = { cancel: () => { cancelCalls += 1; } };

    const turn = new AcpTurn('ended01', true);
    const call = turn.park('pwsh', { command: 'long' });
    turn.pendingCalls.set(call.id, call);
    turn.events.shift();

    // Simulate prior prompt ending after emitting a text chunk ahead of `done`
    turn.events.push({ kind: 'text', text: 'stale reply before tool finished' });
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });
    turn.promptDone = true;

    assert.equal(rt.isTurnLive(turn), false, 'turn with promptDone=true must not be treated as live');

    const conv = {
        key: 'main-ended',
        sessionId: 'acp-ended-1',
        engineMode: 'native',
        turn,
        promptGen: 1,
        promptSettled: Promise.resolve(),
        cancellingTurn: false,
        reportedToolCalls: new Map(),
        advertisedTools: [],
        advertisedToolNames: new Set(),
        knownTools: new Map(),
        health: { beginTurn() {} },
        reanswer: { blocks: [], blocksAreReplay: false },
    };

    const resumed = await rt.deliverResults(
        conv,
        { layout: { geminiDir: '/tmp/no-db' } },
        [{ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'final tool output' }] }],
        proc,
        [],
        false,
    );

    assert.equal(resumed, true);
    assert.equal(cancelCalls, 0, 'already-settled prompt needs no redundant cancel');
    assert.equal(startedPrompts.length, 1, 'tool result must be delivered in a fresh inline prompt turn');
    assert.match(startedPrompts[0].blocks[0].text, /final tool output/);
});

test('recoverNoticeHold preserves chronological order behind relaySuppressedText when done arrives', async () => {
    const turn = new AcpTurn('order01', true);
    const call = turn.park('pwsh', { command: 'slow' });
    await collectStep(turn);

    turn.beginRelay(call.id);
    turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段正文。' } });
    // Hold a prefix that looks like the start of a notice (`Warning:`)
    turn.noticeHold = '第二段尾句。';
    turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

    const chunks = await collectStep(turn);
    const textEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'text');
    assert.equal(textEnd?.block.text, '第一段正文。第二段尾句。');
});

test('onSessionDisposed closes idle session worker immediately and defers active turns without stopping the ACP front', async () => {
    const rt = Object.create(AntigravityRuntime.prototype);
    rt.disposed = false;
    rt.pool = { touch() {} };
    const persisted = [];
    const resetCalls = [];
    let frontStopped = 0;
    rt.persistConversation = (conv) => { persisted.push(conv.key); };
    rt.resetSession = async (conv, keepPersisted) => { resetCalls.push({ key: conv.key, keepPersisted }); };
    rt.isIdle = (conv) => conv.turn === undefined && !conv.opening;

    const idleConv = { key: 'main:sess-1', dshSessionId: 'sess-1', purpose: 'main', turn: undefined, opening: false, disposeAfterStep: false };
    const busyConv = { key: 'main:sess-2', dshSessionId: 'sess-2', purpose: 'main', turn: {}, opening: false, disposeAfterStep: false };
    const otherConv = { key: 'main:sess-3', dshSessionId: 'sess-3', purpose: 'main', turn: undefined, opening: false, disposeAfterStep: false };
    rt.conversations = new Map([
        [idleConv.key, idleConv],
        [busyConv.key, busyConv],
        [otherConv.key, otherConv],
    ]);
    rt.slots = new Map([['default', { process: { stop() { frontStopped += 1; } } }]]);

    await rt.onSessionDisposed('sess-1');
    assert.deepEqual(persisted, ['main:sess-1']);
    assert.deepEqual(resetCalls, [{ key: 'main:sess-1', keepPersisted: true }]);
    assert.equal(rt.conversations.has('main:sess-1'), false);
    assert.equal(rt.conversations.has('main:sess-3'), true, 'unrelated sessions must stay alive');
    assert.equal(frontStopped, 0, 'ACP front process must stay alive with DSH Host');

    await rt.onSessionDisposed('sess-2');
    assert.equal(busyConv.disposeAfterStep, true, 'active turn must not be interrupted mid-flight');
    assert.equal(rt.conversations.has('main:sess-2'), true);

    busyConv.turn = undefined;
    await rt.afterStep(busyConv);
    assert.equal(rt.conversations.has('main:sess-2'), false, 'deferred session must close cleanly after step finishes');
    assert.deepEqual(resetCalls.at(-1), { key: 'main:sess-2', keepPersisted: true });
});
