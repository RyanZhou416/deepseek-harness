import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BROAD_RECURSE_OVERRIDE_MARKER,
  BroadRecursiveSearchError,
  DEFAULT_HEAVY_DIR_ENTRY_THRESHOLD,
  inspectRecursiveSearchCommand,
  isRecursiveSearchCommand,
} from '../src/recursive-guard.ts'

const tempDirs: string[] = []

async function populateFiles(dir: string, count: number): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (let i = 0; i < count; i += 1) {
    await writeFile(join(dir, `f${i}.txt`), 'x')
  }
}

async function makeTree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-recurse-guard-'))
  tempDirs.push(root)
  await populateFiles(join(root, 'SimCore', '_work', 'nested'), 6)
  await populateFiles(join(root, 'SimCore', 'Temp', 'logs'), 6)
  await populateFiles(join(root, 'SimCore', '.git', 'objects'), 4)
  await mkdir(join(root, 'SimCore', 'modules', 'k_domains'), { recursive: true })
  await writeFile(join(root, 'SimCore', 'modules', 'k_domains', 'Domain.h'), '// h\n')
  await populateFiles(join(root, 'Tools', 'SimFlow', 'target-io', 'deps'), 6)
  await populateFiles(join(root, 'Tools', 'StrategicDibian', '.local'), 3)
  await mkdir(join(root, 'Source', 'UI'), { recursive: true })
  await writeFile(join(root, 'Source', 'UI', 'Panel.h'), '// header\n')
  // Tiny plugin directory with an Intermediate/ folder containing only 2 files (must NOT be blocked at default 4000).
  await populateFiles(join(root, 'Plugins', 'SmallPlugin', 'Intermediate'), 2)
  await mkdir(join(root, 'EmptyDir'), { recursive: true })
  return root
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    await rm(dir, { recursive: true, force: true })
  }
})

