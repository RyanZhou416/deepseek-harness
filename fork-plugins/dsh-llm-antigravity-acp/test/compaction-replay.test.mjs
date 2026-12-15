import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { accountEnv, DEFAULT_AUTO_COMPACT_OVERRIDE } from '../src/accounts.js'
import { historyPrefixIntact, messagePrefixKey, mountBridge } from '../src/acp-session.js'
import {
  CHUNKED_REPLAY_CHUNK_BYTES,
  isCompactionCheckpoint,
  LOCKED_REPLAY_BUDGET_BYTES,
  replayPrompt,
  replayPromptChunks,
} from '../src/history.js'
import { DEFAULT_SEEDED_CONTEXT_WINDOW, prepareHome } from '../src/preflight.js'
import { LOCKED_CONTEXT_WINDOW } from '../src/preflight.js'
import { AntigravityRuntime, mapError, summarizeStepBatchUsage } from '../src/runtime.js'
import { JsonRpcRemoteError } from '../src/jsonrpc.js'
import { digest } from '../src/util.js'

const noImage = async () => undefined

function userMsg(id, text, source) {
  return { id, role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) }
}

function assistantMsg(id, text) {
  return { id, role: 'assistant', content: [{ type: 'text', text }] }
}

function toolMsg(id, toolCallId, text) {
  return { id, role: 'tool', toolCallId, content: [{ type: 'text', text }] }
}

