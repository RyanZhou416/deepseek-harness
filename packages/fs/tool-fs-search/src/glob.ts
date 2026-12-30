/**
 * The model-facing `glob` tool: discover files whose paths match a glob
 * pattern, sorted by modification time. Execution spawns the packaged
 * ripgrep binary (`@vscode/ripgrep`) directly through the subprocess seam
 * with a plain argv vector — this module owns the model-facing schema,
 * argument validation, argv construction, result parsing, inline sampling,
 * and formatting; process concerns (spawn execution, tree termination,
 * environment scrubbing, output capture) stay behind `ctx.subprocess`.
 * @module @deepseek-ai/dsh-tool-fs-search/glob
 */

import type { Context } from '@deepseek-ai/cordis'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import { classifySearchRun, runRipgrep, targetsDirectorySegment, toWorkdirRelative, trySaveFormattedResult, withPartialDiagnostics } from './search-core.ts'
import { globSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'
import { createExecHostSearch } from './exec-host.ts'

/**
 * Default cap on paths retained inline by one `glob` call (the `globMaxResults`
 * config), matching Claude Code's default `GlobTool` result limit.
 */
export const GLOB_MAX_RESULTS = 100

/**
 * Directory names ripgrep must never descend into for a discovery listing: VCS
 * metadata stores. `--no-ignore --hidden` would otherwise surface them in every
 * broad search. Each name is excluded with TWO negated `--glob`s (see
 * {@link buildGlobCommand}): an any-depth directory glob that matches — and
 * prunes — the directory during traversal, and a contents glob that still
 * excludes the internals when the search root itself is at or inside the
 * directory (an explicit `path` of `.git` or `sub/.git`), where the prune glob
 * alone never matches.
 */
export const GLOB_VCS_EXCLUDES: readonly string[] = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']

/**
 * High-volume build/dependency artifact directories excluded by default unless the
 * caller's `pattern` or `path` explicitly names that directory segment.
 */
export const GLOB_HEAVY_EXCLUDES: readonly string[] = [
  'node_modules',
  '.pnpm-store',
  'Intermediate',
  'DerivedDataCache',
  '.build',
]

/** Max matched paths locally `stat`-sorted by mtime before keeping ripgrep order. */
const GLOB_LOCAL_STAT_SORT_LIMIT = 4_000
/** Concurrency cap for local parallel `stat` calls when sorting matched paths. */
const GLOB_STAT_CONCURRENCY = 16
/** Max added argv bytes for prefix-directory pruning globs. */
const GLOB_PRUNE_ARGV_BUDGET_BYTES = 8 * 1024

/** Optional argv tuning for {@link buildGlobCommand}. */
export interface BuildGlobCommandOptions {
  /**
   * Whether ripgrep itself sorts by mtime (`--sort=modified`, which forces
   * single-threaded traversal). Defaults to `true` for remote exec hosts;
   * local execution passes `false` and sorts matched files in parallel.
   */
  readonly sortByModified?: boolean
}
/** Resolved glob-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GlobToolCaps {
  /** Whether over-cap pages are sampled across top-level entries instead of taking the modification-time head. */
  sampleOverCapGlobResults: boolean
  /** Max paths retained inline; later paths go to the formatted spill file. */
  maxResults: number
  /** Max bytes of serialized `presentationMeta`; trailing paths drop past it. */
  maxMetaBytes: number
  /** Cap on the complete raw `rg` stdout the tool will parse. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
  /** Optional ripgrep `--threads` cap for local searches. */
  ripgrepThreads?: number
}

/** Validated `glob` arguments. */
export interface GlobInput {
  pattern: string
  path?: string
}

/** The canonical `glob` value a direct call produced, read back for over-cap staging. */
interface GlobValue {
  root: string
  paths: string[]
  /** Diagnostics of a partial search; absent when every path was searched. */
  incomplete?: string
}

/**
 * Validate value constraints the schema DSL can't express: a non-blank
 * `pattern`, and a non-blank `path` when given. Throws `ToolArgsError`
 * (`INVALID_ARGS`) otherwise.
 *
 * @param args - the schema-validated `glob` arguments.
 * @returns the accepted input, unchanged.
 */
