import { memo, useCallback, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConversationContentProps, ConversationViewsProps, InputZone } from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import css from './ConversationRoot.module.css'

/** Subscribes to per-keystroke input state in isolation so typing never re-renders the transcript body. */
const ConversationInputDock = memo(function ConversationInputDock({
  session, useInput, renderSlot,
}: Pick<ConversationContentProps, 'useInput' | 'renderSlot'> & {
  readonly session: InputZone['session'] | undefined
}) {
  const input = useInput(s => s)
  if (session === undefined || input === undefined) return null
  return renderSlot('conversation.input.dock', { session, input })
})

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', {})
}

function NoConversationWidthControls() {
  return null
}

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId, phase, hero, useSession, useSessions, useSessionStatus,
    useWorkspaces, useInput, useComposerBlock, renderSlot, renderSlotChain,
    moveDraft, t, useFactorySlot,
  } = props
  const session = useSession(snapshot => snapshot)
  const Views = useFactorySlot('views', ConversationSessionView)
  const WidthControls = useFactorySlot('widthControls', NoConversationWidthControls)
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const pendingInteraction = useSessionStatus(snapshot =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction)
  const cwd = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.cwd)
  const workspaces = useWorkspaces(s => s)
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock(block => block)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const pickerAnchor = useRef<HTMLButtonElement>(null)

  // Publishes the two live measurements floating View chrome reads off the
  // scroll body: the seat's height as --dsh-composer-height, so controls clear
  // the composer as it grows, and the scrollport's own height as
  // --dsh-conversation-viewport-height, so a control can sit in the band the
  // seat leaves visible. Both are registered inheriting properties
  // (ConversationRoot.module.css) written as computed pixels; readers keep
  // their 100dvh/152px fallbacks. The transcript and the composer seat reset
  // them, so only the floating chrome is restyled. The scrollport's width goes
  // on the body as --dsh-conversation-viewport-width, where the end reserve's
  // lengths derive from it for the scrollport and the width handles alike; the
  // width counts the scrollport's padding, so the inset it sizes does not
  // change it. Callback ref, not an effect; stable identity prevents observer
  // churn while the first blank session fills the resident body outlet.
  const seatObserver = useRef<ResizeObserver | null>(null)
  const viewFlagsObserver = useRef<MutationObserver | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect()
    seatObserver.current = null
    viewFlagsObserver.current?.disconnect()
    viewFlagsObserver.current = null
    const scroller = seat?.parentElement ?? null
    if (seat === null || scroller === null) return
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    /* v8 ignore next -- the scroll body renders only inside the Conversation body. */
    if (content === null) return
    // Mirror active View scrollport markers onto `.scrollBody` and `.body` as direct attributes
    // so CSS rules never use ancestor `:has(...)` selectors that invalidate the entire transcript
    // on every composer keystroke or menu DOM insertion.
    const setFlag = (el: HTMLElement, name: string, active: boolean): void => {
      if (el.hasAttribute(name) !== active) el.toggleAttribute(name, active)
    }
    const syncViewFlags = (): void => {
      const overlay = scroller.querySelector('[data-conversation-view-active] [data-conversation-composer-overlay]') !== null
      const overscrollNone = scroller.querySelector("[data-conversation-view-active] [data-conversation-overscroll='none']") !== null
      const scrollAnchorNone = scroller.querySelector("[data-conversation-view-active] [data-conversation-scroll-anchor='none']") !== null
      const panelMoving = scroller.querySelector('[data-session-panel-moving]') !== null
      setFlag(scroller, 'data-composer-overlay', overlay)
      setFlag(content, 'data-composer-overlay', overlay)
      setFlag(scroller, 'data-overscroll-none', overscrollNone)
      setFlag(scroller, 'data-scroll-anchor-none', scrollAnchorNone)
      setFlag(scroller, 'data-session-panel-moving', panelMoving)
    }
    syncViewFlags()
    const flagObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (seat.contains(record.target)) continue
        if (record.target === scroller && record.type === 'attributes') continue
        if (record.type === 'attributes') {
          syncViewFlags()
          return
        }
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            syncViewFlags()
            return
          }
        }
        for (const node of record.removedNodes) {
          if (node.nodeType === 1) {
            syncViewFlags()
            return
          }
        }
      }
    })
    flagObserver.observe(scroller, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        'data-conversation-view-active',
        'data-conversation-composer-overlay',
        'data-conversation-overscroll',
        'data-conversation-scroll-anchor',
        'data-session-panel-moving',
      ],
    })
    viewFlagsObserver.current = flagObserver
    let width: number | undefined
    // Each measurement is written only when its own value changes: the observer
    // reports both boxes whenever either moves, and repeating a value would
    // restyle every inheritor of it for nothing.
    let seatHeight: number | undefined
    let viewportHeight: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      // Read every box measurement before writing any custom property so one write never forces a style pass for the next read.
      const nextSeatHeight = seat.offsetHeight
      const nextViewportHeight = scroller.clientHeight
      const nextWidth = scroller.clientWidth
      if ((nextSeatHeight > 0 || seatHeight === undefined) && nextSeatHeight !== seatHeight) {
        seatHeight = nextSeatHeight
        scroller.style.setProperty('--dsh-composer-height', `${seatHeight}px`)
      }
      if ((nextViewportHeight > 0 || viewportHeight === undefined) && nextViewportHeight !== viewportHeight) {
        viewportHeight = nextViewportHeight
        scroller.style.setProperty('--dsh-conversation-viewport-height', `${viewportHeight}px`)
      }
      // The body is an ancestor of the whole transcript: write its property only when the width changes,
      // not on every report of the composer's height, and preserve non-zero widths while hidden under Activity.
      if ((nextWidth === 0 && width !== undefined) || nextWidth === width) return
      width = nextWidth
      content.style.setProperty('--dsh-conversation-viewport-width', `${width}px`)
    })
    seatObserver.current.observe(seat)
    // The scrollport's border box: its end inset changes only the content box, and no published length depends on that.
    seatObserver.current.observe(scroller, { box: 'border-box' })
  }, [])

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const pendingWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === pendingWorkspaceId,
  )

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId === undefined) return
    if (sessionWorkspace?.workspaceId === pendingWorkspaceId
      || (workspaces.phase === 'ready' && pendingWorkspace === undefined)) {
      setPendingWorkspaceId(undefined)
    }
  }, [pendingWorkspaceId, sessionWorkspace?.workspaceId, workspaces.phase, pendingWorkspace])

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle = pendingWorkspace?.title
    ?? (sessionId === undefined
      ? undefined
      : sessionWorkspace?.title
        ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === ''
          ? undefined
          : workspaceLabel(cwd)))
  const chipTitle = storedChipTitle === undefined
    ? undefined
    : workspaceDisplayTitle(storedChipTitle, t('workspace.defaultName'))

  const toggleWorkspacePicker = useCallback((): void => { setPickerOpen(open => !open) }, [])
  const heroWorkspaceRow = (
    <div className={css.heroWorkspaceRow}>
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={pickerOpen}
        onClick={toggleWorkspacePicker}
        t={t}
      />
      {renderSlot('conversation.hero.workspace', {
        open: pickerOpen,
        anchorRef: pickerAnchor,
        selectedId: pendingWorkspaceId ?? sessionWorkspace?.workspaceId,
        onPick: (workspaceId) => {
          setPickerOpen(false)
          setPendingWorkspaceId(workspaceId)
          void props.onWorkspaceSelected(workspaceId, moveDraft).catch(() => {
            setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
          })
        },
        onClose: () => { setPickerOpen(false) },
      })}
      {renderSlot('conversation.hero.agentPreset', {})}
      {sessionId === undefined ? null : <div className={css.heroOptions}>{renderSlot('conversation.hero.options', {})}</div>}
    </div>
  )

  // The placeholder chip ("Choose workspace") and the Workspace-trigger input travel
  // together: no workspace picked yet (cold start, no session at all), or a
  // blank session whose workspace vanished (deleted from the sidebar). The
  // bar is ONE session-maybe slot rendered unconditionally — inert is a prop,
  // not a different tree, so the textarea DOM survives the transition.
  const inert = sessionId === undefined || (hero && chipTitle === undefined)
  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined
  const inputBar = renderSlot('conversation.composer.bar', {
    variant: hero ? 'hero' : 'composer',
    occurrence: props.variant,
    ...(inert
      ? {
        disabled: true,
        placeholder: t('placeholder.workspace'),
        workspacePickerOpen: pickerOpen,
        onRequestWorkspace: () => { setPickerOpen(true) },
      }
      : blocked
        // `blocked`, not `disabled`: the bar refuses input either way, but a
        // block keeps the model seat live because choosing a model is how the
        // user clears it.
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : hero ? { placeholder: t('placeholder.hero') } : {}),
  })

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && <HeroShell t={t} renderSlot={renderSlot} headline={props.headline} standalone={props.variant !== 'embedded'} />}
      {hero && heroWorkspaceRow}
      <ConversationInputDock session={session} useInput={useInput} renderSlot={renderSlot} />
      {inputBar}
    </div>
  )

  const composer = renderSlotChain(
    'conversation.composer',
    { sessionId, session, pendingInteraction },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  )

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave a business-owned takeover at the content
  // end off-screen when the user is not pinned to the floor.
  const composerSeat = (
    <div ref={seatResizeRef} className={css.composerSeat} data-composer-seat="" data-conversation-region="composer">
      {composer}
    </div>
  )

  return (
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === 'embedded' && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-variant={props.variant}
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
    >
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
      {renderSlot('conversation.hero.frame', { hero: hero && props.variant !== 'embedded' }, {
        children: (
          <div className={css.scrollBody} data-conversation-scroll="">
            {sessionId === undefined ? null : <Views />}
            {composerSeat}
          </div>
        ),
      })}
      <WidthControls container={body} phase={phase} />
    </div>
  )
}
