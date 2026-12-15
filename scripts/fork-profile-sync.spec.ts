import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { resolveCompactSpec, resolveConfig, resolveTargetPolicy } from '../packages/compaction/compaction-basic/src/config.ts'
import {
  ANTIGRAVITY_COMPACTION_MODELS,
  syncProfilePatchSource,
  syncWebProfilePatch,
} from './fork-profile-sync.ts'

const REPOSITORY_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const JS_TAG = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (v: string) => v })
const SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TAG])

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'fork-profile-sync-'))
  roots.push(root)
  return root
}

describe('fork-profile-sync', () => {
  it('skips missing or empty profile patches without writing', async () => {
    const dshHome = await tempHome()
    expect(await syncWebProfilePatch({ dshHome })).toMatchObject({ changed: false, skipped: 'missing' })

    const patchPath = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
    await mkdir(dirname(patchPath), { recursive: true })
    await writeFile(patchPath, '# empty\n[]\n', 'utf8')
    expect(await syncWebProfilePatch({ dshHome })).toMatchObject({ changed: false, skipped: 'empty' })
  })

  it('migrates old bridge/256K llm-antigravity-acp and adds antigravity-only compaction policies while preserving user entries, comments, !!js, and non-agy policies', async () => {
    const sample = [
      '# user comment kept verbatim',
      '- id: llm-antigravity-acp',
      '  config:',
      '    autoPatch: true',
      '    contextWindow: 256000',
      '    engineMode: bridge',
      '    accounts:',
      '      - id: default',
      '        enabled: true',
      '    visibleModels:',
      '      - gemini-4-neon',
      '- id: preset-standard',
      '  config:',
      '    id: standard',
      '    plugins:',
      '      - id: tool-bash',
      "        disabled: !!js process.platform === 'win32'",
      '      - id: compaction',
      '        name: cordis:group',
      '        group: true',
      '        config:',
      '          - id: compaction-basic',
      "            name: '@deepseek-ai/dsh-compaction-basic'",
      '            config:',
      '              modelPolicies:',
      '                - provider: claude',
      '                  model: claude-opus-5-5',
      '                  retainTokens: 120000',
      '                - provider: antigravity',
      '                  model: gemini-4-neon',
      '                  retainTokens: 10000',
      '          - id: command-compact',
      "            name: '@deepseek-ai/dsh-command-compact'",
      '',
    ].join('\n')

    const dshHome = await tempHome()
    const patchPath = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
    await mkdir(dirname(patchPath), { recursive: true })
    await writeFile(patchPath, sample, 'utf8')

    const first = await syncWebProfilePatch({ dshHome })
    expect(first.changed).toBe(true)

    const written = await readFile(patchPath, 'utf8')
    expect(written).toContain('# user comment kept verbatim')
    expect(written).toContain("disabled: !!js process.platform === 'win32'")
    expect(written).toContain('- id: default')
    expect(written).toContain('retainTokens: 120000')

    const parsed = yaml.load(written, { schema: SCHEMA }) as Record<string, unknown>[]
    const agyRow = parsed.find(row => row['id'] === 'llm-antigravity-acp')
    expect(agyRow?.['config']).toMatchObject({
      contextWindow: 512_000,
      autoPatch: false,
      engineMode: 'native',
      visibleModels: ['gemini-4-neon'],
    })

    const rootCompact = parsed.find(row => row['id'] === 'compaction-basic')
    const resolvedRoot = resolveConfig((rootCompact?.['config'] ?? {}))
    for (const model of ANTIGRAVITY_COMPACTION_MODELS) {
      const spec = resolveCompactSpec(
        resolveTargetPolicy(resolvedRoot, { provider: 'antigravity', model }),
        512_000,
        65_536,
      )
      expect(spec.summarizationProvider).toBe('deepseek-official')
      expect(spec.summarizationModel).toBe('deepseek-flash')
      expect(spec.retainTokens).toBe(48_000)
    }

    // Verify non-antigravity policy in preset-standard stayed untouched
    const preset = parsed.find(row => row['id'] === 'preset-standard')
    const plugins = (preset?.['config'] as Record<string, unknown>)['plugins'] as Record<string, unknown>[]
    const compGroup = plugins.find(p => p['id'] === 'compaction')
    const compBasic = (compGroup?.['config'] as Record<string, unknown>[]).find(p => p['id'] === 'compaction-basic')
    const resolvedPreset = resolveConfig((compBasic?.['config'] ?? {}))
    const claudeSpec = resolveCompactSpec(
      resolveTargetPolicy(resolvedPreset, { provider: 'claude', model: 'claude-opus-5-5' }),
      1_000_000,
      128_000,
    )
    expect(claudeSpec.summarizationProvider).toBe('')
    expect(claudeSpec.retainTokens).toBe(120_000)

    // Strict idempotency: second run writes nothing and leaves mtime untouched
    const mtimeBefore = (await stat(patchPath)).mtimeMs
    const second = await syncWebProfilePatch({ dshHome })
    expect(second.changed).toBe(false)
    expect(second.updatedSections).toEqual([])
    expect((await stat(patchPath)).mtimeMs).toBe(mtimeBefore)
  })

  it('adds missing llm-antigravity-acp and root compaction-basic entries to minimal profiles', () => {
    const { text, updatedSections } = syncProfilePatchSource('- id: ui-theme\n  config:\n    preference: dark\n')
    expect(updatedSections).toContain('llm-antigravity-acp(added)')
    expect(updatedSections).toContain('compaction-basic(root-added)')
    expect(syncProfilePatchSource(text).text).toBe(text)
  })

  it('keeps fork-runtime/web/portable-profile.patch.yml already synchronized', async () => {
    const template = await readFile(join(REPOSITORY_ROOT, 'fork-runtime', 'web', 'portable-profile.patch.yml'), 'utf8')
    const { text, updatedSections } = syncProfilePatchSource(template)
    expect(updatedSections).toEqual([])
    expect(text).toBe(template)
  })
})
