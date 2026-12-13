/**
 * Direct-child and recursive descendant discovery from parent-owned catalogs.
 * Listing treats the stored catalog, including an empty one, as the parent's complete membership.
 * @module @deepseek-ai/dsh-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentListEntry } from './control-types.ts'
import { SubagentError } from './error.ts'
import { isAgentName, joinAgentPath } from './names.ts'
import type { SubagentCatalogEntry } from './projection-types.ts'

export type { SubagentListEntry } from './control-types.ts'

/** One catalog descendant with its direct parent and edge distance from the requested root. */
export type SubagentDescendantListEntry = SubagentListEntry & {
  /** Parent whose catalog contains this child. */
  readonly parentId: SessionId
  /** Edge distance from the requested root; direct children are `1`. */
  readonly depth: number
  /** Slash-separated names from the requested root; absent when this child or an ancestor below the root has no name. */
  readonly path?: string
}

/** Options for reading one parent's direct catalog. */
export interface ListChildrenOptions {
  /**
   * Allow cold Sessions to serve their durable `subagentCatalog` checkpoint
   * via `observeSessionMetadata` before falling back to a full log fold.
   * Live Sessions always serve their exact in-memory cut.
   */
  readonly allowCached?: boolean
}

/** Options for bounded pre-order descendant discovery. */
export interface ListDescendantsPageOptions {
  /** Cancellation checked around each catalog read. */
  readonly signal?: AbortSignal | undefined
  /**
   * Maximum number of matching rows to collect. `0` probes for at least one
   * matching row to report `hasMore` without collecting rows. Omitted walks
   * the complete tree.
   */
  readonly limit?: number | undefined
  /** Number of matching rows to skip before collecting; defaults to `0`. */
  readonly offset?: number | undefined
  /**
   * Predicate selecting rows counted toward `offset` and `limit`.
   * Unmatched nodes remain traversable so matching descendants are still found.
   */
  readonly match?: ((entry: SubagentDescendantListEntry) => boolean) | undefined
}

/** One bounded page of pre-order descendant discovery. */
export interface SubagentDescendantPage {
  /** Collected matching rows in parent-catalog pre-order. */
  readonly entries: SubagentDescendantListEntry[]
  /** Whether at least one further matching row exists beyond this page. */
  readonly hasMore: boolean
}

/** Resolved identity of one continuable descendant in a subagent tree. */
export interface ResolvedContinuableDescendant {
  /** Durable Session id of the descendant. */
  readonly id: SessionId
  /** Slash-separated names from the root; absent when this member or an ancestor below the root has no name. */
  readonly path?: string
}

/**
 * Read the parent's live or cached catalog, observing the Session on a miss.
 * @param ctx - context carrying the Session store, projections, and optional persistence and query services.
 * @param parentSessionId - parent whose direct children are requested.
 * @param signal - cancellation for stored reads and the Session observation.
 * @param options - optional cache-first hint for cold Sessions.
 * @returns direct-child rows in parent catalog event order.
 * @throws {@link SubagentError} when query or catalog projection is unavailable.
 */
export async function listChildren(
  ctx: Context,
  parentSessionId: SessionId,
  signal?: AbortSignal,
  options?: ListChildrenOptions,
): Promise<SubagentCatalogEntry[]> {
  const readOptions = signal === undefined ? {} : { signal }
  // A cold parent's durable catalog answers without folding its log; the exact
  // observation below remains the fallback when that checkpoint is absent.
  if (options?.allowCached === true && ctx.get('sessions')?.get(parentSessionId) === undefined) {
    const projected = await catalogProjection(ctx, parentSessionId, readOptions).catch(() => undefined)
    if (!signal?.aborted && projected?.values.subagentCatalog !== undefined && !('error' in projected)) {
      return projected.values.subagentCatalog
    }
  }
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new SubagentError(
      'listing subagents requires the sessionQuery service (load @deepseek-ai/dsh-session-query)',
      'SUBAGENT_CONTROL_QUERY_UNAVAILABLE',
    )
  }
  using parent = await query.observeSession(parentSessionId, {
    projectionKeys: ['subagentCatalog'],
    ...signal === undefined ? {} : { signal },
  })
  const entries = parent.projections?.values.subagentCatalog
  if (entries === undefined) {
    throw new SubagentError(
      'listing subagents requires the registered subagentCatalog projection',
      'SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE',
    )
  }
  return entries
}

