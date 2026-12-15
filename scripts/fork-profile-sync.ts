/**
 * Idempotently synchronize fork-owned Antigravity ACP and compaction policy
 * settings in an existing Web profile patch (`profiles/web/cordis.patch.yml`).
 *
 * Unlike `fork-profile-seed.ts` (which only copies the full template into an
 * unedited profile), this helper updates existing teammate profiles in place
 * while preserving every user-owned entry, account credential reference,
 * comment, `!!js` expression, and non-Antigravity compaction policy.
 *
 * @module scripts/fork-profile-sync
 */
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { resolveConfig } from '../packages/compaction/compaction-basic/src/config.ts'
import { isEmptyProfilePatch } from './fork-profile-seed.ts'

const REPOSITORY_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** Antigravity models managed by the team's compaction policy override. */
export const ANTIGRAVITY_COMPACTION_MODELS = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
] as const

/** Required scalar fields under `llm-antigravity-acp.config`. */
export const ANTIGRAVITY_REQUIRED_CONFIG = {
  contextWindow: 512_000,
  autoPatch: false,
  engineMode: 'native',
} as const

/** Shared compaction override applied exclusively to `provider: antigravity` models. */
export const ANTIGRAVITY_COMPACTION_OVERRIDE = {
  summarizationProvider: 'deepseek-official',
  summarizationModel: 'deepseek-flash',
  retainTokens: 48_000,
} as const

/** Options for {@link syncWebProfilePatch}. */
export interface SyncProfileOptions {
  /** Harness home directory containing `profiles/web/cordis.patch.yml`. */
  readonly dshHome: string
}

/** Result returned by {@link syncWebProfilePatch}. */
export interface SyncProfileResult {
  /** Absolute path to the inspected profile patch file. */
  readonly patchPath: string
  /** Whether the file was modified on disk. */
  readonly changed: boolean
  /** Reason when no edit was attempted, if skipped. */
  readonly skipped?: 'missing' | 'empty'
  /** Summary of synchronized sections. */
  readonly updatedSections: readonly string[]
}

const JS_TAG = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (value: string) => value,
})
const PATCH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TAG])

function indentOf(line: string): number {
  let count = 0
  while (count < line.length && line[count] === ' ') count += 1
  return count
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#')
}

/** Find the exclusive end line index of a YAML list item starting at `startIdx` with `baseIndent`. */
function findListItemEnd(lines: readonly string[], startIdx: number, baseIndent: number): number {
  let end = startIdx + 1
  while (end < lines.length) {
    const line = lines[end] ?? ''
    if (!isBlankOrComment(line)) {
      const ind = indentOf(line)
      if (ind < baseIndent) break
      if (ind === baseIndent && line.slice(ind).startsWith('- ')) break
    }
    end += 1
  }
  while (end > startIdx + 1 && isBlankOrComment(lines[end - 1] ?? '')) end -= 1
  return end
}

/** Find the exclusive end line index of a YAML mapping property starting at `propIdx` with `propIndent`. */
function findMappingPropertyEnd(lines: readonly string[], propIdx: number, propIndent: number, limit: number): number {
  let end = propIdx + 1
  while (end < limit) {
    const line = lines[end] ?? ''
    if (!isBlankOrComment(line) && indentOf(line) <= propIndent) break
    end += 1
  }
  while (end > propIdx + 1 && isBlankOrComment(lines[end - 1] ?? '')) end -= 1
  return end
}

function findDirectChildKey(
  lines: readonly string[],
  start: number,
  end: number,
  childIndent: number,
  key: string,
): number {
  const prefix = `${' '.repeat(childIndent)}${key}:`
  for (let i = start; i < end; i++) {
    const line = lines[i] ?? ''
    if (line.startsWith(prefix)) {
      const after = line[prefix.length]
      if (after === undefined || after === ' ' || after === '\t') return i
    }
  }
  return -1
}

function renderAntigravityPolicyLines(itemIndent: number): string[] {
  const pad = ' '.repeat(itemIndent)
  const prop = ' '.repeat(itemIndent + 2)
  const out: string[] = []
  for (const model of ANTIGRAVITY_COMPACTION_MODELS) {
    out.push(`${pad}- provider: antigravity`)
    out.push(`${prop}model: ${model}`)
    out.push(`${prop}summarizationProvider: ${ANTIGRAVITY_COMPACTION_OVERRIDE.summarizationProvider}`)
    out.push(`${prop}summarizationModel: ${ANTIGRAVITY_COMPACTION_OVERRIDE.summarizationModel}`)
    out.push(`${prop}retainTokens: ${String(ANTIGRAVITY_COMPACTION_OVERRIDE.retainTokens)}`)
  }
  return out
}

