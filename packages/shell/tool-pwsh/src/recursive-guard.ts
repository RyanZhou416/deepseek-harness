/**
 * Pre-execution guard that blocks unbounded recursive filesystem queries
 * targeting drive roots or verified high-volume artifact/cache trees, while
 * allowing explicit agent override via {@link BROAD_RECURSE_OVERRIDE_MARKER}
 * and preventing search commands from silently promoting into background jobs.
 *
 * @module @deepseek-ai/dsh-tool-pwsh/recursive-guard
 */

import { opendir } from 'node:fs/promises'
import type { Dir, Dirent } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Comment marker an agent may include in a command to intentionally override the broad-recursive-search guard. */
export const BROAD_RECURSE_OVERRIDE_MARKER = '# dsh-allow-broad-recurse'

/**
 * Default high-volume directory names probed on the target itself or one to two
 * levels below a recursive query's target root (matched case-insensitively,
 * plus any `target-*` sibling).
 */
export const DEFAULT_HEAVY_DIR_NAMES: readonly string[] = [
  '.git',
  'node_modules',
  '.pnpm-store',
  'Intermediate',
  'Saved',
  'DerivedDataCache',
  '_work',
  'Temp',
  'target',
  'ArtSource',
]

/** Default minimum probed entry count required before a heavy directory blocks execution. */
export const DEFAULT_HEAVY_DIR_ENTRY_THRESHOLD = 4000

/** Second-level directory markers indicating a parent folder (e.g. `Tools`) contains large build/runtime caches. */
const NESTED_HEAVY_DIR_NAMES = new Set([
  'node_modules',
  '.pnpm-store',
  'intermediate',
  'saved',
  'deriveddatacache',
  '_work',
  'target',
  '.local',
  'site-packages',
])

/** Cap on direct child directories inspected during the shallow 2nd-level probe. */
const MAX_SHALLOW_CHILDREN_TO_PROBE = 24

/** Maximum directory depth traversed during bounded volume verification. */
const MAX_PROBE_DEPTH = 6

/** Parallel directory reads per BFS wave during bounded volume verification. */
const PROBE_READDIR_CONCURRENCY = 16

/** Entry batch buffer size passed to `opendir` to minimize syscalls while still capping single huge directories. */
const PROBE_OPENDIR_BUFFER_SIZE = 256

/** Default wall-clock budget (ms) for bounded volume verification per target directory. */
const DEFAULT_PROBE_BUDGET_MS = 200

/** Cap on heavy directory names listed in the rejection diagnostic. */
const MAX_REPORTED_HEAVY_DIRS = 5

/** Commands that invoke legitimate builds, tests, or simulations rather than ad-hoc recursive file discovery. */
const LEGIT_LONG_WORK_RE = new RegExp(
  '(?:^|[;&|\\n])\\s*(?:&\\s*)?[\'"]?(?:[^\\s\'"]*[\\\\/])?'
  + '(?:simflow(?:\\.exe)?|build_project\\.ps1|build_engine\\.ps1|launch\\.cmd|vitest|pytest|ctest|cmake|ninja|msbuild|cargo)\\b',
  'i',
)

/** Structured error thrown when a pwsh command attempts an unbounded broad recursive scan without explicit override. */
export class BroadRecursiveSearchError extends HarnessError {
  override readonly code = 'BROAD_RECURSIVE_SEARCH_BLOCKED' as const

  constructor(message: string) {
    super(message, 'BROAD_RECURSIVE_SEARCH_BLOCKED')
  }
}

/** Tuning options for {@link inspectRecursiveSearchCommand}. */
export interface RecursiveGuardOptions {
  /** Directory names treated as high-volume candidates (defaults to {@link DEFAULT_HEAVY_DIR_NAMES}). */
  readonly heavyDirNames?: readonly string[]
  /** Minimum probed entry count required to confirm a heavy directory (defaults to {@link DEFAULT_HEAVY_DIR_ENTRY_THRESHOLD}). */
  readonly entryThreshold?: number
  /** Maximum milliseconds spent probing one target directory before stopping (defaults to 80 ms). */
  readonly probeBudgetMs?: number
}

