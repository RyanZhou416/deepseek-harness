import { Activity, useEffect, useState } from 'react'
import type { ConversationSessionSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { resolveActiveView } from '../view-selection.ts'
import { restoredViewRequest } from '../stores.ts'
import css from './ConversationRoot.module.css'

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft persisted while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function DefaultConversationViews({
  sessionId, view, useSession, useConversation, useConversationViews, inputActions, useStore, actions,
  renderSlot, bindDraftPersistence, openView, useInspectCall, useInspectRequest,
}: ConversationSessionSlotProps) {
  const tabs = useConversationViews(value => value)
  const inspectCall = useInspectCall(value => value)
  const inspectRequest = useInspectRequest(value => value)
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const viewRequest = useStore(s => restoredViewRequest(s.viewRequest))
  const isBlank = session.blank && conversationPhase(session, conversation) === 'blank'
  const viewId = isBlank ? undefined : (view ?? active?.id)
  const [visitedState, setVisitedState] = useState<{ sessionId: typeof sessionId; ids: readonly string[] }>(() => ({
    sessionId,
    ids: viewId === undefined ? [] : [viewId],
  }))
  const currentVisited = visitedState.sessionId === sessionId ? visitedState.ids : []
  const registeredIds = new Set(tabs.map(tab => tab.id))
  const retainedIds = currentVisited.filter(id => id === viewId || registeredIds.has(id))
  const mountedIds = viewId !== undefined && !retainedIds.includes(viewId)
    ? [...retainedIds, viewId]
    : retainedIds
  if (visitedState.sessionId !== sessionId
    || visitedState.ids.length !== mountedIds.length
    || visitedState.ids.some((id, index) => id !== mountedIds[index])) {
    setVisitedState({ sessionId, ids: mountedIds })
  }

  useEffect(() => {
    const unbindDraftPersistence = bindDraftPersistence(actions.setDraft)
    inputActions.persistDraft()
    return () => { unbindDraftPersistence() }
    // The Session input owns content before this persistence writer is attached.
  }, [inputActions])

  if (isBlank) return null
  return (
    <div className={css.viewArea}>
      {mountedIds.map((id) => {
        const isActive = id === viewId
        return (
          <div
            key={id}
            className={css.viewPane}
            data-conversation-view-active={isActive ? '' : undefined}
            data-conversation-view-hidden={isActive ? undefined : ''}
            hidden={!isActive}
          >
            <Activity mode={isActive ? 'visible' : 'hidden'}>
              {renderSlot('conversation.view', {
                inspectCall,
                inspectRequest,
                viewRequest: isActive ? viewRequest : null,
                openView,
                completeViewRequest: actions.completeViewRequest,
              }, { only: id })}
            </Activity>
          </div>
        )
      })}
    </div>
  )
}
