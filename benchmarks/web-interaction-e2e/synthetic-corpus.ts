/** Deterministic, zero-network synthetic multi-session corpus for full-surface Web E2E benchmarks. */
import { cp, mkdir, readdir } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm/assistant-stream'
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-subagent'

/** Primary heavy session with multi-turn prose, code, tools, usage, and child subagents. */
export const LARGE_SESSION_ID = brandString<SessionId>('e2e-large-session')
/** Peer session used for real SPA sidebar session switching. */
export const PEER_SESSION_ID = brandString<SessionId>('e2e-peer-session')
/** Supported workload profiles (`fast` targets <=20s CI/local loop; `heavy` stresses dense multi-hundred-turn corpora). */
export type CorpusProfile = 'fast' | 'heavy'

/** Workload dimensions for one synthetic corpus profile. */
export interface CorpusScale {
  readonly profile: CorpusProfile
  readonly largeTurns: number
  readonly subagents: number
  readonly extraPeers: number
  readonly nestedSubagents: number
}

/** Resolve scale constants for the chosen profile. */
export function corpusScaleFor(profile: CorpusProfile): CorpusScale {
  if (profile === 'heavy') {
    return { profile: 'heavy', largeTurns: 200, subagents: 24, extraPeers: 20, nestedSubagents: 2 }
  }
  return { profile: 'fast', largeTurns: 64, subagents: 10, extraPeers: 7, nestedSubagents: 0 }
}

/** Default fast-profile turn count in the primary heavy session. */
export const LARGE_SESSION_TURNS = 64
/** Default fast-profile child subagent count attached to the primary heavy session. */
export const SUBAGENT_COUNT = 10
/** Default fast-profile extra sidebar sessions for overflow and Context Insights. */
export const EXTRA_PEER_SESSIONS = 7
/** Marker emitted in the first chunk of the offline replay stream. */
export const STREAM_START_MARKER = 'E2E_STREAM_START'
/** Marker emitted in the final chunk of the offline replay stream. */
export const STREAM_DONE_MARKER = 'E2E_STREAM_DONE'
/** Marker emitted in the first chunk of the stop-cancellation replay stream. */
export const CANCEL_START_MARKER = 'E2E_CANCEL_START'
/** Marker emitted in the final chunk of the stop-cancellation replay stream (must never appear after Stop). */
export const CANCEL_DONE_MARKER = 'E2E_CANCEL_DONE'

/** Seeded session catalog returned to the E2E runner. */
export interface SeededCorpus {
  readonly profile: CorpusProfile
  readonly largeTurns: number
  readonly largeSessionId: SessionId
  readonly largeSessionTitle: string
  readonly peerSessionId: SessionId
  readonly peerSessionTitle: string
  readonly subagentIds: readonly SessionId[]
  readonly totalSessions: number
}

/**
 * Build a deterministic paced offline replay reply used to verify live streaming, concurrent typing, or Stop cancellation.
 * @param deltaCount - Number of text deltas emitted during the simulated reply.
 * @param markers - Optional start/done marker overrides for multi-turn replay sequences.
 * @returns Stream chunks accepted by `launchWebScaffold({ replayOverride })`.
 */