/** Outcome of inspecting one PowerShell command before execution. */
export interface RecursiveSearchInspection {
  /** Whether the command was explicitly overridden with {@link BROAD_RECURSE_OVERRIDE_MARKER}. */
  readonly overridden: boolean
  /** Whether the command is a recursive file-search command that should not auto-promote to background on timeout. */
  readonly isSearch: boolean
  /** Non-empty rejection message when the command must be blocked; `undefined` when allowed. */
  readonly blockReason?: string
}

/** Replace quoted string literals (`'...'` and `"..."`) with spaces of equal length so regexes ignore data text. */
function maskQuotedLiterals(text: string): string {
  let out = ''
  let quote: '\'' | '"' | undefined
  for (const ch of text) {
    if (quote !== undefined) {
      out += ' '
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

/** Strip unquoted `#` comments and split a PowerShell script into statements on unquoted `;`, newlines, `{`, or `}`. */
function splitStatements(command: string): string[] {
  const statements: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  let inComment = false
  for (const ch of command) {
    if (inComment) {
      if (ch === '\n' || ch === '\r') {
        inComment = false
        const trimmed = current.trim()
        if (trimmed.length > 0) statements.push(trimmed)
        current = ''
      }
      continue
    }
    if (quote !== undefined) {
      current += ch
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === '#') {
      inComment = true
    } else if (ch === ';' || ch === '\n' || ch === '\r' || ch === '{' || ch === '}') {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push(trimmed)
      current = ''
    } else {
      current += ch
    }
  }
  const tail = current.trim()
  if (tail.length > 0) statements.push(tail)
  return statements
}

/** Return the portion of a statement before its first unquoted `|` pipeline separator. */
function firstPipelineStage(statement: string): string {
  let quote: '\'' | '"' | undefined
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i] as string
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
    } else if (ch === '|') {
      return statement.slice(0, i)
    }
  }
  return statement
}

/** Strip one matched outer pair of single or double quotes. */
function unquote(token: string): string {
  if (token.length >= 2 && ((token.startsWith('\'') && token.endsWith('\'')) || (token.startsWith('"') && token.endsWith('"')))) {
    return token.slice(1, -1)
  }
  return token
}

/** Expand simple `$name` references inside an extracted path token using earlier assignments in the same command. */
function expandSimpleVars(raw: string, vars: ReadonlyMap<string, string>): string {
  const trimmed = raw.trim()
  const isSingleQuoted = trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2
  const inner = unquote(trimmed)
  if (isSingleQuoted) return inner
  return inner.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name: string) => vars.get(name.toLowerCase()) ?? match)
}

/** Collect simple `$var = '...'` / `$var = "..."` assignments from the command text so `-Path $root` resolves cleanly. */
function extractSimpleVars(command: string): Map<string, string> {
  const vars = new Map<string, string>()
  const assignRe = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*('[^']*'|"[^"]*"|[^\s;|]+)/g
  for (const match of command.matchAll(assignRe)) {
    vars.set((match[1] as string).toLowerCase(), expandSimpleVars(match[2] as string, vars))
  }
  return vars
}

/** Resolve the effective working directory after any leading `Set-Location` / `cd` statement. */
function resolveEffectiveBaseDir(statements: readonly string[], workdir: string, vars: ReadonlyMap<string, string>): string {
  let base = workdir
  const cdRe = /^(?:Set-Location|cd|sl)\s+(?:-(?:Path|LiteralPath)\s+)?('[^']*'|"[^"]*"|[^\s;|]+)/i
  for (const statement of statements) {
    const match = statement.match(cdRe)
    if (match === null) continue
    const raw = match[1] as string
    if (raw.startsWith('-')) continue
    const expanded = expandSimpleVars(raw, vars)
    if (expanded.length === 0 || expanded.includes('$')) continue
    base = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
  }
  return base
}