export function parseGlobArgs(args: { pattern: string; path?: string }): GlobInput {
  if (args.pattern.trim().length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  return { pattern: args.pattern.replaceAll('\\', '/'), ...args.path !== undefined ? { path: args.path } : {} }
}

/** Whether a path segment is safe to emit as a literal directory-only ripgrep glob. */
function isLiteralDirectorySegment(segment: string): boolean {
  if (!/^[\p{L}\p{N}_ .-]+$/u.test(segment)) return false
  if (segment === '.' || segment === '..') return false
  return !GLOB_VCS_EXCLUDES.includes(segment)
}

/**
 * Scope a relative slash-containing glob pattern beneath an explicit `path` so
 * `glob({ pattern: "src/**\/*.ts", path: "packages/foo" })` matches files under
 * `packages/foo/src/` instead of failing against the `workdir`-relative path.
 */
function scopePatternToPath(pattern: string, path: string | undefined): string {
  if (path === undefined) return pattern
  if (!pattern.includes('/') || pattern.startsWith('!') || pattern.startsWith('/')
    || pattern.startsWith('**/') || pattern.startsWith('./') || pattern.startsWith('../')) {
    return pattern
  }
  const normalizedPath = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (normalizedPath === '' || normalizedPath === '.') return pattern
  if (pattern === normalizedPath || pattern.startsWith(`${normalizedPath}/`)) return pattern
  const isAbsolutePath = /^(?:\/|[a-zA-Z]:)/.test(normalizedPath)
  const segments = normalizedPath.split('/')
  const canAnchor = !isAbsolutePath && segments.every(
    part => part.length > 0 && part !== '.' && part !== '..' && !/[*?[\]{}!]/.test(part),
  )
  return canAnchor ? `${normalizedPath}/${pattern}` : `**/${pattern}`
}

/**
 * Build anchored directory-only pruning globs for any leading literal directory
 * prefix of `pattern` (including Unicode directory names, `**` subtrees, and
 * explicit `path` roots) within the 8 KiB argv budget. When a deep flat prefix
 * exceeds the budget in anchored form, falls back to a deduplicated brace-list
 * directory glob if that fits the budget.
 */
function buildPrefixPruningGlobs(pattern: string): string[] {
  const segments = pattern.split('/')
  if (segments.length <= 1) return []
  // Relative dot/parent navigation cannot be safely anchored without resolving against the filesystem.
  if (segments.some(part => part === '.' || part === '..')) return []
  const dirSegments = segments.slice(0, -1)
  const prefix: string[] = []
  for (const part of dirSegments) {
    if (!isLiteralDirectorySegment(part)) break
    prefix.push(part)
  }
  if (prefix.length === 0) return []
  const remainder = segments.slice(prefix.length)
  const hasNestedBelowPrefix = remainder.length > 1 || (remainder[0]?.includes('**') === true)
  const anchored = ['--glob=!**']
  for (let i = 0; i < prefix.length; i += 1) {
    anchored.push(`--glob=${prefix.slice(0, i + 1).join('/')}/`)
  }
  if (hasNestedBelowPrefix) {
    anchored.push(`--glob=${prefix.join('/')}/**/`)
  }
  const anchoredBytes = anchored.reduce((bytes, arg) => bytes + Buffer.byteLength(arg, 'utf8') + 1, 0)
  if (anchoredBytes <= GLOB_PRUNE_ARGV_BUDGET_BYTES) return anchored
  if (hasNestedBelowPrefix) return []
  // Trailing slashes admit directories only, never files with the same names.
  const directoryGlob = `--glob={${[...new Set(prefix)].join(',')}}/`
  const fallback = ['--glob=!**', directoryGlob]
  const fallbackBytes = fallback.reduce((bytes, arg) => bytes + Buffer.byteLength(arg, 'utf8') + 1, 0)
  return fallbackBytes <= GLOB_PRUNE_ARGV_BUDGET_BYTES ? fallback : []
}

/**
 * Sort matched local paths in ascending modification-time order (matching
 * `rg --sort=modified`) using bounded parallel `stat` calls, preserving original
 * order when a path cannot be stated or when ties occur.
 */
async function sortLocalPathsByMtime(
  paths: string[],
  workdir: string,
  signal: AbortSignal,
): Promise<string[]> {
  if (paths.length <= 1 || paths.length > GLOB_LOCAL_STAT_SORT_LIMIT) return paths
  const entries = paths.map((displayPath, index) => ({ displayPath, index, mtimeMs: Number.POSITIVE_INFINITY }))
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      signal.throwIfAborted()
      const slot = entries[cursor] as (typeof entries)[number]
      cursor += 1
      const fullPath = isAbsolute(slot.displayPath) ? slot.displayPath : resolve(workdir, slot.displayPath)
      try {
        slot.mtimeMs = (await stat(fullPath)).mtimeMs
      } catch (_statFailed) {
        // Unstatable or synthetic paths keep their relative order at the tail.
      }
    }
  }
  const workerCount = Math.min(GLOB_STAT_CONCURRENCY, entries.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  entries.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.index - b.index))
  return entries.map(entry => entry.displayPath)
}