export function buildOfflineReplayReply(
  deltaCount = 24,
  markers: { readonly start: string; readonly done: string } = { start: STREAM_START_MARKER, done: STREAM_DONE_MARKER },
): StreamChunk[] {
  const deltas = Array.from({ length: deltaCount }, (_, idx) => {
    if (idx === 0) return `${markers.start} `
    if (idx === deltaCount - 1) return ` ${markers.done}`
    return `streaming-token-${idx} `
  })
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...deltas.map(text => ({ type: 'text-delta' as const, index: 0, text })),
    { type: 'block-end', index: 0, block: { type: 'text', text: deltas.join('') } },
    { type: 'usage', usage: { inputTokens: 2_400, outputTokens: 260, cacheReadTokens: 1_800 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const TOOL_SPECS = [
  { name: 'read', args: (t: number) => JSON.stringify({ path: `src/module-${t % 8}.ts`, offset: 1, limit: 80 }), out: (t: number) => `// src/module-${t % 8}.ts\nexport const turn = ${t}\n` + 'const line = "ok"\n'.repeat(24) },
  { name: 'grep', args: (t: number) => JSON.stringify({ pattern: `symbol_${t % 5}`, path: 'src' }), out: (t: number) => `src/module-${t % 8}.ts:12: export function symbol_${t % 5}() {}\n`.repeat(8) },
  { name: 'edit', args: (t: number) => JSON.stringify({ path: `src/module-${t % 8}.ts`, old_string: `v${t - 1}`, new_string: `v${t}` }), out: () => 'Applied 1 edit cleanly.\n' },
  { name: 'bash', args: (t: number) => JSON.stringify({ command: `pnpm test --filter mod-${t % 4}` }), out: (t: number) => `PASS mod-${t % 4} (${12 + (t % 9)} tests) in 140ms\n` },
  { name: 'write', args: (t: number) => JSON.stringify({ path: `docs/note-${t % 3}.md`, content: `# Note ${t}\n\nSummary for turn ${t}.\n` }), out: () => 'Wrote 48 bytes.\n' },
] as const

interface SubagentCatalogSeed {
  readonly id: SessionId
  readonly createdAt: number
  readonly label: string
  readonly name: string
}

async function buildTurnEvents(
  ctx: Context,
  id: SessionId,
  title: string,
  turns: number,
  baseTime: number,
  withTools: boolean,
  catalogChildren: readonly SubagentCatalogSeed[] = [],
): Promise<SessionEvent[]> {
  const session = await createUnpublishedSession(ctx, { id })
  let clock = baseTime
  for (let turn = 1; turn <= turns; turn++) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('system/message', {
        turn,
        step: 1,
        message: createSystemMessage('You are an offline E2E benchmark assistant.'),
      }, { surfaceOp: 'append' })
      session.append('request/context', {
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        contextWindow: 128_000,
      })
    }
      const user = session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `Turn ${turn}: 检查增量渲染与交互响应 (${title}). ` + 'Verify state invariants. '.repeat(4) }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      if (turn === 1) {
        session.append('session/title', { title, messageSeqs: [user.seq], source: { kind: 'fallback' } })
      }
      const toolSpec = withTools && turn % 2 === 0 ? TOOL_SPECS[turn % TOOL_SPECS.length] : undefined
      const callId = brandString<ToolCallId>(`${id}-call-${turn}`)
      const args = toolSpec?.args(turn) ?? ''
      const code = turn % 8 === 0
        ? `\n\n\`\`\`ts\nexport function metric${turn}(x: number): number {\n  return x * ${turn}\n}\n\`\`\``
        : ''
      const table = turn === turns
        ? '\n\n| Metric | Value | Status |\n| --- | ---: | --- |\n| Feedback | 24ms | ok |\n| Ready | 110ms | ok |\n'
        : ''
      const reasoning = `Inspecting turn ${turn} state and checking latency budget.`
      const text = `Completed turn ${turn} for ${title}. Verified layout stability and data projection.${code}${table}`
      const stream = new AssistantStreamAccumulator()
      const push = (chunk: StreamChunk): void => { stream.push({ time: clock++, chunk }) }
      push({ type: 'block-start', index: 0, blockType: 'reasoning' })
      push({ type: 'reasoning-delta', index: 0, text: reasoning })
      push({ type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } })
      push({ type: 'block-start', index: 1, blockType: 'text' })
      push({ type: 'text-delta', index: 1, text })
      push({ type: 'block-end', index: 1, block: { type: 'text', text } })
      if (toolSpec !== undefined) {
        push({ type: 'block-start', index: 2, blockType: 'tool-call' })
        push({ type: 'tool-call-delta', index: 2, id: callId, name: toolSpec.name, argumentsDelta: args })
        push({ type: 'block-end', index: 2, block: { type: 'tool-call', id: callId, name: toolSpec.name, arguments: args } })
      }
      const inputTokens = 6_000 + turn * 450
      const cacheReadTokens = Math.round(inputTokens * 0.82)
      const outputTokens = 320 + (turn % 7) * 40
      push({ type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens } })
      push({ type: 'finish', reason: { kind: toolSpec !== undefined ? 'tool-calls' : 'stop' } })
      session.append('assistant/message', {
        turn,
        step: 1,
        stream: [...stream.snapshot()],
        message: createAssistantMessage({
          source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          content: [
            { type: 'reasoning', text: reasoning },
            { type: 'text', text },
            ...toolSpec !== undefined ? [{ type: 'tool-call' as const, id: callId, name: toolSpec.name, arguments: args }] : [],
          ],
        }),
        usage: { inputTokens, outputTokens, cacheReadTokens },
      }, { surfaceOp: 'append' })
      if (toolSpec !== undefined) {
        const call = session.append('tool/call', { turn, step: 1, callId, name: toolSpec.name, arguments: args })
        session.append('tool/result', {
          turn,
          step: 1,
          message: createToolResultMessage({
            callId,
            isError: false,
            content: [{ type: 'text', text: toolSpec.out(turn) }],
          }),
        }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
      }
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    clock += 5_000
  }
  for (const child of catalogChildren) {
    session.append('subagent/catalog', {
      version: 3,
      childId: child.id,
      childCreatedAt: child.createdAt,
      mode: 'continuable',
      label: child.label,
      name: child.name,
    })
  }
  return session.snapshotEvents().map((event, index) => ({
    ...event,
    time: baseTime + index * 120,
  }))
}