/**
 * Split a comma-separated PowerShell path list such as `"Geo","Tools"` or
 * `(Join-Path $base 'UI'),(Join-Path $base 'Source')` while keeping parenthesized
 * subexpressions intact.
 */
function splitPathList(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  let parenDepth = 0
  for (const ch of raw) {
    if (quote !== undefined) {
      current += ch
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === '(') {
      parenDepth += 1
      current += ch
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      current += ch
    } else if (ch === ',' && parenDepth === 0) {
      const trimmed = current.trim()
      if (trimmed.length > 0) out.push(trimmed)
      current = ''
    } else {
      current += ch
    }
  }
  const tail = current.trim()
  if (tail.length > 0) out.push(tail)
  return out
}

/** Tokenize one PowerShell command segment while preserving quoted tokens and parenthesized subexpressions. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  let parenDepth = 0
  for (const ch of segment) {
    if (quote !== undefined) {
      current += ch
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === '(') {
      parenDepth += 1
      current += ch
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      current += ch
    } else if (/\s/.test(ch) && parenDepth === 0) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

/** Pattern matching a simple `(Join-Path $a 'b')` path expression. */
const JOIN_PATH_EXPR_RE = new RegExp(
  '^\\(\\s*Join-Path\\s+(?:-Path\\s+)?(\'[^\']*\'|"[^"]*"|\\$[a-z_][a-z0-9_]*|[^\\s)]+)'
  + '\\s+(?:-ChildPath\\s+)?(\'[^\']*\'|"[^"]*"|\\$[a-z_][a-z0-9_]*|[^\\s)]+)\\s*\\)$',
  'i',
)

/**
 * Resolve one raw path token or `(Join-Path ...)` subexpression. Unresolved
 * subexpressions return an empty string instead of fragmenting into parent roots.
 */
function resolveTargetExpression(raw: string, vars: ReadonlyMap<string, string>): string {
  const trimmed = raw.trim()
  const joinMatch = trimmed.match(JOIN_PATH_EXPR_RE)
  if (joinMatch !== null) {
    const parent = expandSimpleVars(joinMatch[1] as string, vars)
    const child = expandSimpleVars(joinMatch[2] as string, vars)
    if (parent.length === 0 || child.length === 0 || parent.includes('$') || child.includes('$')) return ''
    return join(parent, child)
  }
  if (trimmed.startsWith('(') || trimmed.endsWith(')')) return ''
  return expandSimpleVars(trimmed, vars)
}

/** Switches on `Get-ChildItem` that consume the following token as a non-path argument. */
const GCI_VALUE_FLAGS = new Set([
  '-filter',
  '-include',
  '-exclude',
  '-depth',
  '-attributes',
  '-erroraction',
  '-ea',
  '-errorvariable',
  '-outvariable',
  '-pipelinevariable',
])

/** Extract raw target path tokens from one `Get-ChildItem`/`gci`/`ls`/`dir` invocation. */
function extractGciTargets(segment: string): string[] {
  const tokens = tokenizeSegment(segment)
  const explicitPaths: string[] = []
  const positionalPaths: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    const lower = token.toLowerCase()
    if (lower === '-path' || lower === '-literalpath') {
      const next = tokens[i + 1]
      if (next !== undefined) {
        explicitPaths.push(...splitPathList(next))
        i += 1
      }
      continue
    }
    if (GCI_VALUE_FLAGS.has(lower)) {
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    positionalPaths.push(...splitPathList(token))
  }
  return explicitPaths.length > 0 ? explicitPaths : positionalPaths
}

/** Convert one wildcard file specification such as `modules\*.h` into its directory prefix (or `.`). */
function fileSpecToDirectory(raw: string): string {
  const unquoted = unquote(raw)
  if (!/[*?]/.test(unquoted)) return unquoted
  return dirname(unquoted)
}

