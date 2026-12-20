import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobHandle, JobOutcome, JobView } from '@deepseek-ai/dsh-jobs'
import * as ToolJobs from '../src/index.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    'warn-task': 'warn-task'
  }
}

interface Harness {
  ctx: Context
  ownerId: SessionId
  status: 'idle' | 'running'
  followups: UserMessage[]
  injections: UserMessage[]
  unregisterAgent: () => Promise<void>
  startJob: (label?: string) => {
    id: JobView['id']
    append: (text: string) => void
    progress: (line: string) => void
    settle: (outcome: JobOutcome) => void
  }
}

async function setup(config: ToolJobs.Config = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs, config)
  const ownerId = SessionId('long-running-owner')
  const session = await createUnpublishedSession(ctx, { id: ownerId })
  const followups: UserMessage[] = []
  const injections: UserMessage[] = []
  let status: 'idle' | 'running' = 'idle'
  const fakeAgent = {
    id: ownerId,
    ctx,
    session,
    get status() { return status },
    followup(message: UserMessage) { followups.push(message) },
    inject(message: UserMessage) { injections.push(message) },
  } as unknown as Agent
  const unregister = await ctx.agents.register(fakeAgent)
  return {
    ctx,
    ownerId,
    get status() { return status },
    set status(next: 'idle' | 'running') { status = next },
    followups,
    injections,
    unregisterAgent: async () => { await unregister() },
    startJob(label = 'Get-ChildItem -Recurse') {
      let resolveDone!: (outcome: JobOutcome) => void
      const done = new Promise<JobOutcome>((resolve) => { resolveDone = resolve })
      let handle!: JobHandle
      const id = ctx.jobs.start({
        kind: 'warn-task',
        label,
        owner: ownerId,
        run: (h) => {
          handle = h
          return { done, cancel: () => { resolveDone({ status: 'killed', detail: 'killed' }) } }
        },
      })
      return {
        id,
        append: (text: string) => { handle.append(text, { channel: 'stdout' }) },
        progress: (line: string) => { handle.updateProgress(line) },
        settle: (outcome: JobOutcome) => { resolveDone(outcome) },
      }
    },
  }
}

function messageText(msg: UserMessage): string {
  return msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
}