/** Read only the catalog key. A Session attached during the header lookup takes precedence. */
async function catalogProjection(ctx: Context, id: SessionId, options: { signal?: AbortSignal }): Promise<ProjectionSnapshot | undefined> {
  const sessions = ctx.get('sessions')
  let live = sessions?.get(id)
  const stored = live === undefined ? await ctx.get('sessionPersistence')?.stat(id, options) : undefined
  live ??= sessions?.get(id)
  if (live !== undefined) return ctx.sessionProjections.getProjections(live, ['subagentCatalog'])
  if (stored?.header.id === id) return ctx.sessionProjections.getProjectionsFromCache(stored.header, ['subagentCatalog'])
  return undefined
}

/**
 * Walk reachable parent catalogs in stable pre-order without loading Agents.
 * @see SubagentRuntime.listDescendants for failure and cancellation semantics.
 * @param ctx - context carrying the Session store and query service.
 * @param rootSessionId - parent whose catalog starts the traversal.
 * @param signal - cancellation checked around each catalog read.
 * @returns children and branch diagnostics with catalog parent and depth.
 */
export async function listDescendants(
  ctx: Context,
  rootSessionId: SessionId,
  signal?: AbortSignal,
): Promise<SubagentDescendantListEntry[]> {
  return (await listDescendantsPage(ctx, rootSessionId, { signal })).entries
}

/**
 * Walk reachable parent catalogs in stable pre-order, stopping as soon as one
 * requested page of matching rows and its lookahead indicator are known.
 * Cold descendant catalogs consult their durable projection checkpoint before
 * falling back to a single-projection log fold.
 * @param ctx - context carrying the Session store and query service.
 * @param rootSessionId - parent whose catalog starts the traversal.
 * @param options - cancellation, pagination bounds, and optional row matcher.
 * @returns collected matching rows and whether further matching rows remain.
 */
export async function listDescendantsPage(
  ctx: Context,
  rootSessionId: SessionId,
  options: ListDescendantsPageOptions = {},
): Promise<SubagentDescendantPage> {
  const { signal, limit, offset = 0, match } = options
  const sessions = ctx.get('sessions')
  if (sessions === undefined) {
    throw new SubagentError(
      'listing subagents requires the session store (load @deepseek-ai/dsh-session-store)',
      'SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE',
    )
  }
  const readChildren = async (id: SessionId, allowCached: boolean): Promise<SubagentCatalogEntry[]> => {
    assertListingNotCancelled(signal)
    let children: SubagentCatalogEntry[]
    try {
      children = await listChildren(ctx, id, signal, { allowCached })
    } catch (error) {
      assertListingNotCancelled(signal)
      throw error
    }
    assertListingNotCancelled(signal)
    return children
  }
  type Position = { entry: SubagentCatalogEntry; parentId: SessionId; depth: number; parentPath: string | undefined }
  const stack: Position[] = (await readChildren(rootSessionId, false))
    .map(entry => ({ entry, parentId: rootSessionId, depth: 1, parentPath: '' }))
    .reverse()
  const visited = new Set<SessionId>([rootSessionId])
  const result: SubagentDescendantListEntry[] = []
  let skipped = 0
  let hasMore = false
  for (let position = stack.pop(); position !== undefined; position = stack.pop()) {
    const { entry, parentId, depth, parentPath } = position
    if (visited.has(entry.id)) continue
    visited.add(entry.id)
    const path = joinAgentPath(parentPath, 'name' in entry ? entry.name : undefined)
    const at = { parentId, depth, ...path === undefined ? {} : { path } }
    let children: SubagentCatalogEntry[]
    try {
      children = entry.mode === 'external' ? [] : await readChildren(entry.id, true)
    } catch (error) {
      if (error instanceof SubagentError) throw error
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      const diagnostic: SubagentDescendantListEntry = {
        kind: 'diagnostic', id: entry.id, ...at,
        reason: code === 'SESSION_QUERY_CORRUPT_SESSION' || code === 'SESSION_QUERY_SOURCE_CONFLICT'
          ? 'corrupt' : 'unavailable',
      }
      if (match === undefined || match(diagnostic)) {
        if (skipped < offset) skipped += 1
        else if (limit === undefined || result.length < limit) result.push(diagnostic)
        else {
          hasMore = true
          break
        }
      }
      continue
    }
    const row: SubagentDescendantListEntry = entry.mode === 'unknown'
      ? { kind: 'diagnostic', id: entry.id, ...at, reason: 'unsupported' }
      : (() => {
        const { createdAt: _createdAt, ...identity } = entry
        return {
          ...identity, kind: 'child', ...at,
          activity: sessions.get(entry.id) === undefined ? 'inactive' : 'running',
          hasChildren: children.length > 0,
        }
      })()
    if (match === undefined || match(row)) {
      if (skipped < offset) {
        skipped += 1
      } else if (limit === undefined || result.length < limit) {
        result.push(row)
      } else {
        hasMore = true
        break
      }
    }
    // Catalog event order defines siblings; the stack visits the first one next.
    for (const child of [...children].reverse()) {
      stack.push({ entry: child, parentId: entry.id, depth: depth + 1, parentPath: path })
    }
  }
  return { entries: result, hasMore }
}