/** Command-name boundary preventing PowerShell variables (`$dir`), paths (`a/dir`), or flags (`-dir`) from matching cmdlets. */
const GCI_CMD_RE = /(?<![$.\\/\-:\w])(?:Get-ChildItem|gci|ls|dir)\b/i

/** Command-name boundary for `dir` in `dir /s` checks. */
const DIR_CMD_RE = /(?<![$.\\/\-:\w])dir\b/i

/** Command-name boundary for `findstr` in `findstr /s` checks. */
const FINDSTR_CMD_RE = /(?<![$.\\/\-:\w])findstr(?:\.exe)?\b/i

/** Command-name boundary for `where /r` checks. */
const WHERE_R_CMD_RE = /(?<![$.\\/\-:\w])where(?:\.exe)?\b[^\n|;]*\/r\s+/i

/** Extract directory targets from bare `dir /s ...` and `cmd /c "dir /s ... & dir /s ..."` invocations. */
function extractDirSlashSTargets(statement: string): string[] {
  const out: string[] = []
  const unwrapped = statement.replace(/\bcmd(?:\.exe)?\s+\/c\s+('[^']*'|"[^"]*")/gi, (_m, inner: string) => unquote(inner))
  for (const part of unwrapped.split(/&+/)) {
    const maskedPart = maskQuotedLiterals(part)
    const dirMatch = maskedPart.match(DIR_CMD_RE)
    if (dirMatch === null) continue
    const tailStart = (dirMatch.index as number) + dirMatch[0].length
    if (!/(?:^|\s)\/s\b/i.test(maskedPart.slice(tailStart))) continue
    const tailRaw = part.slice(tailStart).replace(/\d*>\s*\S+/g, ' ').trim()
    const pathTokens = tokenizeSegment(tailRaw).filter(token => !token.startsWith('/') && !token.startsWith('-'))
    if (pathTokens.length === 0) {
      out.push('.')
    } else {
      for (const token of pathTokens) out.push(fileSpecToDirectory(token))
    }
  }
  return out
}

/** Extract explicit directory targets from `findstr /s ... <files>` instead of defaulting blindly to `.`. */
function extractFindstrTargets(firstStage: string, maskedStage: string): string[] {
  const match = maskedStage.match(FINDSTR_CMD_RE)
  if (match === null) return []
  const argsStart = (match.index as number) + match[0].length
  const maskedArgs = maskedStage.slice(argsStart)
  if (!/(?:^|\s)\/s\b/i.test(maskedArgs)) return []
  const tokens = tokenizeSegment(firstStage.slice(argsStart))
  const nonFlags: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    if (/^\/[a-z]/i.test(token)) {
      if (/^\/[cfgd]$/i.test(token)) i += 1
      continue
    }
    nonFlags.push(token)
  }
  const hasExplicitPattern = /(?:^|\s)\/[cg](?::|\s)/i.test(maskedArgs)
  const fileArgs = hasExplicitPattern ? nonFlags : nonFlags.slice(1)
  if (fileArgs.length === 0) return ['.']
  return fileArgs.map(fileSpecToDirectory)
}

/**
 * Check whether a command performs recursive filesystem enumeration rather than
 * a build, test, or simulation run (used to disable auto-background promotion).
 *
 * @param command - raw PowerShell command string.
 * @returns `true` when the command runs recursive file discovery.
 */
