/** Durable status derivation for one Session-addressed message. */

import type { InboxTarget } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** One durable delivery phase derived from the target Session log. */
export type SessionMessageState =
  | 'queued'
  | 'pending-context'
  | 'claimed'
  | 'model-context'
  | 'processing-tool'
  | 'completed'
  | 'rejected'
  | 'discarded'
  | 'unknown'

/** Current target activity that may delay pending or admitted context. */
export type SessionMessageBlocking = 'none' | 'model' | 'tool' | 'terminal'

/** Durable message phase plus current open-turn tool activity. */
export interface DerivedSessionMessageStatus {
  readonly state: SessionMessageState
  readonly blocking: SessionMessageBlocking
  readonly activeTools: string[]
  readonly turn?: number
  readonly turnEndReason?: string
}

/**
 * Fold one target log to locate a message and any currently unresolved tools.
 * @param events - complete validated target Session log.
 * @param messageId - accepted message identity returned by `session` action `send`.
 * @param targetRunning - whether the target Agent currently reports running.
 * @returns the message phase and current blocking activity.
 */
export function deriveSessionMessageStatus(
  events: readonly SessionEvent[],
  messageId: MessageId,
  targetRunning: boolean,
): DerivedSessionMessageStatus {
  return foldSessionMessageStatus(events, messageId, targetRunning).status
}

/**
 * Derive message status from a trailing log window when that window proves the
 * exact same outcome as folding the full log, or return `undefined` so the
 * caller falls back to a full observation.
 *
 * A complete window (`completeLog === true`) is always exact. A partial tail
 * window is exact iff it observed both the message's origin (`agent/inbox/spliced`
 * insertion or in-turn `user/message` admission) and at least one turn boundary
 * (`turn/start` or `turn/end`) that resets open-turn tool activity.
 * @param events - contiguous trailing Session events in ascending seq order.
 * @param messageId - accepted message identity returned by `session` action `send`.
 * @param targetRunning - whether the target Agent currently reports running.
 * @param completeLog - true when `events` begins at seq 0 with no omitted prefix.
 * @returns exact derived status, or `undefined` when an earlier prefix is needed.
 */
export function deriveSessionMessageStatusFromWindow(
  events: readonly SessionEvent[],
  messageId: MessageId,
  targetRunning: boolean,
  completeLog: boolean,
): DerivedSessionMessageStatus | undefined {
  const folded = foldSessionMessageStatus(events, messageId, targetRunning)
  if (completeLog || (folded.sawMessageOrigin && folded.sawTurnBoundary)) {
    return folded.status
  }
  return undefined
}

function foldSessionMessageStatus(
  events: readonly SessionEvent[],
  messageId: MessageId,
  targetRunning: boolean,
): { readonly status: DerivedSessionMessageStatus; readonly sawMessageOrigin: boolean; readonly sawTurnBoundary: boolean } {
  const inbox: Record<InboxTarget, UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  const activeTools = new Map<string, string>()
  const activePtcTools = new Map<string, string>()
  let currentTurn: number | undefined
  let messageTurn: number | undefined
  let state: SessionMessageState = 'unknown'
  let turnEndReason: string | undefined
  let sawMessageOrigin = false
  let sawTurnBoundary = false

  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        sawTurnBoundary = true
        currentTurn = event.data.turn
        activeTools.clear()
        activePtcTools.clear()
        break
      case 'agent/inbox/spliced': {
        const pending = inbox[event.data.target]
        const removed = pending.slice(event.data.start, event.data.start + (event.data.removedCount ?? 0))
        if (removed.some(message => message.id === messageId)) {
          messageTurn = currentTurn
          state = event.data.outcome === 'canceled' ? 'discarded' : 'claimed'
        }
        pending.splice(
          event.data.start,
          event.data.removedCount ?? 0,
          ...event.data.inserted,
        )
        if (event.data.inserted.some(message => message.id === messageId)) {
          sawMessageOrigin = true
          state = event.data.target === 'next-step' ? 'pending-context' : 'queued'
          turnEndReason = undefined
        }
        break
      }
      case 'user/message':
        if (event.data.id === messageId) {
          if (currentTurn !== undefined) sawMessageOrigin = true
          state = 'model-context'
          messageTurn = currentTurn
        }
        break
      case 'tool/call':
        if (event.data.turn === currentTurn) activeTools.set(event.data.callId, event.data.name)
        break
      case 'tool/result':
        activeTools.delete(event.data.message.source.callId)
        break
      case 'tool/ptc-dispatch-start':
        if (currentTurn !== undefined) activePtcTools.set(event.data.subCallId, event.data.name)
        break
      case 'tool/ptc-dispatch':
        activePtcTools.delete(event.data.subCallId)
        break
      case 'turn/end':
        sawTurnBoundary = true
        if (event.data.turn === messageTurn) {
          if (state === 'claimed') state = 'rejected'
          else if (state === 'model-context') state = 'completed'
          turnEndReason = event.data.reason.kind
        }
        if (event.data.turn === currentTurn) {
          currentTurn = undefined
          activeTools.clear()
          activePtcTools.clear()
        }
        break
      default:
        break
    }
  }

  const activeToolNames = [...activeTools.values(), ...activePtcTools.values()]
  const terminal = activeToolNames.includes('terminal_send')
  const blocking: SessionMessageBlocking = terminal
    ? 'terminal'
    : activeToolNames.length > 0
      ? 'tool'
      : targetRunning
        ? 'model'
        : 'none'
  const resolvedState = state === 'model-context' && activeToolNames.length > 0
    ? 'processing-tool'
    : state
  return {
    status: {
      state: resolvedState,
      blocking,
      activeTools: activeToolNames,
      ...(messageTurn === undefined ? {} : { turn: messageTurn }),
      ...(turnEndReason === undefined ? {} : { turnEndReason }),
    },
    sawMessageOrigin,
    sawTurnBoundary,
  }
}
