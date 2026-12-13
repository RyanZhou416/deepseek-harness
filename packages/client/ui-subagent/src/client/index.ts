/** Web subagent catalog, navigation, activity reporting, and addressed-session composer owner. */
import { createElement, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconAgentsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SubagentHeaderLineage } from './SubagentHeaderLineage.tsx'
import { CATALOG_PAGE, newestFirst, subagentActivities, type SubagentCatalogInjected } from './SubagentCatalog.tsx'

/** Catalog entries one older-page read returns; several rendered pages fit in one read. */
const CATALOG_READ_PAGE = 200
import { SubagentRowActions, type SubagentRowActionsInjected } from './SubagentRowActions.tsx'
import {
  SubagentReadOnlyComposer, type SubagentReadOnlyMatch,
} from './SubagentReadOnlyComposer.tsx'
import { registerSidebarChat, subagentChatAddress } from './sidebar-chat/index.tsx'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { en, ja, es, fr, de, ru, pt, NS, zh, type SubagentKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Subagent catalog and read-only composer copy. */
    'subagent': SubagentKey
  }
}

export type { SubagentCatalogInjected } from './SubagentCatalog.tsx'
export type { SubagentHeaderLineageProps } from './SubagentHeaderLineage.tsx'
export type { SubagentRowActionsInjected, SubagentRowActionsProps } from './SubagentRowActions.tsx'
export type {
  SubagentReadOnlyComposerProps, SubagentReadOnlyMatch,
} from './SubagentReadOnlyComposer.tsx'

/**
 * Required services for subagent presentation and navigation. `uiSession.sessionStatus` provides the
 * `useSessionStatus` hook the lineage header and the activity source read from, so the plugin unloads and
 * reloads with it.
 */
export const inject = ['sessions', 'uiWorkspace', 'slots', 'locale', 'sidebarRight', 'uiSession', 'uiSession.sessionStatus']

/** Claim the composer when the child mode does not allow follow-ups. */
function selectReadOnlySubagent(owner: ComposerChainProps): SubagentReadOnlyMatch | null {
  const subagent = owner.session?.subagent
  if (subagent === undefined || subagent === null) return null
  if (subagent.address.mode === 'unknown') return { reason: 'unknown' }
  if (subagent.address.mode === 'one-shot') return { reason: 'one-shot' }
  return null
}

/** 16px subagent glyph rendered in the Session island's keyed activity icon slot. */
function SubagentActivityIcon(): ReactNode {
  return createElement(IconAgentsOutlineRegular, { size: 16 })
}