/**
 * Verify that a single target Session is a readable continuable descendant of
 * `rootSessionId` without scanning unrelated sibling branches.
 * Checks direct children of the root first, then walks `header.parentSession`
 * upward from the target and verifies each catalog edge top-down; only targets
 * lacking a `parentSession` header fall back to full descendant traversal.
 * @param ctx - context carrying the Session store and query service.
 * @param rootSessionId - tree root anchoring membership.
 * @param targetId - candidate descendant Session id.
 * @param signal - cancellation checked around each read.
 * @returns the descendant's id and full path when reachable and continuable, or undefined.
 */
export async function resolveContinuableDescendant(
  ctx: Context,
  rootSessionId: SessionId,
  targetId: SessionId,
  signal?: AbortSignal,
): Promise<ResolvedContinuableDescendant | undefined> {
  assertListingNotCancelled(signal)
  if (ctx.get('sessions') === undefined) {
    throw new SubagentError(
      'listing subagents requires the session store (load @deepseek-ai/dsh-session)',
      'SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE',
    )
  }
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new SubagentError(
      'listing subagents requires the sessionQuery service (load @deepseek-ai/dsh-session-query)',
      'SUBAGENT_CONTROL_QUERY_UNAVAILABLE',
    )
  }
  if (targetId === rootSessionId) return undefined
  const direct = await listChildren(ctx, rootSessionId, signal)
  assertListingNotCancelled(signal)
  const directEntry = direct.find(entry => entry.id === targetId)
  if (directEntry !== undefined) {
    if (directEntry.mode !== 'continuable') return undefined
    if (!await isReadableCatalogTarget(ctx, targetId, signal)) return undefined
    return {
      id: targetId,
      ...directEntry.name === undefined ? {} : { path: directEntry.name },
    }
  }
  if (direct.length === 0) return undefined

  if (typeof query.observeSessionMetadata === 'function') {
    const chain: SessionId[] = [targetId]
    const seen = new Set<SessionId>([targetId])
    let current: SessionId = targetId
    let targetCachedReadable = false
    let reachedRoot = false
    let targetLacksParent = false
    while (true) {
      assertListingNotCancelled(signal)
      let metadata: Awaited<ReturnType<typeof query.observeSessionMetadata>>
      try {
        metadata = await query.observeSessionMetadata(current, {
          projectionKeys: ['subagentCatalog'],
          ...signal === undefined ? {} : { signal },
        })
      } catch (error: unknown) {
        assertListingNotCancelled(signal)
        if (error instanceof SubagentError) throw error
        // An unreadable target or broken ancestor means this path cannot prove membership.
        return undefined
      }
      assertListingNotCancelled(signal)
      if (current === targetId && metadata.projections?.values.subagentCatalog !== undefined) {
        targetCachedReadable = true
      }
      const parentId = metadata.header.parentSession
      if (parentId === undefined) {
        if (current === targetId) targetLacksParent = true
        break
      }
      if (parentId === rootSessionId) {
        reachedRoot = true
        break
      }
      if (seen.has(parentId)) return undefined
      seen.add(parentId)
      chain.push(parentId)
      current = parentId
    }
    if (reachedRoot) {
      chain.reverse()
      let parentId = rootSessionId
      let path: string | undefined = ''
      for (const [index, childId] of chain.entries()) {
        const isLeaf = index === chain.length - 1
        let children: SubagentCatalogEntry[]
        if (parentId === rootSessionId) {
          children = direct
        } else {
          const cachedCold = ctx.get('sessions')?.get(parentId) === undefined
          try {
            children = await listChildren(ctx, parentId, signal, { allowCached: cachedCold })
            if (cachedCold && !children.some(candidate => candidate.id === childId)) {
              children = await listChildren(ctx, parentId, signal, { allowCached: false })
            }
          } catch (error: unknown) {
            assertListingNotCancelled(signal)
            if (error instanceof SubagentError) throw error
            return undefined
          }
          assertListingNotCancelled(signal)
        }
        const edge = children.find(candidate => candidate.id === childId)
        if (edge === undefined) return undefined
        if (isLeaf ? edge.mode !== 'continuable' : edge.mode === 'external') return undefined
        path = joinAgentPath(path, 'name' in edge ? edge.name : undefined)
        parentId = childId
      }
      if (!targetCachedReadable && !await isReadableCatalogTarget(ctx, targetId, signal)) return undefined
      return { id: targetId, ...path === undefined ? {} : { path } }
    }
    if (!targetLacksParent) return undefined
  }

  const descendants = await listDescendants(ctx, rootSessionId, signal)
  const member = descendants.find(entry => entry.kind !== 'diagnostic' && entry.mode === 'continuable' && entry.id === targetId)
  if (member === undefined) return undefined
  return { id: targetId, ...member.path === undefined ? {} : { path: member.path } }
}