describe('pwsh broad recursive search guard', () => {
  it('blocks unbounded recursive queries on verified high-volume direct, nested, and self-heavy trees', async () => {
    const root = await makeTree()
    const opts = { entryThreshold: 5 }

    // Direct heavy subdirectories (_work, Temp) inside SimCore.
    const simCore = await inspectRecursiveSearchCommand('Get-ChildItem -Path SimCore -Recurse -Include *.h,*.cpp', root, opts)
    expect(simCore.blockReason).toContain('Blocked broad recursive search')
    expect(simCore.blockReason).toMatch(/Temp|_work/)
    expect(simCore.blockReason).toMatch(/>=\d+ entries/)
    expect(simCore.blockReason).toContain(BROAD_RECURSE_OVERRIDE_MARKER)
    expect(simCore.isSearch).toBe(true)

    // Target directory that IS ITSELF a high-volume heavy directory (e.g. SimCore/Temp).
    const selfHeavy = await inspectRecursiveSearchCommand('Get-ChildItem -Path SimCore\\Temp -Recurse -File', root, opts)
    expect(selfHeavy.blockReason).toMatch(/heavy directory with >=\d+ entries/)

    // Variable expansion matching the real 19.5h incident ($root='...'; Get-ChildItem -LiteralPath $root -Recurse).
    const viaVar = await inspectRecursiveSearchCommand(
      `$root = '${join(root, 'SimCore')}'; Get-ChildItem -LiteralPath $root -Recurse -Include '*.cpp','*.h'`,
      root,
      opts,
    )
    expect(viaVar.blockReason).toMatch(/Temp|_work/)

    // Join-Path targeting a heavy directory is resolved and blocked.
    const joinHeavy = await inspectRecursiveSearchCommand(
      `$base='${root}'; Get-ChildItem -Recurse (Join-Path $base 'SimCore') -File`,
      root,
      opts,
    )
    expect(joinHeavy.blockReason).toMatch(/Temp|_work/)

    // 2nd-level heavy subdirectories (Tools/SimFlow/target-io, Tools/StrategicDibian/.local).
    const tools = await inspectRecursiveSearchCommand('Get-ChildItem -Path "Source","Tools" -Recurse -Filter *.rs', root, opts)
    expect(tools.blockReason).toContain('SimFlow/target-io')

    // Omitted path defaults to workdir (after cd), including inside a foreach script block.
    const viaCd = await inspectRecursiveSearchCommand('Set-Location SimCore; foreach ($x in 1) { Get-ChildItem -Recurse -File }', root, opts)
    expect(viaCd.blockReason).toMatch(/Temp|_work/)

    // CMD dir /s unwrapped from cmd /c "..." & bare dir /s.
    const cmdDir = await inspectRecursiveSearchCommand('cmd /c "dir /s /b Source\\*foo* 2>nul & dir /s /b SimCore\\Temp\\*bar* 2>nul"', root, opts)
    expect(cmdDir.blockReason).toMatch(/heavy directory with >=\d+ entries/)
    expect(isRecursiveSearchCommand('cmd /c "dir /s /b SimCore\\*foo*"')).toBe(true)
    const bareDir = await inspectRecursiveSearchCommand('cd SimCore; dir /s /b', root, opts)
    expect(bareDir.blockReason).toMatch(/Temp|_work/)
    const exactDir = await inspectRecursiveSearchCommand('dir /s SimCore', root, opts)
    expect(exactDir.blockReason).toMatch(/Temp|_work/)

    // Python os.walk and Path.rglob over heavy directory are also blocked.
    const pyWalk = await inspectRecursiveSearchCommand('python -c "import os; list(os.walk(\'SimCore\'))"', root, opts)
    expect(pyWalk.blockReason).toMatch(/Temp|_work/)
    const pyRglob = await inspectRecursiveSearchCommand('python -c "from pathlib import Path; list(Path(\'Tools\').rglob(\'*.md\'))"', root, opts)
    expect(pyRglob.blockReason).toContain('SimFlow/target-io')

    // CMD findstr /s and where /r over heavy directory.
    const findstr = await inspectRecursiveSearchCommand('cd SimCore; findstr /s needle *.h', root, opts)
    expect(findstr.blockReason).toMatch(/Temp|_work/)
    const findstrDefault = await inspectRecursiveSearchCommand('cd SimCore; findstr /s /c "needle"', root, opts)
    expect(findstrDefault.blockReason).toMatch(/Temp|_work/)
    const whereCmd = await inspectRecursiveSearchCommand('where /r Tools simflow.exe', root, opts)
    expect(whereCmd.blockReason).toContain('SimFlow/target-io')
  })

  it('blocks drive/filesystem root recursive scans immediately', async () => {
    const root = await makeTree()
    const fsRoot = parse(root).root
    const res = await inspectRecursiveSearchCommand(`Get-ChildItem -LiteralPath '${fsRoot}' -Recurse -Directory`, root)
    expect(res.blockReason).toContain('filesystem/drive root')
  })

  it('allows tiny heavy-named dirs, Join-Path clean subdirs, quoted text, findstr narrowed paths, -Depth, and override', async () => {
    const root = await makeTree()
    expect(DEFAULT_HEAVY_DIR_ENTRY_THRESHOLD).toBe(4000)

    // Small plugin directory containing Intermediate/ with only 2 files passes under default threshold 4000.
    const smallPlugin = await inspectRecursiveSearchCommand('Get-ChildItem -Path Plugins\\SmallPlugin -Recurse -File', root)
    expect(smallPlugin.blockReason).toBeUndefined()
    expect(smallPlugin.isSearch).toBe(true)

    // Join-Path pointing to a clean subdir does NOT misparse $base as the heavy root!
    const joinClean = await inspectRecursiveSearchCommand(
      `$base='${root}'; Get-ChildItem -Recurse -File (Join-Path $base 'Source\\UI'),(Join-Path $base 'EmptyDir') -Include *.h`,
      root,
      { entryThreshold: 5 },
    )
    expect(joinClean.blockReason).toBeUndefined()

    // Quoted string literals and # comments mentioning Get-ChildItem -Recurse are ignored (not code).
    const quoted = await inspectRecursiveSearchCommand(
      'Write-Output "never run Get-ChildItem -Recurse|Select-String on root"\n# Get-ChildItem -Recurse\nGet-Date',
      root,
      { entryThreshold: 2 },
    )
    expect(quoted).toEqual({ overridden: false, isSearch: false })

    // PowerShell variable `$dir` passed to `Remove-Item $dir -Recurse` must not match the `dir` alias.
    const removeVarDir = await inspectRecursiveSearchCommand(
      '$dir="SimCore/Temp/out"; if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }',
      root,
      { entryThreshold: 2 },
    )
    expect(removeVarDir).toEqual({ overridden: false, isSearch: false })

    // findstr /s narrowed to a clean subdirectory (modules\*.h) does NOT falsely treat SimCore root as target.
    const narrowedFindstr = await inspectRecursiveSearchCommand(
      'Set-Location SimCore; findstr /S /N /C:"needle" modules\\*.h modules',
      root,
      { entryThreshold: 5 },
    )
    expect(narrowedFindstr.blockReason).toBeUndefined()
    expect(narrowedFindstr.isSearch).toBe(true)

    // Clean subdirectory without heavy trees passes, while still flagged isSearch=true (disabling auto-promote).
    const clean = await inspectRecursiveSearchCommand('Get-ChildItem -Path Source\\UI -Recurse -Include *.h', root)
    expect(clean.blockReason).toBeUndefined()
    expect(clean.isSearch).toBe(true)

    // -Depth bounded scan passes even on heavy parent.
    const bounded = await inspectRecursiveSearchCommand('Get-ChildItem -Path SimCore -Recurse -Depth 2', root, { entryThreshold: 5 })
    expect(bounded.blockReason).toBeUndefined()
    expect(bounded.isSearch).toBe(true)

    // Explicit override marker bypasses block and clears isSearch restriction.
    const overridden = await inspectRecursiveSearchCommand(
      `${BROAD_RECURSE_OVERRIDE_MARKER}\nGet-ChildItem -Path SimCore -Recurse -Include *.h`,
      root,
      { entryThreshold: 5 },
    )
    expect(overridden).toEqual({ overridden: true, isSearch: false })

    // Missing or empty directories are not falsely blocked.
    const missing = await inspectRecursiveSearchCommand('Get-ChildItem -Path DoesNotExist,EmptyDir -Recurse', root, { entryThreshold: 2 })
    expect(missing.blockReason).toBeUndefined()

    // Legitimate build/simflow commands are never treated as ad-hoc searches.
    expect(isRecursiveSearchCommand('Tools\\SimFlow\\simflow.exe check --slot mod-k_base')).toBe(false)
    // A directory path merely named SimFlow is still recognized as a recursive search command.
    expect(isRecursiveSearchCommand('Get-ChildItem "Tools\\SimFlow" -Recurse -File')).toBe(true)
    expect(new BroadRecursiveSearchError('blocked').code).toBe('BROAD_RECURSIVE_SEARCH_BLOCKED')
  })

  it('handles edge cases: unknown vars, subexpressions, budget cap, deep nesting, hidden dirs, and heavy-hit caps', async () => {
    const root = await makeTree()
    // Directory with >5 direct heavy dirs and a hidden non-heavy dir to exercise caps & dot-skipping.
    const crowded = join(root, 'Crowded')
    await mkdir(join(crowded, 'ArtSource'), { recursive: true })
    for (const d of ['node_modules', '.pnpm-store', 'Intermediate', 'Saved', 'DerivedDataCache', '_work', '.hidden']) {
      await populateFiles(join(crowded, d), 2)
    }
    // Flat self-heavy dir crossing threshold directly at top level.
    const flatTemp = join(root, 'FlatHost', 'Temp')
    await populateFiles(flatTemp, 6)
    const flatSelf = await inspectRecursiveSearchCommand(`Get-ChildItem "${flatTemp}" -Recurse`, root, { entryThreshold: 5 })
    expect(flatSelf.blockReason).toMatch(/heavy directory with >=\d+ entries/)

    // Flat dir with a heavy child crossing threshold directly at top level before BFS queue runs.
    const flatParent = join(root, 'FlatParent')
    await populateFiles(flatParent, 6)
    await mkdir(join(flatParent, '_work'), { recursive: true })
    const flatWithHeavy = await inspectRecursiveSearchCommand(`Get-ChildItem "${flatParent}" -Recurse`, root, { entryThreshold: 5 })
    expect(flatWithHeavy.blockReason).toContain('_work')

    // Directory with >5 nested 2nd-level heavy dirs, deep nesting (>MAX_PROBE_DEPTH), files, and hidden dirs.
    const nestedCrowded = join(root, 'NestedCrowded')
    await mkdir(join(nestedCrowded, '.dotdir', 'target'), { recursive: true })
    await writeFile(join(nestedCrowded, 'readme.txt'), 'hi')
    for (let i = 1; i <= 6; i += 1) {
      await populateFiles(join(nestedCrowded, `pkg${i}`, `target-${i}`, 'a', 'b', 'c', 'd', 'e', 'f'), 2)
      await mkdir(join(nestedCrowded, `pkg${i}`, 'src'), { recursive: true })
      await writeFile(join(nestedCrowded, `pkg${i}`, 'file.txt'), 'x')
    }

    const crowdedRes = await inspectRecursiveSearchCommand(
      `cd -PassThru; cd $missing; cd "${crowded}"; Get-ChildItem -Recurse -File`,
      root,
      { entryThreshold: 20 },
    )
    expect(crowdedRes.blockReason).toContain('contains heavy directories:')

    const nestedRes = await inspectRecursiveSearchCommand(
      `Get-ChildItem  "${nestedCrowded}"  -Recurse -File | Select-Object -First 5`,
      root,
      { entryThreshold: 12 },
    )
    expect(nestedRes.blockReason).toContain('pkg1/target-1')

    // Deeply nested heavy dir (>MAX_PROBE_DEPTH) below entryThreshold stops cleanly at MAX_PROBE_DEPTH.
    const deepTiny = join(root, 'DeepTiny')
    await populateFiles(join(deepTiny, '_work', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'), 2)
    const deepRes = await inspectRecursiveSearchCommand(`Get-ChildItem "${deepTiny}" -Recurse`, root, { entryThreshold: 50 })
    expect(deepRes.blockReason).toBeUndefined()

    // Probe budget expiry (0 ms) exits cleanly without blocking.
    const budgetCut = await inspectRecursiveSearchCommand('Get-ChildItem SimCore -Recurse', root, { entryThreshold: 50, probeBudgetMs: 0 })
    expect(budgetCut.blockReason).toBeUndefined()

    // Duplicate targets, unresolved subexpressions, trailing commas, dangling flags, non-recursive dir/findstr, and empty where /r.
    const edgeCmd = [
      'Get-ChildItem -Recurse -Path UI,,UI,*,',
      ';;',
      'Get-ChildItem -Recurse -Path $unknown,(Get-Location),(Join-Path $missing "sub")',
      'Get-ChildItem -Recurse -Path ',
      'dir /b Source',
      'findstr needle UI\\Panel.h',
      'where /r | Out-Null',
      'Write-Output "pipe | inside quotes" | Select-Object -First 1 # inline comment\nGet-Date',
    ].join('; ')
    const edgeRes = await inspectRecursiveSearchCommand(edgeCmd, join(root, 'Source'), { entryThreshold: 5 })
    expect(edgeRes.blockReason).toBeUndefined()
  })
})
