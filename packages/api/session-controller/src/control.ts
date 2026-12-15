/**
 * Live Session summary projections with reconnect baselines. The stream
 * carries the same keys as Session list summaries; detail keys travel only on
 * the follow streams of clients that opened the Session.
 */

import type { Context } from '@deepseek-ai/cordis'
import { Deque } from '@deepseek-ai/dsh-deque'
import type {
  Session, SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type {
  SessionActiveWork,
  SessionControlBaseline,
  SessionControlFrame,
  SessionProjectionBaseline,
  SessionProjectionUpdate,
  SessionProjectionValues,
} from './types.ts'
import type { SessionActiveWorkTracker } from './active-work.ts'

/** Owns the Host-wide Session control stream. */
export class SessionControlController {
  private readonly streams = new Set<ControlQueue>()
  private summaryKeySource: ReadonlySet<string> | undefined
  private summaryKeySet: ReadonlySet<string> = new Set()

  /**
   * @param ctx - Host context carrying live Agent and projection services.
   * @param excludedKeys - deployment-selected keys that Session summaries omit (`listProjectionExcludeKeys`).
   * @param activeWork - optional tracker publishing per-Session running subagent and background job counts.
   */
  constructor(
    private readonly ctx: Context,
    private readonly excludedKeys: ReadonlySet<string> = new Set(),
    private readonly activeWork?: SessionActiveWorkTracker,
  ) {
    ctx.sessionProjections.onEventChanged((session, changes, seq) => {
      const keys = this.summaryKeys()
      const summary = changes.filter(change => keys.has(change.key))
      if (summary.length === 0) return
      this.broadcast({
        type: 'projection',
        sessionId: session.id,
        seq,
        // Every projection definition validates its value before change
        // publication; a paged unit carries its bounded window, as in every
        // other Client payload.
        changes: summary.map(change => ({ key: change.key, val: ctx.sessionProjections.hintValue(change.key, change.val) })) as SessionProjectionUpdate['changes'],
      })
    }, {
      filter: (_session, key) => this.streams.size > 0 && this.summaryKeys().has(key),
    })
    // A cold Session resumed after a window-first open (for example an older
    // record whose projection checkpoint was lightened) already has durable
    // events but emits no new event at activation; broadcast its summary keys
    // so connected Clients receive modelSelection and metadata without a full
    // on-demand projection read.
    ctx.on('session/created', (session) => {
      if (this.streams.size === 0 || session.seq === 0) return
      const keys = this.summaryKeys() as ReadonlySet<Extract<keyof SessionProjectionMap, string>>
      const snapshot = ctx.sessionProjections.getProjections(session, keys)
      if ('error' in snapshot) return
      const hinted = ctx.sessionProjections.hintValues(snapshot.values) as SessionProjectionValues
      const changes = Object.entries(hinted).map(([key, val]) => ({ key, val })) as SessionProjectionUpdate['changes']
      if (changes.length === 0) return
      this.broadcast({
        type: 'projection',
        sessionId: session.id,
        seq: snapshot.asOfSeq,
        changes,
      })
    })
    if (activeWork !== undefined) {
      const disposeWork = activeWork.onChange((sessionId, work: SessionActiveWork) => {
        this.broadcast({
          type: 'active-work',
          sessionId,
          runningSubagents: work.runningSubagents,
          runningJobs: work.runningJobs,
        })
      })
      ctx.effect(() => disposeWork, 'session-controller.control.active-work')
    }
    ctx.effect(() => () => {
      for (const stream of this.streams) stream.end()
      this.streams.clear()
    }, 'session-controller.control')
  }

  /**
   * Open one generation of Host-wide live control state.
   * @param signal - Remote stream cancellation.
   * @returns one complete baseline followed by live replacement frames.
   */
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    signal.throwIfAborted()
    const queue = new ControlQueue()
    this.streams.add(queue)
    try {
      yield { type: 'baseline', value: this.baseline() }
      yield* queue.iterate(signal)
    } finally {
      this.streams.delete(queue)
      queue.end()
    }
  }

  private baseline(): SessionControlBaseline {
    const sessions = this.ctx.sessions.list()
    const activeWork = this.activeWork?.snapshot()
    return {
      projections: this.projectionBaseline(sessions),
      ...(activeWork !== undefined && Object.keys(activeWork).length > 0 ? { activeWork } : {}),
    }
  }

  private projectionBaseline(
    sessions: readonly Session[],
  ): Readonly<Record<SessionId, SessionProjectionBaseline>> {
    const blocks = Object.create(null) as Record<SessionId, SessionProjectionBaseline>
    const keys = this.summaryKeys() as ReadonlySet<Extract<keyof SessionProjectionMap, string>>
    for (const session of sessions) {
      const snapshot = this.ctx.sessionProjections.getProjections(session, keys)
      // A unit stopped by a failed transition fails the baseline as its own fold did.
      if ('error' in snapshot) throw snapshot.error
      blocks[session.id] = {
        asOfSeq: snapshot.asOfSeq,
        // Every projection definition validates its value before snapshot
        // publication; a bounded unit narrows the pushed baseline the same way
        // its listing and opening values are narrowed.
        values: this.ctx.sessionProjections.hintValues(snapshot.values) as SessionProjectionValues,
      }
    }
    return blocks
  }

  /** Live summary keys minus the deployment exclusions, rebuilt only when the registry's key table changes. */
  private summaryKeys(): ReadonlySet<string> {
    const source = this.ctx.sessionProjections.summaryKeys()
    if (source !== this.summaryKeySource) {
      this.summaryKeySource = source
      const live = this.ctx.sessionProjections.liveKeys()
      this.summaryKeySet = new Set([...source].filter(key => live.has(key) && !this.excludedKeys.has(key)))
    }
    return this.summaryKeySet
  }

  private broadcast(frame: SessionControlFrame): void {
    for (const stream of this.streams) stream.push(frame)
  }
}

class ControlQueue {
  private readonly buffer = new Deque<SessionControlFrame>()
  private wake: (() => void) | undefined
  private done = false

  push(frame: SessionControlFrame): void {
    if (this.done) return
    this.buffer.pushBack(frame)
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  end(): void {
    if (this.done) return
    this.done = true
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  async *iterate(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    const onAbort = (): void => { this.end() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!this.done && !signal.aborted) {
        const frame = this.buffer.popFront()
        if (frame !== undefined) {
          yield frame
          continue
        }
        await new Promise<void>((resolve) => { this.wake = resolve })
      }
      while (this.buffer.size > 0 && !signal.aborted) yield this.buffer.popFront() as SessionControlFrame
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.end()
    }
  }
}