async function persistSession(
  seeder: Context,
  header: SessionHeader,
  events: readonly SessionEvent[],
  appendBatch = 48,
): Promise<void> {
  const handle = await seeder.sessionPersistence.create(header)
  for (let i = 0; i < events.length; i += appendBatch) {
    await handle.append(events.slice(i, i + appendBatch))
  }
  await handle.close()
}

/**
 * Seed a complete synthetic multi-session + subagent corpus inside an ephemeral persistence root.
 * Never reads or mutates any user session directory.
 * @param persistenceRoot - Ephemeral `mkdtemp` persistence root owned by the test scaffold.
 * @param workspaceCwd - Ephemeral workspace path owned by the test scaffold.
 * @param profile - Workload scale (`fast` for <=20s gate, `heavy` for dense stress profiling).
 * @returns Metadata identifying the seeded sessions for interactive verification.
 */
export async function seedSyntheticInteractionCorpus(
  persistenceRoot: string,
  workspaceCwd: string,
  profile: CorpusProfile = 'fast',
): Promise<SeededCorpus> {
  const scale = corpusScaleFor(profile)
  const now = Date.now()
  const largeTitle = 'E2E_LARGE_INTERACTIVE_SESSION'
  const peerTitle = 'E2E_PEER_SWITCH_SESSION'
  const largeCreatedAt = now - 600_000
  const peerCreatedAt = now - 300_000

  const seeder = new Context()
  await seeder.plugin(MemorySessionDataService)
  await seeder.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  try {
    const subagentSeeds: SubagentCatalogSeed[] = Array.from({ length: scale.subagents }, (_, idx) => {
      const i = idx + 1
      return {
        id: brandString<SessionId>(`e2e-subagent-${i}`),
        createdAt: largeCreatedAt + i * 20_000,
        label: `E2E_SUBAGENT_${i}`,
        name: `worker-${i}`,
      }
    })
    const nestedSeeds: SubagentCatalogSeed[] = Array.from({ length: scale.nestedSubagents }, (_, idx) => {
      const i = idx + 1
      return {
        id: brandString<SessionId>(`e2e-subagent-nested-${i}`),
        createdAt: largeCreatedAt + (scale.subagents + i) * 20_000,
        label: `E2E_NESTED_SUBAGENT_${i}`,
        name: `nested-${i}`,
      }
    })

    const [largeEvents, peerEvents] = await Promise.all([
      buildTurnEvents(seeder, LARGE_SESSION_ID, largeTitle, scale.largeTurns, largeCreatedAt, true, subagentSeeds),
      buildTurnEvents(seeder, PEER_SESSION_ID, peerTitle, 6, peerCreatedAt, true),
    ])

    await Promise.all([
      persistSession(seeder, {
        version: SESSION_FORMAT_VERSION,
        id: LARGE_SESSION_ID,
        createdAt: largeCreatedAt,
        isSeeded: false,
        cwd: workspaceCwd,
        delegationDepth: 0,
      }, largeEvents, 36),
      persistSession(seeder, {
        version: SESSION_FORMAT_VERSION,
        id: PEER_SESSION_ID,
        createdAt: peerCreatedAt,
        isSeeded: false,
        cwd: workspaceCwd,
        delegationDepth: 0,
      }, peerEvents, 48),
      ...subagentSeeds.map(async (sub, idx) => {
        const children = idx === 0 ? nestedSeeds : []
        const events = await buildTurnEvents(seeder, sub.id, sub.label, 2, sub.createdAt, true, children)
        await persistSession(seeder, {
          version: SESSION_FORMAT_VERSION,
          id: sub.id,
          createdAt: sub.createdAt,
          isSeeded: false,
          cwd: workspaceCwd,
          parentSession: LARGE_SESSION_ID,
          origin: 'subagent',
          delegationDepth: 1,
        }, events, 48)
      }),
      ...nestedSeeds.map(async (nested) => {
        const events = await buildTurnEvents(seeder, nested.id, nested.label, 2, nested.createdAt, true)
        await persistSession(seeder, {
          version: SESSION_FORMAT_VERSION,
          id: nested.id,
          createdAt: nested.createdAt,
          isSeeded: false,
          cwd: workspaceCwd,
          parentSession: subagentSeeds[0]!.id,
          origin: 'subagent',
          delegationDepth: 2,
        }, events, 48)
      }),
      ...Array.from({ length: scale.extraPeers }, async (_, idx) => {
        const i = idx + 1
        const extraId = brandString<SessionId>(`e2e-extra-session-${i}`)
        const createdAt = now - (i + 3) * 120_000
        const events = await buildTurnEvents(seeder, extraId, `E2E_SIDEBAR_ITEM_${i}`, 2, createdAt, false)
        await persistSession(seeder, {
          version: SESSION_FORMAT_VERSION,
          id: extraId,
          createdAt,
          isSeeded: false,
          cwd: workspaceCwd,
          delegationDepth: 0,
        }, events, 48)
      }),
    ])

    return {
      profile: scale.profile,
      largeTurns: scale.largeTurns,
      largeSessionId: LARGE_SESSION_ID,
      largeSessionTitle: largeTitle,
      peerSessionId: PEER_SESSION_ID,
      peerSessionTitle: peerTitle,
      subagentIds: subagentSeeds.map(s => s.id),
      totalSessions: 2 + scale.subagents + scale.nestedSubagents + scale.extraPeers,
    }
  } finally {
    await seeder.fiber.dispose()
  }
}

/**
 * Clone an external read-only session directory into an isolated temp persistence root so live user
 * data is never modified when running ad-hoc corpus profiling.
 * @param sourceSessionsDir - Source directory (read-only; never written to).
 * @param targetPersistenceRoot - Fresh ephemeral persistence directory.
 * @returns Number of top-level entries copied.
 */
export async function cloneReadOnlyCorpus(
  sourceSessionsDir: string,
  targetPersistenceRoot: string,
): Promise<number> {
  await mkdir(targetPersistenceRoot, { recursive: true })
  const entries = await readdir(sourceSessionsDir)
  await cp(sourceSessionsDir, targetPersistenceRoot, { recursive: true, force: true })
  return entries.length
}