export function isRecursiveSearchCommand(command: string): boolean {
  if (LEGIT_LONG_WORK_RE.test(command)) return false
  for (const statement of splitStatements(command)) {
    const firstStage = firstPipelineStage(statement)
    const maskedStage = maskQuotedLiterals(firstStage)
    if (/(?<![$.\\/\-:\w])(?:Get-ChildItem|gci|ls|dir)\b[^\n|;]*(?:-Recurse\b|-r\b)/i.test(maskedStage)) return true
    if (extractDirSlashSTargets(statement).length > 0) return true
    if (/(?<![$.\\/\-:\w])(?:findstr(?:\.exe)?\b[^\n|;]*\/s\b|where(?:\.exe)?\b[^\n|;]*\/r\b)/i.test(maskedStage)) return true
    if (/\b(?:os\.walk\s*\(|\.rglob\s*\(|glob\.glob\s*\([^\n)]*recursive\s*=\s*True)/i.test(statement)) return true
  }
  return false
}

/** Extract unbounded recursive target tokens from all statements in `command`. */
function extractUnboundedRecursiveTargets(statements: readonly string[]): { readonly hasUnbounded: boolean; readonly targets: string[] } {
  const targets: string[] = []
  let hasUnbounded = false
  for (const statement of statements) {
    const firstStage = firstPipelineStage(statement)
    const maskedStage = maskQuotedLiterals(firstStage)
    // 1. PowerShell Get-ChildItem / gci / ls / dir -Recurse without -Depth (outside quoted data strings)
    const gciMatch = maskedStage.match(GCI_CMD_RE)
    if (gciMatch !== null) {
      const start = gciMatch.index as number
      const maskedCall = maskedStage.slice(start)
      const hasRecurse = /(?:^|\s)(?:-Recurse\b|-r\b)/i.test(maskedCall)
      const hasDepth = /(?:^|\s)-Depth\b/i.test(maskedCall)
      if (hasRecurse && !hasDepth) {
        hasUnbounded = true
        const found = extractGciTargets(firstStage.slice(start))
        targets.push(...(found.length > 0 ? found : ['.']))
      }
    }
    // 2. CMD dir /s (bare or inside cmd /c "..."), findstr /s <files>, and where /r <dir>
    const dirSlashSTargets = extractDirSlashSTargets(statement)
    if (dirSlashSTargets.length > 0) {
      hasUnbounded = true
      targets.push(...dirSlashSTargets)
    }
    const findstrTargets = extractFindstrTargets(firstStage, maskedStage)
    if (findstrTargets.length > 0) {
      hasUnbounded = true
      targets.push(...findstrTargets)
    }
    const whereMatch = maskedStage.match(WHERE_R_CMD_RE)
    if (whereMatch !== null) {
      const afterR = firstStage.slice((whereMatch.index as number) + whereMatch[0].length)
      const whereTokens = tokenizeSegment(afterR)
      if (whereTokens.length > 0) {
        hasUnbounded = true
        targets.push(whereTokens[0] as string)
      }
    }
    // 3. Python os.walk(<target>) or Path(<target>).rglob(...)
    for (const walkMatch of statement.matchAll(/\bos\.walk\s*\(\s*('[^']*'|"[^"]*"|[A-Za-z_][A-Za-z0-9_]*)/g)) {
      hasUnbounded = true
      targets.push(walkMatch[1] as string)
    }
    for (const rglobMatch of statement.matchAll(/\bPath\s*\(\s*('[^']*'|"[^"]*")\s*\)\.rglob\s*\(/g)) {
      hasUnbounded = true
      targets.push(rglobMatch[1] as string)
    }
  }
  return { hasUnbounded, targets }
}

/** Whether one directory name matches the configured heavy directory set or a `target-*` build directory. */
function isHeavyDirName(name: string, heavySet: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase()
  return heavySet.has(lower) || lower.startsWith('target-')
}

/** Read up to `maxEntries` direct entries from one directory, returning an empty list when missing or unreadable. */
async function readDirCapped(dir: string, maxEntries: number): Promise<Dirent[]> {
  let stream: Dir | undefined
  try {
    stream = await opendir(dir, { bufferSize: PROBE_OPENDIR_BUFFER_SIZE })
  } catch (_openFailed) {
    // Missing, non-directory, or unreadable paths are left for PowerShell itself to report.
    return []
  }
  const entries: Dirent[] = []
  for await (const entry of stream) {
    entries.push(entry)
    if (entries.length >= maxEntries) break
  }
  return entries
}

/** Sort priority putting build/cache trees before `.git` so huge build caches cross the threshold fastest. */
function heavyCandidatePriority(candidate: { readonly label: string }): number {
  return candidate.label.toLowerCase() === '.git' ? 1 : 0
}

/** Result of verifying that a candidate heavy target directory actually holds high volume. */
interface HeavyDirectoryProbeResult {
  readonly hits: readonly string[]
  readonly sampledEntries: number
  readonly selfOnly: boolean
}

/**
 * Probe whether `targetDir` is itself a heavy directory or contains heavy
 * 1st/2nd-level subdirectories AND actually reaches `entryThreshold` entries
 * within `probeBudgetMs` via bounded parallel BFS `opendir`. Small directories
 * that merely share a name (such as an empty plugin `Intermediate/`) return `undefined`.
 */
async function probeHeavyDirectory(
  targetDir: string,
  heavySet: ReadonlySet<string>,
  entryThreshold: number,
  probeBudgetMs: number,
): Promise<HeavyDirectoryProbeResult | undefined> {
  const targetName = basename(targetDir)
  const selfHeavy = isHeavyDirName(targetName, heavySet)
  const topEntries = await readDirCapped(targetDir, Math.max(entryThreshold, 1024))
  if (topEntries.length === 0) return undefined

  let totalCount = topEntries.length
  const candidates: Array<{ readonly label: string; readonly fullPath: string }> = []
  const subdirs: string[] = []
  for (const entry of topEntries) {
    if (entry.isDirectory()) {
      if (isHeavyDirName(entry.name, heavySet)) {
        candidates.push({ label: entry.name, fullPath: join(targetDir, entry.name) })
      } else if (!entry.name.startsWith('.')) {
        subdirs.push(entry.name)
      }
    }
  }

  if (candidates.length === 0 && !selfHeavy) {
    const shallowSubs = subdirs.slice(0, MAX_SHALLOW_CHILDREN_TO_PROBE)
    const shallowResults = await Promise.all(
      shallowSubs.map(async sub => ({ sub, entries: await readDirCapped(join(targetDir, sub), entryThreshold) })),
    )
    for (const { sub, entries } of shallowResults) {
      for (const child of entries) {
        if (!child.isDirectory()) continue
        if (isHeavyDirName(child.name, NESTED_HEAVY_DIR_NAMES)) {
          candidates.push({ label: `${sub}/${child.name}`, fullPath: join(targetDir, sub, child.name) })
        }
      }
    }
  }
  if (candidates.length === 0 && !selfHeavy) return undefined

  candidates.sort((a, b) => heavyCandidatePriority(a) - heavyCandidatePriority(b))
  const queue: Array<{ readonly dir: string; readonly depth: number; readonly label: string }> = candidates.map(
    candidate => ({ dir: candidate.fullPath, depth: 1, label: candidate.label }),
  )
  if (selfHeavy) {
    for (const sub of subdirs) {
      queue.push({ dir: join(targetDir, sub), depth: 1, label: targetName })
    }
  }

  const seenHits = new Set<string>()
  const hits: string[] = []
  const deadline = performance.now() + probeBudgetMs

  while (queue.length > 0 && totalCount < entryThreshold && performance.now() < deadline) {
    const batch = queue.splice(0, PROBE_READDIR_CONCURRENCY)
    const perDirCap = entryThreshold - totalCount
    const wave = await Promise.all(
      batch.map(async item => ({ item, entries: await readDirCapped(item.dir, perDirCap) })),
    )
    for (const { item, entries } of wave) {
      if (entries.length > 0 && !seenHits.has(item.label)) {
        seenHits.add(item.label)
        hits.push(item.label)
      }
      totalCount += entries.length
      if (item.depth < MAX_PROBE_DEPTH) {
        for (const entry of entries) {
          if (entry.isDirectory()) {
            queue.push({ dir: join(item.dir, entry.name), depth: item.depth + 1, label: item.label })
          }
        }
      }
      if (totalCount >= entryThreshold) break
    }
  }

  if (totalCount < entryThreshold) return undefined
  const reported = hits.length > 0
    ? hits.slice(0, MAX_REPORTED_HEAVY_DIRS)
    : (candidates.length > 0 ? candidates.slice(0, MAX_REPORTED_HEAVY_DIRS).map(c => c.label) : [targetName])
  const selfOnly = selfHeavy && reported.length === 1 && reported[0] === targetName
  return { hits: reported, sampledEntries: totalCount, selfOnly }
}

/** Format an actionable rejection explaining why the recursive scan was blocked and how to rewrite or override it. */
function buildBlockMessage(targetDisplay: string, detail: string): string {
  return `Blocked broad recursive search on "${targetDisplay}" (${detail}). `
    + 'Narrow the path to a specific subdirectory, add -Depth N, or use glob/grep/rg instead. '
    + `If you genuinely need this full recursive scan, add "${BROAD_RECURSE_OVERRIDE_MARKER}" to the command to override.`
}

/**
 * Inspect a PowerShell command before execution to block unbounded recursive
 * queries over drive roots or verified high-volume artifact/cache trees, while
 * allowing explicit override via {@link BROAD_RECURSE_OVERRIDE_MARKER}.
 *
 * @param command - raw PowerShell command string.
 * @param workdir - resolved working directory for relative path checks.
 * @param options - optional heavy-directory names, entry threshold, and probe budget overrides.
 * @returns whether the command is overridden, a recursive search, or blocked with a diagnostic reason.
 */
export async function inspectRecursiveSearchCommand(
  command: string,
  workdir: string,
  options: RecursiveGuardOptions = {},
): Promise<RecursiveSearchInspection> {
  if (command.toLowerCase().includes(BROAD_RECURSE_OVERRIDE_MARKER)) {
    return { overridden: true, isSearch: false }
  }
  const heavyDirNames = options.heavyDirNames ?? DEFAULT_HEAVY_DIR_NAMES
  const entryThreshold = options.entryThreshold ?? DEFAULT_HEAVY_DIR_ENTRY_THRESHOLD
  const probeBudgetMs = options.probeBudgetMs ?? DEFAULT_PROBE_BUDGET_MS
  const isSearch = isRecursiveSearchCommand(command)
  const statements = splitStatements(command)
  const { hasUnbounded, targets } = extractUnboundedRecursiveTargets(statements)
  if (!hasUnbounded) {
    return { overridden: false, isSearch }
  }
  const vars = extractSimpleVars(command)
  const baseDir = resolveEffectiveBaseDir(statements, workdir, vars)
  const heavySet = new Set(heavyDirNames.map(name => name.toLowerCase()))
  const checked = new Set<string>()

  for (const rawTarget of targets) {
    const expanded = resolveTargetExpression(rawTarget, vars)
    if (expanded.length === 0 || expanded.includes('$') || /[*?]/.test(expanded)) continue
    const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded)
    const normKey = resolved.toLowerCase()
    if (checked.has(normKey)) continue
    checked.add(normKey)

    if (parse(resolved).root.toLowerCase() === normKey) {
      return {
        overridden: false,
        isSearch,
        blockReason: buildBlockMessage(resolved, 'filesystem/drive root'),
      }
    }
    const probe = await probeHeavyDirectory(resolved, heavySet, entryThreshold, probeBudgetMs)
    if (probe !== undefined) {
      const detail = probe.selfOnly
        ? `heavy directory with >=${probe.sampledEntries} entries`
        : `contains heavy directories: ${probe.hits.join(', ')} (>=${probe.sampledEntries} entries)`
      return {
        overridden: false,
        isSearch,
        blockReason: buildBlockMessage(resolved, detail),
      }
    }
  }
  return { overridden: false, isSearch }
}