/**
 * Client plugin body: register the breadcrumb switcher, the flat subagents
 * activity source with its island icon and row controls, and the read-only
 * composer.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-subagent: dictionaries')
  const t = ctx.locale.bind(NS)
  // The Session panel provides the service; the entries below do not wait for it.
  ctx.inject(['sessionPanelActivities'], (scope) => {
    scope.effect(() => scope.sessionPanelActivities.register({
      id: 'subagents',
      // After change requests (100), before sidechat (220) and shared tasks (250).
      order: 200,
      title: () => t('section.title'),
      observe: (sessionId) => {
        let cachedList: ReturnType<typeof ctx.sessions.list.getSnapshot> | undefined
        let cachedStatus: ReturnType<typeof ctx.uiSession.sessionStatus.getSnapshot> | undefined
        let cachedRevision = -1
        let cached: readonly SessionPanelActivityItem[] = []
        const openHandlers = new Map<string, () => void>()
        const openHandler = (address: SubagentAddress): () => void => {
          const key = `${address.parentSessionId}:${address.childSessionId}:${address.mode}`
          let handler = openHandlers.get(key)
          if (handler === undefined) {
            handler = () => { ctx.uiWorkspace.openSession(address) }
            openHandlers.set(key, handler)
          }
          return handler
        }
        return {
          getSnapshot: () => {
            const list = ctx.sessions.list.getSnapshot()
            const status = ctx.uiSession.sessionStatus.getSnapshot()
            const revision = ctx.locale.getSnapshot().revision
            if (list !== cachedList || status !== cachedStatus || revision !== cachedRevision) {
              cachedList = list
              cachedStatus = status
              cachedRevision = revision
              cached = subagentActivities(list.projectionsBySession, list.byId, status, sessionId, { openHandler, t })
            }
            return cached
          },
          subscribe: (listener) => {
            const offs = [
              ctx.sessions.list.subscribe(listener),
              ctx.uiSession.sessionStatus.subscribe(listener),
              ctx.locale.subscribe(listener),
            ]
            return () => {
              for (const off of offs) off()
            }
          },
        }
      },
    }), 'ui-subagent: activity')
  })
  ctx.inject(['resources', 'sidebarRightTabs'], (scope) => {
    registerSidebarChat(scope, ctx.locale.bind(NS))
  })
  const openChildAside = (address: SubagentAddress): void => {
    ctx.sidebarRight.openResource(subagentChatAddress(address), {
      kind: 'subagentchat',
      preferNewPane: true,
    })
  }
  const catalogActions = (_parentSessionId: SessionId): SubagentCatalogInjected => ({
    openChild(address: SubagentAddress) {
      ctx.uiWorkspace.openSession(address)
    },
    openChildAside,
    async prepareCatalog(parentSessionId: SessionId, shown = CATALOG_PAGE) {
      // A pushed window (list hints, control baseline, opening block) already
      // starts the level. Only a level without one reads the Session's exact
      // projections, which folds the whole log of a stored Session.
      if (ctx.sessions.list.getSnapshot().projectionsBySession[parentSessionId]?.values.subagentCatalog === undefined) {
        await ctx.sessions.refreshProjections(parentSessionId)
      }
      // Pushes carry only the newest entries: read older pages until the shown rows are known.
      for (;;) {
        const snapshot = ctx.sessions.list.getSnapshot().projectionsBySession[parentSessionId]
        if (snapshot?.values.subagentCatalog === undefined && snapshot?.state !== 'ready') return
        const unread = snapshot.unread?.subagentCatalog
        const known = snapshot.values.subagentCatalog?.length ?? 0
        if (unread !== undefined && (unread === 0 || known >= shown)) break
        await ctx.sessions.loadProjectionPage(parentSessionId, 'subagentCatalog', CATALOG_READ_PAGE)
        if (ctx.sessions.list.getSnapshot().projectionsBySession[parentSessionId]?.unread?.subagentCatalog === unread) break
      }
      const state = ctx.sessions.list.getSnapshot()
      const parent = state.projectionsBySession[parentSessionId]
      // Only the rows a level shows need their child catalogs. They are read by
      // page, which a stored child serves from its checkpoint without folding
      // its log, together; a child already read in this generation answers locally.
      const children = newestFirst(parent?.values.subagentCatalog ?? []).slice(0, shown).filter(entry => entry.mode !== 'external'
        && state.byId[entry.id]?.formatStatus !== 'migration-required'
        && state.projectionsBySession[entry.id]?.state !== 'migration-required'
        && state.projectionsBySession[entry.id]?.state !== 'error')
      const reads = await Promise.allSettled(children.map(entry => ctx.sessions.loadProjectionPage(entry.id, 'subagentCatalog', CATALOG_PAGE)))
      const failed = reads.find(read => read.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    },
    refreshProjection(parentSessionId: SessionId) {
      void ctx.sessions.refreshProjections(parentSessionId)
    },
  })
  ctx.slots.inject(
    'conversation.session.panel.activity.icon',
    () => ctx.slots.register({
      name: 'conversation.session.panel.activity.icon',
      key: 'subagents',
    }, SubagentActivityIcon),
  )
  const rowActions: SubagentRowActionsInjected = { openChildAside }
  ctx.slots.inject(
    'conversation.session.panel.activity.item.actions',
    () => ctx.slots.register({
      name: 'conversation.session.panel.activity.item.actions',
      key: 'subagents',
      locale: NS,
      inject: () => rowActions,
    }, SubagentRowActions),
  )
  ctx.slots.inject(
    'conversation.session.header.lineage',
    () => ctx.slots.register({
      name: 'conversation.session.header.lineage',
      locale: NS,
      inject: catalogActions,
    }, SubagentHeaderLineage),
  )
  ctx.slots.inject(
    'conversation.composer',
    () => ctx.slots.register({
      name: 'conversation.composer',
      priority: -10,
      locale: NS,
      select: selectReadOnlySubagent,
    }, SubagentReadOnlyComposer),
  )
}