/**
 * Build the fixed `rg --files` argv for one `glob` call. Every
 * model-controlled value ({@link GlobInput.pattern}, {@link GlobInput.path})
 * is a plain argv element — no shell layer exists, so no quoting applies; the
 * search root rides behind `--` so a leading-dash path can never be parsed as
 * a flag. `--no-ignore --hidden` searches ignored and hidden files,
 * {@link GLOB_VCS_EXCLUDES} keeps VCS metadata out, and
 * {@link GLOB_HEAVY_EXCLUDES} skips high-volume build/dependency caches unless
 * explicitly named by the request. Leading literal directory prefixes (including
 * Unicode names and `**` subtrees) prune unrelated subtrees through anchored
 * directory-only globs without changing the search root, path separators, or
 * symlink handling. A fixed 8 KiB budget bounds added argv bytes; larger
 * additions retain the original traversal.
 *
 * @param input - the validated arguments.
 * @param options - optional ripgrep sorting control (`sortByModified` defaults to `true`).
 * @returns the complete ripgrep argument vector (excluding the binary itself).
 */
export function buildGlobCommand(input: GlobInput, options: BuildGlobCommandOptions = {}): string[] {
  const normalizedPattern = input.pattern.replaceAll('\\', '/')
  const effectivePattern = scopePatternToPath(normalizedPattern, input.path)
  const pruning = buildPrefixPruningGlobs(effectivePattern)
  const heavyExcludes = GLOB_HEAVY_EXCLUDES.filter(name => !targetsDirectorySegment([input.pattern, input.path], name))
  const excludes = [...GLOB_VCS_EXCLUDES, ...heavyExcludes]
  const parts = [
    '--files',
    ...pruning,
    `--glob=${effectivePattern}`,
    ...(options.sortByModified === false ? [] : ['--sort=modified']),
    '--no-ignore',
    '--hidden',
    // Two negated globs per excluded directory: the bare form prunes the directory
    // during traversal; the /** form still excludes the contents when the
    // search root is AT or INSIDE the directory (where the bare form,
    // matched against root-prefixed paths, never fires).
    ...excludes.flatMap(name => [
      `--glob=!**/${name}`,
      `--glob=!**/${name}/**`,
    ]),
  ]
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

/**
 * The inline page of a capped `glob` result, plus how much of the complete
 * result's top level it reaches.
 */
export interface GlobSample {
  /** Paths to show inline: grouped by top-level entry, modification-time ordered within each group. */
  items: string[]
  /** Distinct top-level entries the shown paths reach. */
  shown: number
  /** Distinct top-level entries across the complete result. */
  total: number
}

/** Remove the displayed search-root prefix before choosing a top-level group. */
function relativeToSearchRoot(path: string, root: string): string {
  if (root === '.') return path.startsWith(`.${sep}`) ? path.slice(2) : path
  let rootEnd = root.length
  while (rootEnd > 0 && root[rootEnd - 1] === sep) rootEnd -= 1
  const trimmedRoot = root.slice(0, rootEnd)
  if (trimmedRoot.length === 0) return stripLeadingSeparators(path)
  if (path === trimmedRoot) return ''
  if (path.startsWith(`${trimmedRoot}${sep}`)) {
    return path.slice(trimmedRoot.length + 1)
  }
  return path
}

/** Strip only separators recognized by the execution platform. */
function stripLeadingSeparators(path: string): string {
  let start = 0
  while (path[start] === sep) start += 1
  return path.slice(start)
}

/**
 * The leading path segment of one display path — the top-level entry, relative
 * to the search root, that the path sits under. A path with no separator is its
 * own top-level entry. Leading separators are stripped first so an absolute path
 * (one outside the workdir, which {@link toWorkdirRelative} leaves untouched)
 * groups by its first real name instead of collapsing every such path into one
 * empty group.
 */
function topLevelSegment(path: string): string {
  const trimmed = stripLeadingSeparators(path)
  const cut = trimmed.indexOf(sep)
  return cut === -1 ? trimmed : trimmed.slice(0, cut)
}

/**
 * Choose the inline page of an over-cap result by round-robin across the
 * complete result's top-level entries, instead of taking its head.
 *
 * Every top-level entry receives a slot before any receives a second; exhausted
 * groups drop out. Group order and order within each group follow `paths`, so a
 * flat result reproduces the modification-time head.
 *
 * @param paths - the complete result, in ripgrep's modification-time order.
 * @param maxItems - how many paths the page may hold; the caller has already established it is smaller than `paths`.
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the page grouped by top-level entry, with the shown/total top-level spread.
 */
export function sampleAcrossTopLevel(paths: readonly string[], maxItems: number, root = '.'): GlobSample {
  type ActiveGroup = { key: string; items: string[]; index: number; current: string }
  const groups = new Map<string, string[]>()
  let active: ActiveGroup[] = []
  for (const path of paths) {
    const key = topLevelSegment(relativeToSearchRoot(path, root))
    const group = groups.get(key)
    if (group === undefined) {
      const items = [path]
      groups.set(key, items)
      active.push({ key, items, index: 0, current: path })
    } else {
      group.push(path)
    }
  }
  const taken = new Map<string, string[]>()
  let count = 0
  while (active.length > 0 && count < maxItems) {
    const nextActive: ActiveGroup[] = []
    for (const { key, items, index, current } of active) {
      if (count >= maxItems) break
      count += 1
      const bucket = taken.get(key)
      if (bucket === undefined) taken.set(key, [current])
      else bucket.push(current)
      const nextIndex = index + 1
      const nextPath = items[nextIndex]
      if (nextPath !== undefined) nextActive.push({ key, items, index: nextIndex, current: nextPath })
    }
    active = nextActive
  }
  return { items: [...taken.values()].flat(), shown: taken.size, total: groups.size }
}

/**
 * Format a capped sampled page and its complete-result recovery path. A flat
 * result keeps the plain footer because its sample is the modification-time head.
 *
 * @param sample - the inline page and its top-level spread.
 * @param seen - how many paths the complete result holds; always more than the page.
 * @param spillRef - the saved complete-result reference, or `undefined` when unsaved.
 * @returns the model-facing text.
 */
export function formatGlobOutput(sample: GlobSample, seen: number, spillRef: SpillRef | undefined): string {
  const basis = sample.total === seen
    ? '.'
    : `, sampled across ${sample.shown} of the ${sample.total} top-level entries this pattern matched instead of taken in modification-time order.`
      + (sample.shown < sample.total ? ' Narrow path to inspect a specific subtree.' : '')
  return formatGlobPage(sample.items, seen, spillRef, basis)
}

/** Format one bounded page and the recovery path for its complete sorted result. */
function formatGlobPage(items: readonly string[], seen: number, spillRef: SpillRef | undefined, basis: string): string {
  const body = items.join('\n')
  const recovery = spillRef !== undefined
    ? `Full sorted result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
    : 'The complete result could not be saved; narrow pattern or path to see more.'
  return `${body}\n\n(Showing ${items.length} of ${seen} paths${basis} ${recovery})`
}

/** Bound and format one canonical path list for the Native surface relative to its search root. */
function renderGlobPaths(paths: string[], caps: GlobToolCaps, root: string, spillRef?: SpillRef): string {
  if (paths.length === 0) return 'No files found'
  // A result that fits is shown whole, untouched: modification-time order is the
  // tool's contract, and over a complete result it is what answers age questions.
  if (paths.length <= caps.maxResults) return paths.join('\n')
  if (!caps.sampleOverCapGlobResults) {
    return formatGlobPage(paths.slice(0, caps.maxResults), paths.length, spillRef, '.')
  }
  return formatGlobOutput(sampleAcrossTopLevel(paths, caps.maxResults, root), paths.length, spillRef)
}

/**
 * The inline page of paths a completed `glob` card shows, computed the SAME way
 * {@link renderGlobPaths} computes its model-facing page so the card and the text
 * agree on which paths survived the cap. A result within the cap is shown whole;
 * an over-cap result is either the modification-time head or the top-level sample,
 * matching the deployment's `sampleOverCapGlobResults`.
 *
 * @param paths - the complete discovered path list, in modification-time order.
 * @param caps - the resolved glob caps (the inline cap and the sampling switch).
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the inline page and whether the complete result was capped.
 */
function globCardPage(paths: string[], caps: GlobToolCaps, root: string): { items: string[]; truncated: boolean } {
  if (paths.length <= caps.maxResults) return { items: paths, truncated: false }
  if (!caps.sampleOverCapGlobResults) return { items: paths.slice(0, caps.maxResults), truncated: true }
  return { items: sampleAcrossTopLevel(paths, caps.maxResults, root).items, truncated: true }
}

/**
 * Pending-call presentation: a search card titled by the pattern (and root).
 *
 * @param args - the raw tool arguments; `pattern` and `path` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGlobCall(args: { pattern: string; path?: string }): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  return { card: 'generic', title: `Glob ${args.pattern}${where}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (the discovered path list, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) falls back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGlobResult(_args: { pattern: string; path?: string }, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'paths') return undefined
  return view
}

/**
 * Register the `glob` tool and its system-prompt guidance with the same lifetime.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved glob caps (plugin config after defaulting).
 */
export function applyGlobTool(ctx: Context, caps: GlobToolCaps): void {
  const searchExecHost = createExecHostSearch(ctx)
  const overCapDescription = caps.sampleOverCapGlobResults ? 'is sampled across top-level entries' : 'keeps the first paths'
  const tool = defineTool({
    name: 'glob',
    guidance: {
      order: 'TOOL_GLOB',
      text: 'Use the glob tool — not shell find — to discover files by path pattern.',
      retirement: 'The glob tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Find files, not directories, whose paths match a glob pattern, including hidden and ignored files. '
      + `Returns up to ${caps.maxResults} paths in modification-time order; a larger result ${overCapDescription} `
      + 'and reports where the complete list was saved.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description: 'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). '
          + 'A pattern with no "/" matches the basename at any depth; relative patterns with "/" match beneath path (or the workspace when path is omitted).',
      },
      path: { type: 'string', description: 'Directory to search in. Defaults to the session workspace; a relative path resolves against it.' },
    },
    timeoutMs: caps.timeoutMs,
    host: 'bound',
    // Path listing records no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string', required: true },
          paths: { type: 'array', required: true, items: { type: 'string' } },
          incomplete: {
            type: 'string',
            description: "Ripgrep's diagnostics for what it could not search, present only when part of the search "
              + 'failed; the paths are everything ripgrep found in the paths it could search. Empty when ripgrep '
              + 'printed no diagnostics.',
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: withPartialDiagnostics(renderGlobPaths(value.paths, caps, value.root), value.incomplete),
      }],
      presentationMeta: (_args, value) => {
        const page = globCardPage(value.paths, caps, value.root)
        return globSearchMeta({ items: page.items, truncated: page.truncated, seen: value.paths.length }, caps.maxMetaBytes)
      },
    },
    async execute(args, exec) {
      const input = parseGlobArgs(args)
      const isLocal = exec.host === undefined
      const argv = buildGlobCommand(input, { sortByModified: !isLocal })
      const run = isLocal
        ? await runRipgrep(ctx, exec, 'glob', argv, caps.rawOutputMaxBytes, caps.graceMs, caps.stderrMaxBytes, caps.ripgrepThreads)
        : await searchExecHost(exec, exec.host, 'glob', argv, caps.rawOutputMaxBytes)
      const root = input.path === undefined ? '.' : toWorkdirRelative(input.path, run.workdir)

      const all: string[] = []
      for (const line of run.stdout.split('\n')) {
        if (line.length === 0) continue
        const displayPath = toWorkdirRelative(line, run.workdir)
        all.push(displayPath)
      }
      const outcome = classifySearchRun('glob', run, all.length)
      if (outcome.error !== undefined) throw outcome.error
      const paths = isLocal ? await sortLocalPathsByMtime(all, run.workdir, exec.signal) : all
      return { root, paths, ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {} }
    },
    presentCall: presentGlobCall,
    presentResult: presentGlobResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(tool, exec, result, decision) as GlobValue | undefined
    if (value === undefined) return decision
    const paths = value.paths
    if (paths.length <= caps.maxResults) return decision
    const spillRef = await trySaveFormattedResult(ctx, exec, 'glob-results.txt', paths.join('\n'))
    return {
      kind: 'accept',
      content: [{
        type: 'text',
        text: withPartialDiagnostics(renderGlobPaths(paths, caps, value.root, spillRef), value.incomplete),
      }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
