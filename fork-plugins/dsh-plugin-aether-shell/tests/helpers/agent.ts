/**
 * A complete structural Agent over a real Session, the Agent's own scope fiber,
 * and unsupported model and Inbox faces.
 *
 * Every suite here drives plugin behavior keyed on the exact live Agent object,
 * its Session header, and its committed directory; none runs a model step or an
 * Inbox claim, so those faces reject instead of pretending to work. The Session
 * is an independent in-memory log: it publishes no `session/*` event and enters
 * no Store, which keeps the stub out of the persistence lifecycle under test.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, unsupportedInbox, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** A live-looking Agent plus the disposer of the scope fiber that owns it. */
export interface AgentStub {
  /** The exact object the live-agent registry is keyed on. */
  agent: Agent
  /** Dispose the Agent's scope fiber, which is its teardown. */
  dispose(): Promise<void>
}

/**
 * Build one structural Agent over a fresh Session and its own scope context.
 *
 * The calling Context must have `sessionData` mounted; `createUnpublishedSession`
 * reads that provider and each call returns an independent log.
 * @param ctx - the mounted context that owns every registration.
 * @param id - Session and Agent identity.
 * @param cwd - absolute Session working directory.
 * @returns the Agent and its scope disposer.
 */
export async function createAgentStub(ctx: Context, id: SessionId, cwd: string): Promise<AgentStub> {
  const scopeFiber = ctx.plugin(() => {})
  const session = await createUnpublishedSession(ctx, { id, meta: { createdAt: 0, cwd } })
  const agent = {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle' as const,
    ctx: scopeFiber.ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  } satisfies Agent
  return { agent, dispose: async () => { await scopeFiber.dispose() } }
}
