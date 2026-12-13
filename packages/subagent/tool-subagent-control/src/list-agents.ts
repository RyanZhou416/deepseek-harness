/** Discover the caller's entire subagent tree; the control plugin owns registration. */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ROOT_AGENT_NAME, SubagentError } from '@deepseek-ai/dsh-subagent'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'

/** Default page size returned by `list_agents`. */
export const DEFAULT_LIST_AGENTS_LIMIT = 100

/** Maximum page size accepted by `list_agents`. */
export const MAX_LIST_AGENTS_LIMIT = 500

/** Structured argument error for `list_agents`. */
class AgentListError extends HarnessError {
  constructor(message: string, code: 'LIST_INVALID_ARGUMENT') {
    super(message, code)
    this.name = 'AgentListError'
  }
}

type ListAgentsStatus = 'running' | 'inactive' | 'corrupt' | 'unsupported' | 'unavailable'

/** One model-facing tree member; unreadable branches report their failure as status. */
interface ListAgentsEntry {
  readonly name: string
  readonly status: ListAgentsStatus
  readonly description?: string
}

/** Report turn activity without exposing whether the child is loaded. */
function statusOf(agents: { get(id: SessionId): Agent | undefined }, id: SessionId): 'running' | 'inactive' {
  return agents.get(id)?.status === 'running' ? 'running' : 'inactive'
}

/** Project one service row into the model-facing entry, or omit a one-shot or external child. */
function project(
  agents: { get(id: SessionId): Agent | undefined },
  entry: SubagentDescendantListEntry,
): ListAgentsEntry | undefined {
  const name = entry.path ?? entry.id
  if (entry.kind === 'diagnostic') return { name, status: entry.reason }
  // One-shot children cannot be continued by send_message, so the model
  // never selects them; discovery still traversed them for descendants.
  if (entry.mode !== 'continuable') return undefined
  return { name, status: statusOf(agents, entry.id), description: entry.label }
}

/** Test one projected row against optional status and substring filters. */
function matchesFilter(
  entry: ListAgentsEntry,
  statusFilter: ListAgentsStatus | undefined,
  normalizedQuery: string | undefined,
): boolean {
  if (statusFilter !== undefined && entry.status !== statusFilter) return false
  if (normalizedQuery === undefined) return true
  return entry.name.toLowerCase().includes(normalizedQuery)
    || (entry.description?.toLowerCase().includes(normalizedQuery) ?? false)
}

/**
 * Register the `list_agents` tool.
 * @param ctx - context carrying the tool registry, subagent service, and live Agent registry.
 * @returns the registered definition for scoped availability checks.
 */