function isExpectedAntigravityPolicy(entry: Record<string, unknown>, model: string): boolean {
  return entry['provider'] === 'antigravity'
    && entry['model'] === model
    && entry['summarizationProvider'] === ANTIGRAVITY_COMPACTION_OVERRIDE.summarizationProvider
    && entry['summarizationModel'] === ANTIGRAVITY_COMPACTION_OVERRIDE.summarizationModel
    && entry['retainTokens'] === ANTIGRAVITY_COMPACTION_OVERRIDE.retainTokens
    && entry['retainRatio'] === undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseYamlFragment(text: string): unknown {
  return yaml.load(text, { schema: PATCH_YAML_SCHEMA })
}

function syncAntigravityPluginEntry(lines: string[], updatedSections: string[]): string[] {
  let itemStart = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^- id:\s*['"]?llm-antigravity-acp['"]?\s*$/.test(line)) {
      itemStart = i
      break
    }
  }

  if (itemStart === -1) {
    const appended = [
      ...lines,
      ...(lines.length > 0 && (lines[lines.length - 1] ?? '').trim() !== '' ? [''] : []),
      '# 与官方订阅 512K 有效上限对齐并保持原生 native 模式（避免 1.5.17+ 自定义 Agent 4x 配额消耗）。',
      '- id: llm-antigravity-acp',
      '  config:',
      `    contextWindow: ${String(ANTIGRAVITY_REQUIRED_CONFIG.contextWindow)}`,
      `    autoPatch: ${String(ANTIGRAVITY_REQUIRED_CONFIG.autoPatch)}`,
      `    engineMode: ${ANTIGRAVITY_REQUIRED_CONFIG.engineMode}`,
    ]
    updatedSections.push('llm-antigravity-acp(added)')
    return appended
  }

  const itemEnd = findListItemEnd(lines, itemStart, 0)
  const configIdx = findDirectChildKey(lines, itemStart + 1, itemEnd, 2, 'config')
  const requiredEntries: readonly [string, string][] = [
    ['contextWindow', String(ANTIGRAVITY_REQUIRED_CONFIG.contextWindow)],
    ['autoPatch', String(ANTIGRAVITY_REQUIRED_CONFIG.autoPatch)],
    ['engineMode', ANTIGRAVITY_REQUIRED_CONFIG.engineMode],
  ]

  if (configIdx === -1) {
    const insertLines = [
      '  config:',
      ...requiredEntries.map(([k, v]) => `    ${k}: ${v}`),
    ]
    const next = [...lines.slice(0, itemEnd), ...insertLines, ...lines.slice(itemEnd)]
    updatedSections.push('llm-antigravity-acp(config)')
    return next
  }

  const configEnd = findMappingPropertyEnd(lines, configIdx, 2, itemEnd)
  const childIndent = 4
  const result = [...lines]
  let changed = false
  const missingLines: string[] = []

  for (const [key, desired] of requiredEntries) {
    const keyIdx = findDirectChildKey(result, configIdx + 1, configEnd, childIndent, key)
    const desiredLine = `${' '.repeat(childIndent)}${key}: ${desired}`
    if (keyIdx !== -1) {
      const existingRaw = (result[keyIdx] ?? '').trim()
      const normalized = existingRaw.replace(/['"]/g, '')
      if (normalized !== `${key}: ${desired}`) {
        result[keyIdx] = desiredLine
        changed = true
      }
    } else {
      missingLines.push(desiredLine)
    }
  }

  if (missingLines.length > 0) {
    result.splice(configEnd, 0, ...missingLines)
    changed = true
  }

  if (changed) updatedSections.push('llm-antigravity-acp')
  return result
}

function syncSingleCompactionBlock(
  lines: string[],
  itemStart: number,
  baseIndent: number,
  label: string,
  updatedSections: string[],
): string[] {
  const itemEnd = findListItemEnd(lines, itemStart, baseIndent)
  const propIndent = baseIndent + 2
  const configIdx = findDirectChildKey(lines, itemStart + 1, itemEnd, propIndent, 'config')

  if (configIdx === -1) {
    const insertLines = [
      `${' '.repeat(propIndent)}config:`,
      `${' '.repeat(propIndent + 2)}modelPolicies:`,
      ...renderAntigravityPolicyLines(propIndent + 4),
    ]
    updatedSections.push(label)
    return [...lines.slice(0, itemEnd), ...insertLines, ...lines.slice(itemEnd)]
  }

  const configEnd = findMappingPropertyEnd(lines, configIdx, propIndent, itemEnd)
  const childIndent = propIndent + 2
  const policiesIdx = findDirectChildKey(lines, configIdx + 1, configEnd, childIndent, 'modelPolicies')

  if (policiesIdx === -1) {
    const insertLines = [
      `${' '.repeat(childIndent)}modelPolicies:`,
      ...renderAntigravityPolicyLines(childIndent + 2),
    ]
    updatedSections.push(label)
    return [...lines.slice(0, configEnd), ...insertLines, ...lines.slice(configEnd)]
  }

  const policiesEnd = findMappingPropertyEnd(lines, policiesIdx, childIndent, configEnd)
  // Parse existing modelPolicies list to inspect current antigravity entries and preserve non-antigravity items verbatim.
  const policiesText = lines.slice(policiesIdx, policiesEnd).join('\n')
  const parsedObj = parseYamlFragment(policiesText)
  const parsedList: unknown[] = isRecord(parsedObj) && Array.isArray(parsedObj['modelPolicies'])
    ? (parsedObj['modelPolicies'] as unknown[])
    : []

  const agyEntries = parsedList.filter(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry['provider'] === 'antigravity',
  )
  const allMatch = agyEntries.length === ANTIGRAVITY_COMPACTION_MODELS.length
    && ANTIGRAVITY_COMPACTION_MODELS.every(model =>
      agyEntries.some(entry => isExpectedAntigravityPolicy(entry, model)))

  if (allMatch) return lines

  // Locate list item indentation inside modelPolicies:
  let listItemIndent = childIndent + 2
  for (let i = policiesIdx + 1; i < policiesEnd; i++) {
    const line = lines[i] ?? ''
    if (!isBlankOrComment(line)) {
      const ind = indentOf(line)
      if (line.slice(ind).startsWith('- ')) {
        listItemIndent = ind
        break
      }
    }
  }

  // Keep every non-antigravity raw YAML block verbatim, drop old antigravity items, and append managed antigravity items.
  const preservedItemBlocks: string[] = []
  let cursor = policiesIdx + 1
  while (cursor < policiesEnd) {
    const line = lines[cursor] ?? ''
    if (isBlankOrComment(line)) {
      cursor += 1
      continue
    }
    const ind = indentOf(line)
    if (ind === listItemIndent && line.slice(ind).startsWith('- ')) {
      const subEnd = findListItemEnd(lines, cursor, listItemIndent)
      const slice = lines.slice(cursor, subEnd)
      const parsedItem = parseYamlFragment(slice.join('\n'))
      const first: unknown = Array.isArray(parsedItem) ? (parsedItem as unknown[])[0] : undefined
      const isAgy = isRecord(first) && first['provider'] === 'antigravity'
      if (!isAgy) preservedItemBlocks.push(...slice)
      cursor = subEnd
    } else {
      preservedItemBlocks.push(line)
      cursor += 1
    }
  }

  const replacement = [
    `${' '.repeat(childIndent)}modelPolicies:`,
    ...preservedItemBlocks,
    ...renderAntigravityPolicyLines(listItemIndent),
  ]
  updatedSections.push(label)
  return [...lines.slice(0, policiesIdx), ...replacement, ...lines.slice(policiesEnd)]
}

function syncAllCompactionEntries(lines: string[], updatedSections: string[]): string[] {
  // Collect all compaction-basic occurrences bottom-up so index shifts never invalidate earlier offsets.
  const matches: { index: number; indent: number }[] = []
  let hasRootCompaction = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const match = /^(\s*)- id:\s*['"]?compaction-basic['"]?\s*$/.exec(line)
    if (match !== null) {
      const indent = (match[1] ?? '').length
      matches.push({ index: i, indent })
      if (indent === 0) hasRootCompaction = true
    }
  }

  let current = lines
  for (const entry of matches.toReversed()) {
    const label = entry.indent === 0 ? 'compaction-basic(root)' : `compaction-basic(preset@${String(entry.index + 1)})`
    current = syncSingleCompactionBlock(current, entry.index, entry.indent, label, updatedSections)
  }

  if (!hasRootCompaction) {
    current = [
      ...current,
      ...(current.length > 0 && (current[current.length - 1] ?? '').trim() !== '' ? [''] : []),
      '# 仅针对 antigravity (agy) 模型定向生效，零影响其他模型与渠道：',
      '# 压缩摘要独立路由到 deepseek-flash（1M 窗口直连，免 antigravity-acp 多块冷重放与旗舰配额损耗），',
      '# 保留尾部固定为 48000 tokens，避免 512K 窗口压缩后“半满起跑”高频重压。',
      '- id: compaction-basic',
      '  config:',
      '    modelPolicies:',
      ...renderAntigravityPolicyLines(6),
    ]
    updatedSections.push('compaction-basic(root-added)')
  }

  return current
}

function validateSyncedPatch(text: string): void {
  const parsed = parseYamlFragment(text)
  if (!Array.isArray(parsed)) {
    throw new Error('fork-profile-sync: resulting cordis.patch.yml is not a top-level YAML list')
  }

  let foundAgy = false
  let validatedCompactionCount = 0

  for (const row of parsed) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const rec = row as Record<string, unknown>
    if (rec['id'] === 'llm-antigravity-acp') {
      const cfg = rec['config'] as Record<string, unknown> | undefined
      if (
        cfg?.['contextWindow'] !== ANTIGRAVITY_REQUIRED_CONFIG.contextWindow
        || cfg['autoPatch'] !== ANTIGRAVITY_REQUIRED_CONFIG.autoPatch
        || cfg['engineMode'] !== ANTIGRAVITY_REQUIRED_CONFIG.engineMode
      ) {
        throw new Error('fork-profile-sync: llm-antigravity-acp config failed post-sync verification')
      }
      foundAgy = true
    }
    if (rec['id'] === 'compaction-basic') {
      resolveConfig((rec['config'] ?? {}))
      validatedCompactionCount += 1
    }
    const id = rec['id']
    const cfg = rec['config'] as Record<string, unknown> | undefined
    if (typeof id === 'string' && id.startsWith('preset-') && Array.isArray(cfg?.['plugins'])) {
      for (const plugin of cfg['plugins'] as unknown[]) {
        if (plugin === null || typeof plugin !== 'object' || Array.isArray(plugin)) continue
        const pRec = plugin as Record<string, unknown>
        if (pRec['id'] === 'compaction' && Array.isArray(pRec['config'])) {
          for (const sub of pRec['config'] as unknown[]) {
            if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) continue
            const subRec = sub as Record<string, unknown>
            if (subRec['id'] === 'compaction-basic') {
              resolveConfig(subRec['config'] ?? {})
              validatedCompactionCount += 1
            }
          }
        }
      }
    }
  }

  if (!foundAgy) throw new Error('fork-profile-sync: llm-antigravity-acp missing after sync')
  if (validatedCompactionCount === 0) throw new Error('fork-profile-sync: compaction-basic missing after sync')
}