test('preflight seeds 512K contextWindow and preserves explicit custom settings', () => {
  assert.equal(DEFAULT_SEEDED_CONTEXT_WINDOW, '512K')
  assert.equal(LOCKED_CONTEXT_WINDOW, 512_000)
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-preflight-'))
  try {
    const isolatedHome = join(root, 'isolated')
    const userHome = join(root, 'user')
    const cliDir = join(isolatedHome, 'agy')
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(userHome, { recursive: true })
    const settingsPath = join(cliDir, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ model: 'Gemini 4 Hydrogen (High)' }), 'utf8')

    prepareHome(isolatedHome, userHome, 'native')
    const seeded = JSON.parse(readFileSync(settingsPath, 'utf8'))
    assert.equal(seeded.contextWindow, '512K')
    const defaultCliSettings = JSON.parse(readFileSync(join(isolatedHome, 'antigravity-cli', 'settings.json'), 'utf8'))
    assert.equal(defaultCliSettings.contextWindow, '512K')

    writeFileSync(settingsPath, JSON.stringify({ contextWindow: '256K', model: 'Gemini 4 Hydrogen (High)' }), 'utf8')
    prepareHome(isolatedHome, userHome, 'native')
    const custom = JSON.parse(readFileSync(settingsPath, 'utf8'))
    assert.equal(custom.contextWindow, '256K')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('accountEnv injects AGY_CLI_AUTO_COMPACT_OVERRIDE=500K by default and respects user overrides', () => {
  assert.equal(DEFAULT_AUTO_COMPACT_OVERRIDE, '500K')
  const defaultEnv = accountEnv({ id: 'default', homeDir: '/tmp/h', env: {}, system: true }, 'linux')
  assert.equal(defaultEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE, '500K')

  const customEnv = accountEnv(
    { id: 'custom', homeDir: '/tmp/h', env: { agy_cli_auto_compact_override: '450K' }, system: true },
    'linux',
  )
  assert.equal(customEnv.agy_cli_auto_compact_override, '450K')
  assert.equal(customEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE, undefined)
})

test('historyPrefixIntact tolerates in-place compaction/prune tool result replacements and legacy seq ids', () => {
  const system = 'system-prompt'
  const beforePrune = [
    userMsg('seq-1', 'inspect file'),
    assistantMsg('seq-2', 'running tool'),
    toolMsg('seq-3', 'call_abc', 'A'.repeat(20_000)),
    assistantMsg('seq-4', 'done'),
  ]
  const conv = {
    systemHash: digest(system),
    knownIds: beforePrune.map(messagePrefixKey),
  }
  assert.equal(conv.knownIds[2], 'tool:call_abc')

  // Simulate compaction-tool-result-pruner replacing seq-3 with seq-99 while keeping toolCallId
  const afterPrune = [
    beforePrune[0],
    beforePrune[1],
    toolMsg('seq-99', 'call_abc', '[pruned tool output]'),
    beforePrune[3],
    userMsg('seq-100', 'next question'),
  ]
  assert.equal(historyPrefixIntact(conv, system, afterPrune), true)

  // Simulate real compaction rewrite replacing the whole prefix with a checkpoint
  const afterCompaction = [
    userMsg('seq-101', '<compacted-summary>summary</compacted-summary>', { kind: 'compact-checkpoint' }),
    userMsg('seq-102', 'next question'),
  ]
  assert.equal(historyPrefixIntact(conv, system, afterCompaction), false)

  // Backwards compatibility with legacy persisted knownIds that used raw seq ids
  const legacyConv = { systemHash: digest(system), knownIds: beforePrune.map(m => m.id) }
  assert.equal(historyPrefixIntact(legacyConv, system, [...beforePrune, userMsg('seq-5', 'hi')]), true)
})

test('mountBridge ignores nominal ACP usage_update.size so 512K subscription ceiling is not overridden', () => {
  const observed = []
  const conv = {
    advertisedTools: [],
    purpose: 'main',
    reportedToolCalls: new Map(),
    configOptions: [],
    turn: undefined,
    sessionCwd: '/tmp',
  }
  const mount = mountBridge(conv, {
    bridgeUrl: 'http://127.0.0.1:1234',
    engineMode: 'native',
    promptCloak: false,
    system: 'sys',
    toolContracts: '',
    registerTenant: () => {},
    observeConfigOptions: () => {},
    observeContextWindow: size => observed.push(size),
    permission: () => ({ outcome: 'cancelled' }),
    warn: () => {},
  })
  mount.listener.onUpdate({ sessionUpdate: 'usage_update', used: 12000, size: 1_048_576 })
  assert.deepEqual(observed, [])
})

test('replayPrompt pins compact-checkpoint and condenses old tool outputs before evicting prose', async () => {
  const checkpoint = userMsg(
    'cp-1',
    '<compacted-summary>\nIMPORTANT_GOAL: migrate engine to 1M context\n</compacted-summary>',
    { kind: 'compact-checkpoint' },
  )
  assert.equal(isCompactionCheckpoint(checkpoint), true)

  const history = [
    checkpoint,
    userMsg('u-1', 'FIRST_USER_TURN_MUST_SURVIVE'),
    assistantMsg('a-1', 'FIRST_ASSISTANT_TURN_MUST_SURVIVE'),
    toolMsg('t-1', 'c-1', 'HUGE_OLD_TOOL_PAYLOAD_'.repeat(3000)),
    toolMsg('t-2', 'c-2', 'ANOTHER_HUGE_TOOL_OUTPUT_'.repeat(3000)),
    userMsg('u-2', 'RECENT_USER_TURN'),
    assistantMsg('a-2', 'RECENT_ASSISTANT_TURN'),
  ]
  const blocks = await replayPrompt(history, [userMsg('u-3', 'final question')], noImage, 16_000, false)
  const fullText = blocks.map(b => b.text ?? '').join('\n')

  assert.match(fullText, /IMPORTANT_GOAL: migrate engine to 1M context/)
  assert.match(fullText, /FIRST_USER_TURN_MUST_SURVIVE/)
  assert.match(fullText, /FIRST_ASSISTANT_TURN_MUST_SURVIVE/)
  assert.match(fullText, /RECENT_USER_TURN/)
  assert.match(fullText, /RECENT_ASSISTANT_TURN/)
  assert.ok(Buffer.byteLength(fullText, 'utf8') <= 16_500)
})

test('replayPromptChunks keeps small histories single-turn and chunks >160KB histories safely without loss', async () => {
  const smallHistory = [userMsg('u-1', 'hello'), assistantMsg('a-1', 'world')]
  const smallPlan = await replayPromptChunks(smallHistory, [userMsg('u-2', 'next')], noImage, {
    singleChunkBudget: LOCKED_REPLAY_BUDGET_BYTES,
    chunkBytes: CHUNKED_REPLAY_CHUNK_BYTES,
    maxChunks: 8,
    maxTotalBytes: 900_000,
  })
  assert.equal(smallPlan.preludes.length, 0)
  assert.ok(smallPlan.finalBlocks.length >= 2)

  // Build a ~380 KB prose history (e.g. compaction summarization request) that exceeds 160 KB single prompt limit
  const checkpoint = userMsg(
    'cp-1',
    `<compacted-summary>ANCHOR_CHECKPOINT_MARKER ${'P'.repeat(20_000)}</compacted-summary>`,
    { kind: 'compact-checkpoint' },
  )
  const largeHistory = [checkpoint]
  for (let i = 0; i < 18; i++) {
    largeHistory.push(userMsg(`u-${i}`, `TURN_${i}_MARKER ` + `prose-line-${i} `.repeat(1200)))
  }
  const chunked = await replayPromptChunks(
    largeHistory,
    [userMsg('u-last', 'Summarize the entire conversation into <compacted-summary>')],
    noImage,
    {
      singleChunkBudget: LOCKED_REPLAY_BUDGET_BYTES,
      chunkBytes: CHUNKED_REPLAY_CHUNK_BYTES,
      maxChunks: 8,
      maxTotalBytes: 900_000,
    },
  )
  assert.ok(chunked.preludes.length >= 2, `expected >= 2 preludes, got ${chunked.preludes.length}`)
  for (const prelude of chunked.preludes) {
    const bytes = prelude.reduce((sum, b) => sum + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
    assert.ok(bytes <= LOCKED_REPLAY_BUDGET_BYTES, `prelude chunk exceeded single-prompt ceiling: ${bytes}`)
  }
  const finalBytes = chunked.finalBlocks.reduce((sum, b) => sum + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
  assert.ok(finalBytes <= LOCKED_REPLAY_BUDGET_BYTES, `final chunk exceeded single-prompt ceiling: ${finalBytes}`)

  const combined = [...chunked.preludes.flat(), ...chunked.finalBlocks].map(b => b.text ?? '').join('\n')
  assert.match(combined, /ANCHOR_CHECKPOINT_MARKER/)
  assert.match(combined, /TURN_0_MARKER/)
  assert.match(combined, /TURN_17_MARKER/)
})

test('replayPromptChunks splits a single oversized (>140KB) segment across chunks within ceiling', async () => {
  const hugeLine = `${'X'.repeat(1000)}\n`
  const hugeMsg = userMsg('u-huge', `START_HUGE\n${hugeLine.repeat(220)}END_HUGE`)
  const chunked = await replayPromptChunks([hugeMsg], [userMsg('u-2', 'summarize')], noImage, {
    singleChunkBudget: LOCKED_REPLAY_BUDGET_BYTES,
    chunkBytes: CHUNKED_REPLAY_CHUNK_BYTES,
    maxChunks: 8,
    maxTotalBytes: 900_000,
  })
  assert.ok(chunked.preludes.length >= 1)
  for (const prelude of chunked.preludes) {
    const bytes = prelude.reduce((sum, b) => sum + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
    assert.ok(bytes <= LOCKED_REPLAY_BUDGET_BYTES, `oversized prelude chunk exceeded limit: ${bytes}`)
  }
  const finalBytes = chunked.finalBlocks.reduce((sum, b) => sum + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
  assert.ok(finalBytes <= LOCKED_REPLAY_BUDGET_BYTES, `oversized final chunk exceeded limit: ${finalBytes}`)
  const combined = [...chunked.preludes.flat(), ...chunked.finalBlocks].map(b => b.text ?? '').join('')
  assert.match(combined, /START_HUGE/)
  assert.match(combined, /END_HUGE/)
})

test('feedReplayPreludes runs preludes sequentially, blocks permissions during prelude, and unmodified binary stays at 512K', async () => {
  const sent = []
  const warnings = []
  const fakeRuntime = Object.create(AntigravityRuntime.prototype)
  fakeRuntime.host = {
    config: { contextWindow: 0 },
    log: { info: () => {}, warn: msg => warnings.push(msg) },
  }
  fakeRuntime.slots = new Map([
    ['default', { preflight: { unlock: { status: 'locked' } } }],
  ])
  fakeRuntime.catalog = { maxTokensFor: () => undefined }
  fakeRuntime.primaryPreflight = () => ({ unlock: { status: 'locked' } })
  fakeRuntime.configuredContextWindow = () => 0

  assert.equal(fakeRuntime.contextWindow(), 512_000)
  assert.equal(fakeRuntime.baseContextWindow('gemini-4-hydrogen'), 512_000)

  const conv = {
    key: 'test-conv',
    sessionId: 'sess-1',
    opening: false,
    replayingPrelude: false,
    turn: undefined,
    promptGen: 0,
    promptSettled: Promise.resolve(),
    dirty: false,
  }
  const proc = {
    prompt: async (sessionId, blocks) => {
      assert.equal(conv.opening, true)
      assert.equal(conv.replayingPrelude, true)
      const perm = fakeRuntime.answerPermission(conv, {
        sessionId,
        toolCall: { title: 'run_command' },
        options: [{ optionId: 'deny-1', kind: 'reject_once' }],
      })
      assert.deepEqual(perm, { outcome: 'selected', optionId: 'deny-1' })
      sent.push({ sessionId, text: blocks[0].text })
      return { stopReason: 'end_turn' }
    },
    cancel: async () => {},
  }

  await fakeRuntime.feedReplayPreludes(
    conv,
    proc,
    [[{ type: 'text', text: 'part-1' }], [{ type: 'text', text: 'part-2' }]],
    undefined,
  )
  assert.equal(conv.opening, false)
  assert.equal(conv.replayingPrelude, false)
  assert.deepEqual(sent, [
    { sessionId: 'sess-1', text: 'part-1' },
    { sessionId: 'sess-1', text: 'part-2' },
  ])
  assert.equal(warnings.length, 2)
})

test('mapError does not misclassify Go context timeouts/cancellations or generic context mentions as CONTEXT_WINDOW_EXCEEDED', () => {
  assert.equal(mapError(new Error('Post "https://example": context deadline exceeded')).code, 'TIMEOUT')
  assert.equal(mapError(new JsonRpcRemoteError('session/prompt', { code: -32000, message: 'rpc error: code = DeadlineExceeded desc = context deadline exceeded' })).code, 'TIMEOUT')
  assert.equal(mapError(new Error('rpc error: code = Canceled desc = context canceled')).code, 'TRANSPORT')
  assert.equal(mapError(new Error('request cancelled by peer')).code, 'TRANSPORT')
  assert.equal(mapError(new JsonRpcRemoteError('session/prompt', { code: -32000, message: 'invalid execution context id' })).code, 'SERVER')

  // Real context overflow messages still map to CONTEXT_WINDOW_EXCEEDED.
  assert.equal(mapError(new Error('HTTP 400: input exceeds the model context window limit')).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(mapError(new Error('prompt is too long: 520000 tokens > 512000 maximum')).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(mapError(new Error('The input token count (550000) exceeds the maximum number of tokens allowed (512000)')).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(mapError(new Error('context_length_exceeded')).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(mapError(new Error('HTTP 400: request too large for model context')).code, 'CONTEXT_WINDOW_EXCEEDED')
})

test('summarizeStepBatchUsage uses only the surviving final generation when a batch contains discarded retries', () => {
  const abortedRetry = {
    idx: 71,
    inputTokens: 3_548,
    outputTokens: 262_144,
    cachedReadTokens: 368_290,
    cachedWriteTokens: 0,
    thoughtTokens: 292,
    streamSeconds: 862.285,
  }
  const finalSuccess = {
    idx: 72,
    inputTokens: 345_956,
    outputTokens: 5_412,
    cachedReadTokens: 25_788,
    cachedWriteTokens: 0,
    thoughtTokens: 102,
    streamSeconds: 0.159,
  }
  const multi = summarizeStepBatchUsage({
    calls: 2,
    steps: [abortedRetry, finalSuccess],
    usage: {
      inputTokens: abortedRetry.inputTokens + finalSuccess.inputTokens,
      outputTokens: abortedRetry.outputTokens + finalSuccess.outputTokens,
      cachedReadTokens: abortedRetry.cachedReadTokens + finalSuccess.cachedReadTokens,
      cachedWriteTokens: 0,
      thoughtTokens: abortedRetry.thoughtTokens + finalSuccess.thoughtTokens,
      totalTokens: 1_011_138,
    },
  })
  assert.deepEqual(multi, {
    calls: 1,
    decodeMs: 159,
    usage: {
      inputTokens: 345_956,
      outputTokens: 5_412,
      cachedReadTokens: 25_788,
      cachedWriteTokens: 0,
      thoughtTokens: 102,
      totalTokens: 377_156,
    },
  })

  const single = summarizeStepBatchUsage({
    calls: 1,
    steps: [finalSuccess],
    usage: {
      inputTokens: finalSuccess.inputTokens,
      outputTokens: finalSuccess.outputTokens,
      cachedReadTokens: finalSuccess.cachedReadTokens,
      cachedWriteTokens: 0,
      thoughtTokens: finalSuccess.thoughtTokens,
      totalTokens: 377_156,
    },
  })
  assert.equal(single.calls, 1)
  assert.equal(single.decodeMs, 159)
  assert.equal(single.usage.totalTokens, 377_156)
})