export function registerListAgents(ctx: Context): ToolDefinition {
  const definition = defineTool({
    name: 'list_agents',
    host: 'independent',
    description:
      'List your entire subagent tree: the root agent and reachable continuable descendants, including yourself. '
      + 'Shared capacity reports running/limit; do not spawn more agents when capacity is limited. '
      + 'Rows carry names, descriptions, and status. A descendant\'s name is its path from the root, such as reviewer/checker. '
      + 'You can message any other agent in the subagent tree. '
      + 'running means it is working; inactive means no turn is executing; it does not indicate task completion, success, or failure. '
      + 'corrupt, unsupported, or unavailable means this row\'s own descendants could not be read; the row itself is '
      + 'still a member you can message. '
      + 'Supports optional status/query filters and limit/offset pagination (default 100); pass status="running" to inspect active agents without scanning inactive history. '
      + 'While you remain active, you will be notified when a direct child finishes; there is no need to keep checking its status. '
      + 'Use send_message to continue the conversation.',
    parameters: {
      status: {
        type: 'string',
        enum: ['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'],
        description: 'Optional status filter. Pass "running" to list active agents without scanning inactive history.',
      },
      query: {
        type: 'string',
        description: 'Optional case-insensitive substring filter matching agent name or description.',
      },
      limit: {
        type: 'integer',
        description: `Page size from 1 to ${MAX_LIST_AGENTS_LIMIT}; defaults to ${DEFAULT_LIST_AGENTS_LIMIT}.`,
      },
      offset: {
        type: 'integer',
        description: 'Number of matching agents to skip; defaults to 0.',
      },
    },
    // Catalog observations are read-only and release their Session handles.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          running: { type: 'integer', required: true },
          limit: { type: 'integer', required: true },
          agents: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'] },
                description: { type: 'string' },
              },
            },
          },
          hasMore: { type: 'boolean' },
          offset: { type: 'integer' },
          pageLimit: { type: 'integer' },
          alsoRunning: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const lines = [
          `Subagent capacity: running=${value.running}, limit=${value.limit}`,
          ...value.agents.map(entry =>
            `${entry.name} [${entry.status}]${entry.description === undefined ? '' : ` — ${entry.description}`}`),
        ]
        if (value.agents.length === 0) {
          lines.push('(no matching agents)')
        }
        if (value.hasMore === true) {
          const start = value.offset ?? 0
          const nextOffset = start + value.agents.length
          const runningNote = value.alsoRunning !== undefined && value.alsoRunning.length > 0
            ? `; also running: ${value.alsoRunning.join(', ')}`
            : ''
          lines.push(
            `Showing ${value.agents.length} agents (offset=${start}, more available${runningNote}). `
            + `Use status="running", query, or offset=${nextOffset} to narrow or continue.`,
          )
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        // Non-agent callers have no session whose children could be listed.
        throw new ToolContextUnavailableError('list_agents requires a calling agent (exec.agent was undefined)')
      }
      const pageLimit = args.limit ?? DEFAULT_LIST_AGENTS_LIMIT
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_LIST_AGENTS_LIMIT) {
        throw new AgentListError(`limit must be an integer from 1 through ${MAX_LIST_AGENTS_LIMIT}`, 'LIST_INVALID_ARGUMENT')
      }
      const offset = args.offset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new AgentListError('offset must be a non-negative integer', 'LIST_INVALID_ARGUMENT')
      }
      const statusFilter = args.status
      const normalizedQuery = args.query === undefined || args.query.length === 0 ? undefined : args.query.toLowerCase()
      const root = ctx.subagents.rootOf(parent)
      const rootEntry: ListAgentsEntry = {
        name: ROOT_AGENT_NAME,
        status: statusOf(ctx.agents, root.id),
        description: 'root agent',
      }
      const rootMatches = matchesFilter(rootEntry, statusFilter, normalizedQuery)

      if (statusFilter === 'running') {
        if (exec.signal.aborted) {
          throw new SubagentError('subagent listing was cancelled', 'CANCELLED')
        }
        const matched: ListAgentsEntry[] = []
        if (rootMatches) matched.push(rootEntry)
        for (const raw of ctx.subagents.liveDescendants(parent)) {
          const projected = project(ctx.agents, raw)
          if (projected !== undefined && matchesFilter(projected, statusFilter, normalizedQuery)) {
            matched.push(projected)
          }
        }
        const agents = matched.slice(offset, offset + pageLimit)
        const hasMore = offset + agents.length < matched.length
        return {
          ...ctx.subagents.capacityOf(parent),
          agents,
          ...hasMore ? { hasMore: true, offset, pageLimit } : {},
        }
      }

      const agents: ListAgentsEntry[] = []
      let descendantOffset = offset
      let descendantLimit = pageLimit
      if (rootMatches) {
        if (offset === 0) {
          agents.push(rootEntry)
          descendantLimit = pageLimit - 1
        } else {
          descendantOffset = offset - 1
        }
      }
      const page = await ctx.subagents.listDescendantsPage(root.id, {
        signal: exec.signal,
        offset: descendantOffset,
        limit: descendantLimit,
        match: (raw) => {
          const projected = project(ctx.agents, raw)
          return projected !== undefined && matchesFilter(projected, statusFilter, normalizedQuery)
        },
      })
      for (const raw of page.entries) {
        const projected = project(ctx.agents, raw)
        if (projected !== undefined) agents.push(projected)
      }
      let alsoRunning: string[] = []
      if (page.hasMore && offset === 0 && statusFilter === undefined && normalizedQuery === undefined) {
        const shown = new Set(agents.map(entry => entry.name))
        alsoRunning = ctx.subagents.liveDescendants(parent)
          .map(raw => project(ctx.agents, raw))
          .filter((entry): entry is ListAgentsEntry =>
            entry !== undefined && entry.status === 'running' && !shown.has(entry.name))
          .map(entry => entry.name)
      }
      return {
        ...ctx.subagents.capacityOf(parent),
        agents,
        ...page.hasMore ? {
          hasMore: true,
          offset,
          pageLimit,
          ...alsoRunning.length > 0 ? { alsoRunning } : {},
        } : {},
      }
    },
  })
  ctx.tools.register(definition)
  return definition
}
