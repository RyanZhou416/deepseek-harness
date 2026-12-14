/**
 * Durable admission state for the dynamic runtime-context snapshot.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { isReplacementSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function isOwned(message: UserMessage): boolean {
  return message.source.kind === SOURCE
}

/** Older runtime-context messages may omit the structured snapshot contributions. */
function sectionsOf(message: UserMessage): readonly ContextSnapshotSection[] | undefined {
  return message.source.kind === SOURCE && message.source.form === 'snapshot' ? message.source.sections : undefined
}

/**
 * Host-only checkpointed projection recording whether a Session has ever committed
 * a `runtime-context` snapshot. Window-resumed and trimmed Sessions read this
 * boolean instead of scanning historical events below `firstResidentSeq`.
 */
export const runtimeContextProjectionDefinition = {
  key: 'runtimeContext',
  init: () => false,
  apply: (seen, event) => seen || (event.type === 'user/message' && isOwned(event.data)),
  stateVersion: 1,
  stateSchema: z.boolean(),
} satisfies ProjectionDefinition<'runtimeContext', boolean>

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  private retained: { seq: SessionSeq; sections: readonly ContextSnapshotSection[] | undefined } | null | undefined

  /**
   * Restore projection state once, then follow authoritative session events.
   * @param ctx - agent-scoped event context.
   * @param session - session receiving projected messages.
   * @param hadSnapshot - optional pre-folded boolean from {@link runtimeContextProjectionDefinition}
   *   indicating whether any `runtime-context` message ever existed in the log; when supplied,
   *   restoration inspects only visible surface nodes and never triggers prefix materialization.
   */
  constructor(ctx: Context, session: Session, hadSnapshot?: boolean) {
    const nodes = session.surface.nodes
    // Walk only visible surface nodes newest-first: every node on the surface
    // is resident or pinned, so this never materializes a trimmed log prefix.
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const seq = nodes[index] as SessionSeq
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
        break
      }
    }
    if (this.retained === undefined) {
      if (hadSnapshot !== undefined) {
        this.retained = hadSnapshot ? null : undefined
      } else {
        // Standalone callers without the registered projection scan history
        // only to learn whether an earlier compacted snapshot existed.
        for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          const event = session.eventAt(SessionSeq(seq))
          if (event?.type === 'user/message' && isOwned(event.data)) {
            this.retained = null
            break
          }
        }
      }
    }

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
      } else if (this.retained
        && isReplacementSurfaceEvent(event)
        && event.sourceEventSeqs?.includes(this.retained.seq) === true) {
        this.retained = null
      }
    })
  }

  /**
   * Create an uncommitted reminder only when the retained value differs.
   * The first snapshot omits supersession; later snapshots also override facts
   * retained in compaction summaries. Proposals do not advance committed state.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const previous = this.retained?.sections
    if (this.retained === undefined && sections.length === 0) return
    if (previous !== undefined && deepEqualJson(previous, sections)) return
    const intro = this.retained === undefined
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    const snapshot = sections.length === 0
      ? CLEARED
      : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}
