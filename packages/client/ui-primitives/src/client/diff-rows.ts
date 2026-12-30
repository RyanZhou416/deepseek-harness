/** Pure Myers diff-row computation shared between DiffBlock and the client code/diff Web Worker. */
import { structuredPatch } from 'diff'

/** One edit hunk passed into {@link DiffBlock}. */
export interface DiffHunk {
  /** File path shown as a header above its hunks. */
  path: string
  /** Prior content including context, or `null` when no prior content is available. */
  oldText: string | null
  /** Inserted text; empty for full deletion. */
  newText: string
}

/** One flattened diff display row. */
export interface DiffRow {
  kind: 'path' | 'del' | 'add' | 'context' | 'gap'
  text: string
}

/** Bound edit-graph search; one replacement consumes two edits. */
export const MAX_DIFF_EDIT_LENGTH = 256

/**
 * Split a side's text into its content lines. Empty text is zero lines, and a
 * single trailing newline is a line terminator rather than an extra empty line.
 * @param text - the removed or added side's text.
 * @returns the content lines, without the terminating newline.
 */
export function contentLines(text: string): string[] {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n')
}

/**
 * Derive exact local patches or a whole-fragment replacement when search exceeds the limit.
 * @param diff - one edit hunk containing old and new file fragments.
 * @returns list of patch hunks with +/-/space-prefixed lines.
 */
export function localHunks(diff: DiffHunk): { lines: string[] }[] {
  const oldLines = contentLines(diff.oldText ?? '')
  const newLines = contentLines(diff.newText)
  const normalize = (lines: string[]): string => lines.map(line => `${line}\n`).join('')
  return structuredPatch('', '', normalize(oldLines), normalize(newLines),
    undefined, undefined, { context: 3, maxEditLength: MAX_DIFF_EDIT_LENGTH })?.hunks
    ?? [{ lines: [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)] }]
}

/**
 * Count displayed additions and deletions. Exact patches exclude shared context;
 * comparisons exceeding the edit limit count both complete fragments as replaced.
 * Text follows {@link contentLines}'s terminator rule.
 * @param diffs - the hunks to count.
 * @returns the +/- totals for tool summaries.
 */
export function diffTotals(diffs: DiffHunk[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const diff of diffs) {
    for (const hunk of localHunks(diff)) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) added++
        if (line.startsWith('-')) removed++
      }
    }
  }
  return { added, removed }
}

/**
 * Flatten local patches into rows.
 * A path header opens each new file. A `⋯` gap separates consecutive same-file
 * fragments and distant patches within a fragment.
 * @param diffs - the hunks to render.
 * @returns the body rows.
 */
export function buildDiffRows(diffs: DiffHunk[]): DiffRow[] {
  const rows: DiffRow[] = []
  let prevPath: string | undefined
  for (const diff of diffs) {
    if (diff.path !== prevPath) rows.push({ kind: 'path', text: diff.path })
    else rows.push({ kind: 'gap', text: '⋯' })
    prevPath = diff.path
    for (const [index, hunk] of localHunks(diff).entries()) {
      if (index > 0) rows.push({ kind: 'gap', text: '⋯' })
      for (const line of hunk.lines) {
        const kind = line.startsWith('-') ? 'del' : line.startsWith('+') ? 'add' : 'context'
        rows.push({ kind, text: line.slice(1) })
      }
    }
  }
  return rows
}

/**
 * Fast O(N) un-diffed fallback rows shown briefly while a large diff computes
 * in the background Web Worker.
 * @param diffs - the hunks being computed.
 * @returns lightweight path/del/add rows without running Myers search.
 */
export function buildFallbackDiffRows(diffs: DiffHunk[]): DiffRow[] {
  const rows: DiffRow[] = []
  let prevPath: string | undefined
  for (const diff of diffs) {
    if (diff.path !== prevPath) rows.push({ kind: 'path', text: diff.path })
    else rows.push({ kind: 'gap', text: '⋯' })
    prevPath = diff.path
    for (const line of contentLines(diff.oldText ?? '')) rows.push({ kind: 'del', text: line })
    for (const line of contentLines(diff.newText)) rows.push({ kind: 'add', text: line })
  }
  return rows
}