/**
 * Compute synchronized `cordis.patch.yml` text without touching disk.
 * @param source - current raw YAML text of `cordis.patch.yml`.
 * @returns updated YAML text and list of modified sections.
 */
export function syncProfilePatchSource(source: string): { readonly text: string; readonly updatedSections: readonly string[] } {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = source.endsWith('\n')
  const rawLines = source.split(/\r?\n/)
  if (hadTrailingNewline && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const updatedSections: string[] = []
  let lines = syncAntigravityPluginEntry(rawLines, updatedSections)
  lines = syncAllCompactionEntries(lines, updatedSections)

  const text = lines.join(eol) + (hadTrailingNewline || updatedSections.length > 0 ? eol : '')
  if (text !== source) validateSyncedPatch(text)
  return { text, updatedSections }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch (error) {
    // Missing profile patch is expected before first seed; other stat failures surface below.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Synchronize `profiles/web/cordis.patch.yml` under `dshHome` in place.
 * Preserves all user-owned entries and writes atomically only when changes are needed.
 * @param options - target harness home.
 * @returns sync outcome describing whether disk was modified.
 */
export async function syncWebProfilePatch(options: SyncProfileOptions): Promise<SyncProfileResult> {
  const patchPath = join(options.dshHome, 'profiles', 'web', 'cordis.patch.yml')
  if (!(await fileExists(patchPath))) {
    return { patchPath, changed: false, skipped: 'missing', updatedSections: [] }
  }
  const source = await readFile(patchPath, 'utf8')
  if (isEmptyProfilePatch(source)) {
    return { patchPath, changed: false, skipped: 'empty', updatedSections: [] }
  }

  const { text, updatedSections } = syncProfilePatchSource(source)
  if (text === source) {
    return { patchPath, changed: false, updatedSections: [] }
  }

  const tmpPath = `${patchPath}.sync-${String(process.pid)}.tmp`
  try {
    await writeFile(tmpPath, text, 'utf8')
    await rename(tmpPath, patchPath)
  } catch (error) {
    await rm(tmpPath, { force: true })
    throw error
  }
  return { patchPath, changed: true, updatedSections }
}

async function main(): Promise<void> {
  const dshHome = process.env['DSH_HOME'] && process.env['DSH_HOME'].trim() !== ''
    ? resolve(process.env['DSH_HOME'])
    : join(dirname(REPOSITORY_ROOT), 'deepseek-harness-data')
  const result = await syncWebProfilePatch({ dshHome })
  if (result.skipped !== undefined) {
    console.log(`fork-profile-sync: skipped (${result.skipped}) for ${result.patchPath}`)
    return
  }
  if (!result.changed) {
    console.log(`fork-profile-sync: already up to date (${result.patchPath})`)
    return
  }
  console.log(`fork-profile-sync: synchronized [${result.updatedSections.join(', ')}] in ${result.patchPath}`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
