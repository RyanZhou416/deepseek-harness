/** A resume loads only its checkpoint's trailing window when it can, and the complete log otherwise. */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionResumeState } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ProjectionCheckpoint } from '@deepseek-ai/dsh-session-projection'
import { MockAdapter } from './mock-adapter.ts'

type CheckpointSource = Extract<MessageSource, { readonly kind: 'compact-checkpoint' }>

const dirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function mount(root: string, windowResumeMinEvents: number): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [], windowResumeMinEvents })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
  return ctx
}

/** Balanced turns of user messages, compacted twice, so the current surface sits in the last third of the log. */
function storedHistory(id: SessionId, { openLastTurn = false } = {}): readonly SessionEvent[] {
  const session = Session.create(id)
  const turn = (index: number, open = false, header?: 'initial' | 'series'): void => {
    session.append('turn/start', { turn: index })
    if (header !== undefined) session.append('request/header', { reason: header, header: { config: { provider: 'mock', model: 'mock' } } })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `turn ${index}` }], source: { kind: 'user' } }), {
      surfaceOp: 'append',
    })
    // Every step after a compaction admits a fresh runtime-context snapshot, so the newest one is on the surface.
    if (index === 52) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'runtime context' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      }), { surfaceOp: 'append' })
    }
    if (!open) session.append('turn/end', { turn: index, reason: { kind: 'completed' } })
  }
  const compact = (label: string): void => {
    const nodes = session.surface.nodes
    const compactionId = label as CheckpointSource['compactionId']
    const source: CheckpointSource = { kind: 'compact-checkpoint', compactionId }
    session.append('compaction/start', { compactionId, turn: null })
    session.append('compaction/summary', {
      compactionId, summary: [{ type: 'text', text: `summary ${label}` }], shadowedRange: { start: nodes[0]!, end: nodes.at(-2)! },
      shadowedSeqs: nodes.slice(0, -1), shadowedTokenCount: 10, provider: 'mock', model: 'mock',
    })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `summary ${label}` }], source }), {
      surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes.at(-2)! }, sourceEventSeqs: nodes.slice(0, -1),
    })
    session.append('compaction/end', { compactionId, turn: null })
  }
  turn(1, false, 'initial')
  for (let index = 2; index <= 30; index++) turn(index)
  compact('first')
  for (let index = 31; index <= 50; index++) turn(index)
  compact('second')
  turn(51, false, 'series')
  for (let index = 52; index <= 54; index++) turn(index)
  if (openLastTurn) turn(55, true)
  return session.snapshotEvents()
}

interface Stored {
  readonly root: string
  readonly id: SessionId
  readonly resume: SessionResumeState
  readonly rows: ProjectionCheckpoint
  readonly messages: unknown
  readonly events: readonly SessionEvent[]
}

/** Store a history, resume it completely once, and capture the checkpoint a live write would hold. */
async function stored(options: { openLastTurn?: boolean } = {}): Promise<Stored> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-window-resume-'))
  dirs.push(root)
  const id = SessionId('window-resume')
  const ctx = await mount(root, 0)
  const header = ctx.sessions.prepare(id).header
  const handle = await ctx.sessionPersistence.create(header)
  await handle.append(storedHistory(id, options))
  await handle.close()
  const agent = await ctx.agents.resume({ resumeSessionId: id })
  const session = agent.agent.session
  const captured = {
    root,
    id,
    resume: session.resumeState(),
    rows: ctx.sessionProjections.checkpoint(session),
    messages: session.deriveMessages(),
    events: session.snapshotEvents(),
  }
  await agent.dispose()
  await ctx.fiber.dispose()
  contexts.splice(contexts.indexOf(ctx), 1)
  return captured
}

