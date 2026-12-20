import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BROAD_RECURSE_OVERRIDE_MARKER,
  BroadRecursiveSearchError,
  inspectRecursiveSearchCommand,
  isRecursiveSearchCommand,
} from '../src/recursive-guard.ts'

const tempDirs: string[] = []

async function makeTree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-recurse-guard-'))
  tempDirs.push(root)
  await mkdir(join(root, 'SimCore', '_work'), { recursive: true })
  await mkdir(join(root, 'SimCore', 'Temp'), { recursive: true })
  await mkdir(join(root, 'SimCore', 'modules', 'k_domains'), { recursive: true })
  await mkdir(join(root, 'Tools', 'SimFlow', 'target-io'), { recursive: true })
  await mkdir(join(root, 'Tools', 'StrategicDibian', '.local'), { recursive: true })
  await mkdir(join(root, 'Source', 'UI'), { recursive: true })
  await writeFile(join(root, 'Source', 'UI', 'Panel.h'), '// header\n')
  return root
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    await rm(dir, { recursive: true, force: true })
  }
})

describe('pwsh broad recursive search guard', () => {
  it('blocks unbounded Get-ChildItem -Recurse on directories containing direct or 2nd-level heavy subtrees', async () => {
    const root = await makeTree()

    // Direct heavy subdirectories (_work, Temp) inside SimCore.
    const simCore = await inspectRecursiveSearchCommand('Get-ChildItem -Path SimCore -Recurse -Include *.h,*.cpp', root)
    expect(simCore.blockReason).toContain('Blocked broad recursive search')
    expect(simCore.blockReason).toContain('_work')
    expect(simCore.blockReason).toContain(BROAD_RECURSE_OVERRIDE_MARKER)
    expect(simCore.isSearch).toBe(true)

    // Variable expansion matching the real 19.5h incident ($root='...'; Get-ChildItem -LiteralPath $root -Recurse).
    const viaVar = await inspectRecursiveSearchCommand(
      `$root = '${join(root, 'SimCore')}'; Get-ChildItem -LiteralPath $root -Recurse -Include '*.cpp','*.h'`,
      root,
    )
    expect(viaVar.blockReason).toContain('_work')

    // 2nd-level heavy subdirectories (Tools/SimFlow/target-io, Tools/StrategicDibian/.local).
    const tools = await inspectRecursiveSearchCommand('Get-ChildItem -Path "Source","Tools" -Recurse -Filter *.rs', root)
    expect(tools.blockReason).toContain('SimFlow/target-io')

    // Omitted path defaults to workdir (after cd).
    const viaCd = await inspectRecursiveSearchCommand('Set-Location SimCore; Get-ChildItem -Recurse -File', root)
    expect(viaCd.blockReason).toContain('_work')

    // Python os.walk and Path.rglob over heavy directory are also blocked.
    const pyWalk = await inspectRecursiveSearchCommand('python -c "import os; list(os.walk(\'SimCore\'))"', root)
    expect(pyWalk.blockReason).toContain('_work')
    const pyRglob = await inspectRecursiveSearchCommand('python -c "from pathlib import Path; list(Path(\'Tools\').rglob(\'*.md\'))"', root)
    expect(pyRglob.blockReason).toContain('SimFlow/target-io')

    // CMD findstr /s and where /r over heavy directory.
    const findstr = await inspectRecursiveSearchCommand('cd SimCore; findstr /s needle *.h', root)
    expect(findstr.blockReason).toContain('_work')
    const whereCmd = await inspectRecursiveSearchCommand('where /r Tools simflow.exe', root)
    expect(whereCmd.blockReason).toContain('SimFlow/target-io')
  })

  it('blocks drive/filesystem root recursive scans immediately', async () => {
    const root = await makeTree()
    const fsRoot = parse(root).root
    const res = await inspectRecursiveSearchCommand(`Get-ChildItem -LiteralPath '${fsRoot}' -Recurse -Directory`, root)
    expect(res.blockReason).toContain('filesystem/drive root')
  })

  it('allows clean subdirectories, -Depth-bounded calls, non-search commands, and explicit override marker', async () => {
    const root = await makeTree()

    // Clean subdirectory without heavy trees passes, while still flagged isSearch=true (disabling auto-promote).
    const clean = await inspectRecursiveSearchCommand('Get-ChildItem -Path Source\\UI -Recurse -Include *.h', root)
    expect(clean.blockReason).toBeUndefined()
    expect(clean.isSearch).toBe(true)

    // -Depth bounded scan passes even on heavy parent.
    const bounded = await inspectRecursiveSearchCommand('Get-ChildItem -Path SimCore -Recurse -Depth 2', root)
    expect(bounded.blockReason).toBeUndefined()
    expect(bounded.isSearch).toBe(true)

    // Explicit override marker bypasses block and clears isSearch restriction.
    const overridden = await inspectRecursiveSearchCommand(
      `${BROAD_RECURSE_OVERRIDE_MARKER}\nGet-ChildItem -Path SimCore -Recurse -Include *.h`,
      root,
    )
    expect(overridden).toEqual({ overridden: true, isSearch: false })

    // Missing directory is not falsely blocked.
    const missing = await inspectRecursiveSearchCommand('Get-ChildItem -Path DoesNotExist -Recurse', root)
    expect(missing.blockReason).toBeUndefined()

    // Legitimate build/simflow commands are never treated as ad-hoc searches.
    expect(isRecursiveSearchCommand('Tools\\SimFlow\\simflow.exe check --slot mod-k_base')).toBe(false)
    // A directory path merely named SimFlow is still recognized as a recursive search command.
    expect(isRecursiveSearchCommand('Get-ChildItem "Tools\\SimFlow" -Recurse -File')).toBe(true)
    expect(new BroadRecursiveSearchError('blocked').code).toBe('BROAD_RECURSIVE_SEARCH_BLOCKED')
  })

  it('handles edge cases: unknown vars, duplicate targets, trailing commas/flags, hidden dirs, and heavy-hit caps', async () => {
    const root = await makeTree()
    // Directory with >5 direct heavy dirs and a hidden non-heavy dir to exercise caps & dot-skipping.
    const crowded = join(root, 'Crowded')
    for (const d of ['node_modules', '.pnpm-store', 'Intermediate', 'Saved', 'DerivedDataCache', '_work', '.hidden']) {
      await mkdir(join(crowded, d), { recursive: true })
    }
    // Directory with >5 nested 2nd-level heavy dirs and a non-directory file + hidden dir at level 1.
    const nestedCrowded = join(root, 'NestedCrowded')
    await mkdir(join(nestedCrowded, '.dotdir', 'target'), { recursive: true })
    await writeFile(join(nestedCrowded, 'readme.txt'), 'hi')
    for (let i = 1; i <= 6; i += 1) {
      await mkdir(join(nestedCrowded, `pkg${i}`, `target-${i}`), { recursive: true })
      await mkdir(join(nestedCrowded, `pkg${i}`, 'src'), { recursive: true })
      await writeFile(join(nestedCrowded, `pkg${i}`, 'file.txt'), 'x')
    }

    const crowdedRes = await inspectRecursiveSearchCommand(`cd -PassThru; cd $missing; cd "${crowded}"; Get-ChildItem -Recurse -File`, root)
    expect(crowdedRes.blockReason).toContain('contains heavy directories:')

    const nestedRes = await inspectRecursiveSearchCommand(`Get-ChildItem  "${nestedCrowded}"  -Recurse -File | Select-Object -First 5`, root)
    expect(nestedRes.blockReason).toContain('pkg1/target-1')

    // Duplicate targets, trailing commas, dangling -Path, unknown $var, and wildcard target are skipped cleanly.
    const edgeCmd = 'Get-ChildItem -Recurse -Path UI,,UI,*,; Get-ChildItem -Recurse -Path $unknown; Get-ChildItem -Recurse -Path '
    const edgeRes = await inspectRecursiveSearchCommand(edgeCmd, join(root, 'Source'))
    expect(edgeRes.blockReason).toBeUndefined()
  })
})