describe('tool-jobs long-running warnings', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults to 30-minute initial and repeat intervals and validates bounds', async () => {
    expect(ToolJobs.DEFAULT_LONG_RUNNING_WARN_AFTER_MS).toBe(1_800_000)
    expect(ToolJobs.DEFAULT_LONG_RUNNING_WARN_REPEAT_MS).toBe(1_800_000)
    const invalidConfigs: ToolJobs.Config[] = [
      { longRunningWarnAfterMs: -1 },
      { longRunningWarnAfterMs: 1.5 },
      { longRunningWarnRepeatMs: -5 },
      { longRunningWarnRepeatMs: 2_147_483_648 },
    ]
    for (const bad of invalidConfigs) {
      const ctx = new Context()
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(LocalJobRegistry)
      await expect(ctx.plugin(ToolJobs, bad)).rejects.toThrow()
      await ctx.fiber.dispose()
    }
  })

  it('wakes an idle owner after 30 minutes with silence diagnosis, repeats every 30 minutes with output delta, and stops on settle', async () => {
    vi.useFakeTimers()
    const h = await setup()
    try {
      const job = h.startJob('SimCore build\nsecond line')
      vi.advanceTimersByTime(1_799_999)
      expect(h.followups).toHaveLength(0)

      // First warning at 30m: no new output for 30m.
      vi.advanceTimersByTime(1)
      expect(h.followups).toHaveLength(1)
      const first = messageText(h.followups[0]!)
      expect(first).toContain(job.id)
      expect(first).toContain('has been running for 30m')
      expect(first).toContain('warning #1')
      expect(first).toContain('no new output for 30m')
      expect(first).toContain(`job_kill(job_id: "${job.id}")`)

      // Emit output + progress, switch agent to running, advance another 30m (1h total).
      job.append('compiling step 42\n')
      job.progress('42/100')
      job.append('compiling step 43\n')
      h.status = 'running'
      vi.advanceTimersByTime(1_800_000)
      expect(h.injections).toHaveLength(1)
      const second = messageText(h.injections[0]!)
      expect(second).toContain('has been running for 1h')
      expect(second).toContain('warning #2')
      expect(second).toContain('bytes since last check')

      // Advance 30m more (1h 30m total) to cover hours+minutes formatting.
      vi.advanceTimersByTime(1_800_000)
      expect(h.injections).toHaveLength(2)
      expect(messageText(h.injections[1]!)).toContain('has been running for 1h 30m')

      // Settling clears the repeat timer so no further warnings fire.
      job.settle({ status: 'completed', detail: 'exit code: 0' })
      await vi.advanceTimersByTimeAsync(3_600_000)
      const warnings = h.injections.filter(msg => messageText(msg).includes('warning #'))
      expect(warnings).toHaveLength(2)
      expect(h.injections.some(msg => messageText(msg).includes('finished [status: completed'))).toBe(true)
    } finally {
      await h.ctx.fiber.dispose()
    }
  })

  it('supports one-shot warnings (repeat=0), disabled warnings (after=0), and cleans up when owner disappears or job finishes', async () => {
    vi.useFakeTimers()
    // Disabled when after=0.
    const disabled = await setup({ longRunningWarnAfterMs: 0 })
    try {
      const job = disabled.startJob('disabled-test')
      vi.advanceTimersByTime(3_600_000)
      expect(disabled.followups).toHaveLength(0)
      job.settle({ status: 'completed' })
    } finally {
      await disabled.ctx.fiber.dispose()
    }

    // One-shot when repeat=0 and seconds formatting for short thresholds.
    const oneShot = await setup({ longRunningWarnAfterMs: 10_000, longRunningWarnRepeatMs: 0 })
    try {
      const job = oneShot.startJob('one-shot-job')
      vi.advanceTimersByTime(10_000)
      expect(oneShot.followups).toHaveLength(1)
      expect(messageText(oneShot.followups[0]!)).toContain('has been running for 10s')
      vi.advanceTimersByTime(60_000)
      expect(oneShot.followups).toHaveLength(1)
      job.settle({ status: 'completed' })
    } finally {
      await oneShot.ctx.fiber.dispose()
    }

    // Unregistered owner cleans up silently when timer fires.
    const vanished = await setup({ longRunningWarnAfterMs: 5_000, longRunningWarnRepeatMs: 5_000 })
    try {
      const job = vanished.startJob('vanished-owner-job')
      await vanished.unregisterAgent()
      vi.advanceTimersByTime(10_000)
      expect(vanished.followups).toHaveLength(0)
      expect(vanished.injections).toHaveLength(0)
      job.settle({ status: 'completed' })
    } finally {
      await vanished.ctx.fiber.dispose()
    }

    // Disposing the plugin clears active monitors, and a missing job in list() cleans up silently.
    const disposed = await setup({ longRunningWarnAfterMs: 5_000, longRunningWarnRepeatMs: 5_000 })
    const live = disposed.startJob('disposed-before-warn')
    const listSpy = vi.spyOn(disposed.ctx.jobs, 'list').mockReturnValueOnce([])
    vi.advanceTimersByTime(5_000)
    expect(listSpy).toHaveBeenCalled()
    expect(disposed.followups).toHaveLength(0)
    const live2 = disposed.startJob('still-active-at-dispose')
    await disposed.ctx.fiber.dispose()
    vi.advanceTimersByTime(10_000)
    expect(disposed.followups).toHaveLength(0)
    live.settle({ status: 'completed' })
    live2.settle({ status: 'completed' })
  })
})