/** A projection cache double serving one captured checkpoint through the real registry. */
function cacheOf(ctx: Context, captured: Stored, overrides: {
  matches?: boolean
  rows?: ProjectionCheckpoint
  hydrateRows?: ProjectionCheckpoint
  resume?: SessionResumeState
} = {}) {
  const rows = overrides.rows ?? captured.rows
  const resume = overrides.resume ?? captured.resume
  const hydratePrepared = vi.fn((session: Session, events: readonly SessionEvent[], baseSeq = SessionLogOffset(0)) =>
    ctx.sessionProjections.hydrate(session, overrides.hydrateRows ?? rows, events, baseSeq))
  const windowResume = vi.fn(() => ({
    resume,
    floor: SessionLogOffset(Math.min(
      Session.resumeWindowFloor(resume), ctx.sessionProjections.restoreFloor(rows) ?? Number.MAX_SAFE_INTEGER,
    )),
    matches: (_header: SessionHeader, _inherited: SessionLogOffset) => overrides.matches ?? true,
  }))
  ctx.provide('sessionProjectionCache', { hydratePrepared, windowResume } as never)
  return { hydratePrepared, windowResume }
}

describe('window resume', () => {
  it('restores from the trailing window, appends after the stored end, and loads earlier events only on demand', async () => {
    const captured = await stored()
    const ctx = await mount(captured.root, 10)
    const cache = cacheOf(ctx, captured)
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    const session = handle.agent.session
    expect(session.complete).toBe(false)
    expect(cache.hydratePrepared.mock.calls[0]?.[2]).toBeGreaterThan(captured.events.length / 2)
    expect(session.deriveMessages()).toEqual(captured.messages)
    const appended = session.append('turn/start', { turn: 55 })
    // The stored log already ends in a resume marker, so this resume appends none.
    expect(appended.seq).toBe(captured.events.length)
    expect(session.snapshotEvents().slice(0, captured.events.length)).toEqual(captured.events)
    expect(session.complete).toBe(true)
    await handle.dispose()
    const reread = await (ctx.sessionPersistence as SessionPersistence).open(captured.id, 'read')
    const events = (await reread.read()).events
    await reread.close()
    expect(events.slice(0, captured.events.length)).toEqual(captured.events)
    expect(events.at(-1)?.type).toBe('turn/start')
    expect(events.map(event => event.seq)).toEqual(events.map((_, index) => index))
  })

  it('closes an interrupted last turn inside the window', async () => {
    const captured = await stored({ openLastTurn: true })
    const ctx = await mount(captured.root, 10)
    cacheOf(ctx, captured)
    // The captured resume already closed the turn; reopen one so this resume must close it again.
    const writer = await (ctx.sessionPersistence as SessionPersistence).open(captured.id, 'write')
    await writer.append([{ type: 'turn/start', seq: SessionSeq(captured.events.length), time: 1, data: { turn: 55 } }])
    await writer.close()
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    expect(handle.agent.session.complete).toBe(false)
    const tail = handle.agent.session.snapshotEvents(SessionLogOffset(captured.events.length))
    expect(tail.map(event => event.type)).toEqual(['turn/start', 'turn/end', 'session/end-seed'])
    await handle.dispose()
  })

  it.each([
    ['a mismatched identity', { matches: false }],
    ['missing unit rows', { rows: {} }],
    ['a resume state naming a missing message projection', { surfaceTypes: ['unknown/projection'] }],
  ] as const)('reads the complete log after %s', async (_, override) => {
    const captured = await stored()
    const ctx = await mount(captured.root, 10)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const resume = 'surfaceTypes' in override
      ? { ...captured.resume, surface: { ...captured.resume.surface, projectionTypes: [...override.surfaceTypes] } }
      : captured.resume
    cacheOf(ctx, captured, {
      ...'matches' in override ? { matches: override.matches } : {}, ...'rows' in override ? { hydrateRows: override.rows } : {}, resume,
    })
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    expect(handle.agent.session.complete).toBe(true)
    expect(handle.agent.session.deriveMessages()).toEqual(captured.messages)
    if ('matches' in override) expect(warn).not.toHaveBeenCalled()
    else expect(warn).toHaveBeenCalledWith(expect.stringContaining('window resume declined'))
    await handle.dispose()
  })

  it.each([
    ['the threshold is 0', 0],
    ['the log is below the threshold', 1_000_000],
  ])('reads the complete log when %s', async (_, minEvents) => {
    const captured = await stored()
    const ctx = await mount(captured.root, minEvents)
    const cache = cacheOf(ctx, captured)
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    expect(handle.agent.session.complete).toBe(true)
    if (minEvents === 0) expect(cache.windowResume).not.toHaveBeenCalled()
    await handle.dispose()
  })

  it('reads the complete log when the window is more than half the log, has no turn start, or the backend declines', async () => {
    const captured = await stored()
    const early = { ...captured.resume, toolSeriesSeq: SessionSeq(1) }
    const late = {
      ...captured.resume, toolSeriesSeq: SessionSeq(captured.resume.throughSeq), surface: { ...captured.resume.surface, nodes: [] },
    }
    for (const resume of [early, late, { ...captured.resume, throughSeq: SessionSeq(captured.events.length + 50) }]) {
      const ctx = await mount(captured.root, 10)
      const rows = Object.fromEntries(Object.entries(captured.rows).map(([key, row]) => [key, { ...row, seq: resume.throughSeq }]))
      cacheOf(ctx, captured, { resume, rows })
      vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
      const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
      expect(handle.agent.session.complete).toBe(true)
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reads the complete log without a projection cache or a window-capable backend', async () => {
    const captured = await stored()
    const ctx = await mount(captured.root, 10)
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    expect(handle.agent.session.complete).toBe(true)
    await handle.dispose()
    const other = await mount(captured.root, 10)
    cacheOf(other, captured)
    Object.defineProperty(other.sessionPersistence, 'openWindow', { value: undefined })
    const fallback = await other.agents.resume({ resumeSessionId: captured.id })
    expect(fallback.agent.session.complete).toBe(true)
    await fallback.dispose()
    const declining = await mount(captured.root, 10)
    cacheOf(declining, captured)
    vi.spyOn(declining.sessionPersistence as SessionPersistence, 'openWindow').mockResolvedValue(undefined)
    const declined = await declining.agents.resume({ resumeSessionId: captured.id })
    expect(declined.agent.session.complete).toBe(true)
    await declined.dispose()
  })

  it('closes a window handle that opens after the resume was cancelled', async () => {
    const captured = await stored()
    const ctx = await mount(captured.root, 10)
    cacheOf(ctx, captured)
    const persistence = ctx.sessionPersistence as SessionPersistence
    const original = persistence.openWindow!.bind(persistence)
    const controller = new AbortController()
    vi.spyOn(persistence, 'openWindow').mockImplementation(async (...args) => {
      const opened = await original(...args)
      controller.abort(new Error('cancelled'))
      return opened
    })
    await expect(ctx.agents.resume({ resumeSessionId: captured.id, signal: controller.signal })).rejects.toThrow('cancelled')
    // The abandoned window handle closes, so its write claim and lease are free again.
    await vi.waitFor(async () => {
      const again = await persistence.open(captured.id, 'write')
      await again.close()
    })
    void brandString
  })
})

describe('window resume validation', () => {
  it('falls back to the complete log when the resume state contradicts the window', async () => {
    const captured = await stored()
    const ctx = await mount(captured.root, 10)
    const nodes = captured.resume.surface.nodes
    const tampered = { ...captured.resume, surface: { ...captured.resume.surface, nodes: nodes.slice(0, -1) } }
    const cache = cacheOf(ctx, captured, { resume: tampered })
    const handle = await ctx.agents.resume({ resumeSessionId: captured.id })
    const session = handle.agent.session
    expect(cache.windowResume).toHaveBeenCalled()
    // The window restore declined, so the complete read produced the same history.
    expect(session.complete).toBe(true)
    expect(session.deriveMessages()).toEqual(captured.messages)
    await handle.dispose()
  })
})
