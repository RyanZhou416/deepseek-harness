/**
 * Host-only Session projection of effective message feedback.
 *
 * The registry folds each committed feedback event once through
 * {@link messageFeedbackProjection}; the owning service only reads the final
 * state, and checks ratable assistant message ids directly against the live
 * Session on `put` so projection checkpoints never retain every assistant
 * message UUID from the session history. This module is intentionally not
 * re-exported from the package root.
 * @module @deepseek-ai/dsh-message-feedback/projection
 */

import { z } from 'zod'
import { FEEDBACK_CATEGORIES } from '@deepseek-ai/dsh-command-feedback'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session/types'
import type { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Item shape produced by the persisted-payload validator; brands are restored at the API boundary. */
export type ProjectedItem = z.infer<typeof itemSchema>

const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const itemSchema = z.object({
  messageId: z.string().min(1),
  rating: z.enum(['positive', 'negative']),
  note: z.string().refine(note => note.trim().length > 0).optional(),
  category: z.enum(FEEDBACK_CATEGORIES).optional(),
  version: z.uuid(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).refine(item => item.updatedAt >= item.createdAt)
const putSchema = z.object({ sessionId: z.string().min(1), item: itemSchema })
const deleteSchema = z.object({ sessionId: z.string().min(1), messageId: z.string().min(1) })

/**
 * Plain-JSON projection state. Feedback items are stored as an ordered array so
 * any message id, including object-prototype names, is ordinary data that
 * survives a JSON round trip.
 */
export interface MessageFeedbackState {
  /** Id of the Session whose feedback this state carries. */
  readonly owner: string
  /** Current feedback items in first-insertion order. */
  readonly items: ProjectedItem[]
}

/**
 * Effective feedback as one Session projection. The registry folds each
 * committed feedback event once; foreign-owner events (an inherited prefix) and
 * all non-feedback events return the exact same state reference.
 */
export const messageFeedbackProjection = {
  key: 'messageFeedback',
  stateVersion: 2,
  stateSchema: z.object({
    owner: z.string().min(1),
    items: z.array(itemSchema),
  }),
  init: (header: SessionHeader, _inheritedEventCount: SessionLogOffset): MessageFeedbackState => ({
    owner: header.id,
    items: [],
  }),
  apply: (state: MessageFeedbackState, event: SessionEvent): MessageFeedbackState => {
    switch (event.type) {
      case 'feedback/message-put': {
        putSchema.parse(event.data)
        if (event.data.sessionId !== state.owner) return state
        const index = state.items.findIndex(entry => entry.messageId === event.data.item.messageId)
        if (index < 0) return { ...state, items: [...state.items, event.data.item] }
        const items = state.items.slice()
        items[index] = event.data.item
        return { ...state, items }
      }
      case 'feedback/message-delete': {
        deleteSchema.parse(event.data)
        if (event.data.sessionId !== state.owner) return state
        const index = state.items.findIndex(entry => entry.messageId === event.data.messageId)
        if (index < 0) return state
        return { ...state, items: state.items.filter((_entry, position) => position !== index) }
      }
      default:
        // Other plugins' events do not change message feedback.
        return state
    }
  },
} satisfies ProjectionDefinition<'messageFeedback', MessageFeedbackState>