/**
 * Resolve a slash-separated name by reading only the catalogs along its path.
 * @param ctx - context carrying the Session query service.
 * @param rootSessionId - tree root whose catalog holds the first name.
 * @param name - candidate full name relative to the root.
 * @param signal - cancellation forwarded to each catalog read.
 * @returns the named member's Session id, or undefined when the text is not a name in this tree.
 * @throws {@link SubagentError} when a catalog dependency is unavailable; Session read failures propagate.
 */
export async function resolveAgentPath(
  ctx: Context,
  rootSessionId: SessionId,
  name: string,
  signal: AbortSignal,
): Promise<SessionId | undefined> {
  const segments = name.split('/')
  if (!segments.every(isAgentName)) return undefined
  let current = rootSessionId
  for (const [index, segment] of segments.entries()) {
    const cachedCold = index > 0 && ctx.get('sessions')?.get(current) === undefined
    let children = await listChildren(ctx, current, signal, { allowCached: cachedCold })
    let child = children.find(entry => 'name' in entry && entry.name === segment)
    if (child === undefined && cachedCold) {
      children = await listChildren(ctx, current, signal, { allowCached: false })
      child = children.find(entry => 'name' in entry && entry.name === segment)
    }
    if (child === undefined) return undefined
    // External and unknown children own no local Session, so they are the last segment too.
    if (index < segments.length - 1 && child.mode !== 'continuable' && child.mode !== 'one-shot') return undefined
    current = child.id
  }
  return current
}

/** Verify one target Session's catalog can be read without loading its Agent. */
async function isReadableCatalogTarget(
  ctx: Context,
  sessionId: SessionId,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  assertListingNotCancelled(signal)
  try {
    await listChildren(ctx, sessionId, signal, { allowCached: true })
  } catch (error: unknown) {
    assertListingNotCancelled(signal)
    if (error instanceof SubagentError) throw error
    return false
  }
  assertListingNotCancelled(signal)
  return true
}

/** Stop the complete traversal when its caller cancels. */
function assertListingNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SubagentError('subagent listing was cancelled', 'CANCELLED')
  }
}
