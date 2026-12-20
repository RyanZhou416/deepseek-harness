/**
 * Pre-execution guard that blocks unbounded recursive filesystem queries
 * targeting drive roots or directories containing heavy artifact/cache trees,
 * while allowing explicit agent override via {@link BROAD_RECURSE_OVERRIDE_MARKER}
 * and preventing search commands from silently promoting into background jobs.
 *
 * @module @deepseek-ai/dsh-tool-pwsh/recursive-guard
 */

import { readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Comment marker an agent may include in a command to intentionally override the broad-recursive-search guard. */
export const BROAD_RECURSE_OVERRIDE_MARKER = '# dsh-allow-broad-recurse'

/**
 * Default high-volume directory names probed one to two levels below a recursive
 * query's target root (matched case-insensitively, plus any `target-*` sibling).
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

/** Outcome of inspecting one PowerShell command before execution. */
export interface RecursiveSearchInspection {
  /** Whether the command was explicitly overridden with {@link BROAD_RECURSE_OVERRIDE_MARKER}. */
  readonly overridden: boolean
  /** Whether the command is a recursive file-search command that should not auto-promote to background on timeout. */
  readonly isSearch: boolean
  /** Non-empty rejection message when the command must be blocked; `undefined` when allowed. */
  readonly blockReason?: string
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
function resolveEffectiveBaseDir(command: string, workdir: string, vars: ReadonlyMap<string, string>): string {
  let base = workdir
  const cdRe = /(?:^|[;\n])\s*(?:Set-Location|cd|sl)\s+(?:-(?:Path|LiteralPath)\s+)?('[^']*'|"[^"]*"|[^\s;|]+)/gi
  for (const match of command.matchAll(cdRe)) {
    const raw = match[1] as string
    if (raw.startsWith('-')) continue
    const expanded = expandSimpleVars(raw, vars)
    if (expanded.length === 0 || expanded.includes('$')) continue
    base = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
  }
  return base
}

/** Split a comma-separated PowerShell path list such as `"Geo","Tools","Data"` into individual raw path tokens. */
function splitPathList(raw: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  for (const ch of raw) {
    if (quote !== undefined) {
      current += ch
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === ',') {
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

/** Tokenize one PowerShell command segment (up to `|` or `;`) while preserving quoted tokens and comma-lists. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  for (const ch of segment) {
    if (quote !== undefined) {
      current += ch
      if (ch === quote) quote = undefined
    } else if (ch === '\'' || ch === '"') {
      quote = ch
      current += ch
    } else if (/\s/.test(ch)) {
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

/**
 * Check whether a command performs recursive filesystem enumeration rather than
 * a build, test, or simulation run (used to disable auto-background promotion).
 *
 * @param command - raw PowerShell command string.
 * @returns `true` when the command runs recursive file discovery.
 */
export function isRecursiveSearchCommand(command: string): boolean {
  if (LEGIT_LONG_WORK_RE.test(command)) return false
  if (/\b(?:Get-ChildItem|gci|ls|dir)\b[^\n|;]*(?:-Recurse\b|-r\b|\/s\b)/i.test(command)) return true
  if (/\b(?:findstr\b[^\n|;]*\/s\b|where(?:\.exe)?\b[^\n|;]*\/r\b)/i.test(command)) return true
  if (/\b(?:os\.walk\s*\(|\.rglob\s*\(|glob\.glob\s*\([^\n)]*recursive\s*=\s*True)/i.test(command)) return true
  return false
}

/** Extract unbounded recursive target tokens from all statements in `command`. */
function extractUnboundedRecursiveTargets(command: string): { readonly hasUnbounded: boolean; readonly targets: string[] } {
  const targets: string[] = []
  let hasUnbounded = false
  const statements = command.split(/[\r\n;]+/)
  for (const statement of statements) {
    const pipeAt = statement.indexOf('|')
    const firstStage = pipeAt === -1 ? statement : statement.slice(0, pipeAt)
    // 1. PowerShell Get-ChildItem / gci / ls / dir -Recurse without -Depth
    const gciMatch = firstStage.match(/\b(?:Get-ChildItem|gci|ls|dir)\b.*$/i)
    if (gciMatch !== null) {
      const callText = gciMatch[0]
      const hasRecurse = /(?:^|\s)(?:-Recurse\b|-r\b|\/s\b)/i.test(callText)
      const hasDepth = /(?:^|\s)-Depth\b/i.test(callText)
      if (hasRecurse && !hasDepth) {
        hasUnbounded = true
        const found = extractGciTargets(callText)
        targets.push(...(found.length > 0 ? found : ['.']))
      }
    }
    // 2. CMD findstr /s or where /r <dir>
    if (/\bfindstr\b[^\n|;]*\/s\b/i.test(firstStage)) {
      hasUnbounded = true
      targets.push('.')
    }
    const whereMatch = firstStage.match(/\bwhere(?:\.exe)?\b[^\n|;]*\/r\s+('[^']*'|"[^"]*"|[^\s|;]+)/i)
    if (whereMatch !== null) {
      hasUnbounded = true
      targets.push(whereMatch[1] as string)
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

/** Non-recursive `readdir` returning an empty list when the directory is missing or unreadable. */
async function readDirEntries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (_readFailed) {
    // Missing, non-directory, or unreadable paths are left for PowerShell itself to report.
    return []
  }
}

/**
 * Shallowly probe up to two directory levels under `targetDir` (names only, no
 * recursive traversal) for known high-volume artifact/cache directories.
 */
async function findHeavySubdirectories(targetDir: string, heavySet: ReadonlySet<string>): Promise<string[]> {
  const entries = await readDirEntries(targetDir)
  if (entries.length === 0) return []
  const hits: string[] = []
  const subdirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (isHeavyDirName(entry.name, heavySet)) {
      hits.push(entry.name)
      if (hits.length >= MAX_REPORTED_HEAVY_DIRS) return hits
    } else if (!entry.name.startsWith('.')) {
      subdirs.push(entry.name)
    }
  }
  if (hits.length > 0) return hits
  for (const sub of subdirs.slice(0, MAX_SHALLOW_CHILDREN_TO_PROBE)) {
    const childEntries = await readDirEntries(join(targetDir, sub))
    for (const child of childEntries) {
      if (!child.isDirectory()) continue
      const lower = child.name.toLowerCase()
      if (NESTED_HEAVY_DIR_NAMES.has(lower) || lower.startsWith('target-')) {
        hits.push(`${sub}/${child.name}`)
        if (hits.length >= MAX_REPORTED_HEAVY_DIRS) return hits
      }
    }
  }
  return hits
}

/** Format an actionable rejection explaining why the recursive scan was blocked and how to rewrite or override it. */
function buildBlockMessage(targetDisplay: string, detail: string): string {
  return `Blocked broad recursive search on "${targetDisplay}" (${detail}). `
    + 'Narrow the path to a specific subdirectory, add -Depth N, or use glob/grep/rg instead. '
    + `If you genuinely need this full recursive scan, add "${BROAD_RECURSE_OVERRIDE_MARKER}" to the command to override.`
}

/**
 * Inspect a PowerShell command before execution to block unbounded recursive
 * queries over drive roots or directories containing heavy artifact/cache
 * subtrees, while allowing explicit override via {@link BROAD_RECURSE_OVERRIDE_MARKER}.
 *
 * @param command - raw PowerShell command string.
 * @param workdir - resolved working directory for relative path checks.
 * @param heavyDirNames - directory names treated as heavy trees.
 * @returns whether the command is overridden, a recursive search, or blocked with a diagnostic reason.
 */
export async function inspectRecursiveSearchCommand(
  command: string,
  workdir: string,
  heavyDirNames: readonly string[] = DEFAULT_HEAVY_DIR_NAMES,
): Promise<RecursiveSearchInspection> {
  if (command.toLowerCase().includes(BROAD_RECURSE_OVERRIDE_MARKER)) {
    return { overridden: true, isSearch: false }
  }
  const isSearch = isRecursiveSearchCommand(command)
  const { hasUnbounded, targets } = extractUnboundedRecursiveTargets(command)
  if (!hasUnbounded) {
    return { overridden: false, isSearch }
  }
  const vars = extractSimpleVars(command)
  const baseDir = resolveEffectiveBaseDir(command, workdir, vars)
  const heavySet = new Set(heavyDirNames.map(name => name.toLowerCase()))
  const checked = new Set<string>()

  for (const rawTarget of targets) {
    const expanded = expandSimpleVars(rawTarget, vars)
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
    const heavyHits = await findHeavySubdirectories(resolved, heavySet)
    if (heavyHits.length > 0) {
      return {
        overridden: false,
        isSearch,
        blockReason: buildBlockMessage(resolved, `contains heavy directories: ${heavyHits.join(', ')}`),
      }
    }
  }
  return { overridden: false, isSearch }
}
