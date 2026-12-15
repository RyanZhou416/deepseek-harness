import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { afterEach, describe, expect, it } from 'vitest'

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
/** run.cmd preloads the Host process module through a file URL built from its own directory. */
const hostPreload = `file:///${join(repositoryRoot, 'fork-runtime', 'web', 'host-process.mjs').replaceAll('\\', '/')}`
const buildLauncher = join(repositoryRoot, 'build.cmd')
const cleanLauncher = join(repositoryRoot, 'clean.cmd')
const runLauncher = join(repositoryRoot, 'run.cmd')
const pnpmLauncher = join(repositoryRoot, 'scripts', 'fork-windows-pnpm.cmd')
const pnpmVersion = (JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { packageManager: string })
  .packageManager.slice('pnpm@'.length)
const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Windows fork launchers', () => {
  it('delegates cleanup to the repository cleaner without raw deletion commands', () => {
    const source = readFileSync(cleanLauncher, 'utf8')
    expect(source).toContain('scripts\\fork-windows-pnpm.cmd" run clean')
    expect(source).toContain('if exist "node_modules\\tsx\\package.json" goto :clean')
    expect(source).not.toMatch(/\b(?:del|erase|rd|rmdir)\b/i)
    expect(source).not.toContain('DSH_HOME')
  })
  it('pins the lockfile peer setting for every dependency install', () => {
    const helper = readFileSync(pnpmLauncher, 'utf8')
    const build = readFileSync(buildLauncher, 'utf8')
    // The committed lockfile records autoInstallPeers: false; a plain install
    // with pnpm's default rewrites peer resolutions across the whole lockfile.
    expect(helper).toContain('pnpm_config_auto_install_peers=false')
    expect(build).toContain('--config.auto-install-peers=false')
  })


  it('bounds pnpm install workers in both Windows entry points', () => {
    for (const launcher of [buildLauncher, cleanLauncher]) {
      const source = readFileSync(launcher, 'utf8')
      expect(source).toContain('if not defined DSH_PNPM_CHILD_CONCURRENCY set "DSH_PNPM_CHILD_CONCURRENCY=4"')
      expect(source).toContain('scripts\\fork-windows-pnpm.cmd" install --child-concurrency=%DSH_PNPM_CHILD_CONCURRENCY%')
    }
  })

  it('does not route Windows launchers through Corepack', () => {
    for (const launcher of [buildLauncher, cleanLauncher]) {
      const source = readFileSync(launcher, 'utf8')
      expect(source).not.toContain('corepack enable')
      expect(source).toContain('scripts\\fork-windows-pnpm.cmd" --version')
    }
    // The run launcher only reaches pnpm through the source fallback.
    expect(readFileSync(runLauncher, 'utf8')).not.toContain('corepack')
  })

  it('launches the built CLI directly with the fork patches', () => {
    const source = readFileSync(runLauncher, 'utf8')
    expect(source).toContain('set "DSH_BUILT_ENTRY=%~dp0apps\\cli\\lib\\bin.js"')
    expect(source).toContain('node --expose-internals --import "%DSH_HOST_PRELOAD%" "%DSH_BUILT_ENTRY%" web')
    expect(source).toContain('set "DSH_HOST_PRELOAD=%~dp0fork-runtime\\web\\host-process.mjs"')
    expect(source).toContain('--patch "%~dp0fork-runtime\\diagnostics\\cordis.patch.yml"')
    expect(source).toContain('--patch "%~dp0fork-runtime\\web\\perf.patch.yml"')
    expect(source).toContain('--max-old-space-size=32768')
  })

  it('keeps the source launch as a fallback with a build hint', () => {
    const source = readFileSync(runLauncher, 'utf8')
    const fallback = source.indexOf(':source_launch')
    expect(fallback).toBeGreaterThan(-1)
    const section = source.slice(fallback)
    expect(section).toContain('scripts\\fork-windows-pnpm.cmd" exec node --expose-internals --import "%DSH_HOST_PRELOAD%" --import tsx/esm "%~dp0apps\\cli\\src\\bin.ts" web')
    expect(section).toContain('echo Run build.cmd to build the project')
  })

  it('builds the fork plugins from source after the ordinary build', () => {
    const build = readFileSync(buildLauncher, 'utf8')
    const nativeBuild = build.indexOf('scripts\\fork-windows-pnpm.cmd" run build')
    const pluginBuild = build.indexOf('scripts\\fork-windows-pnpm.cmd" exec tsx')
    expect(nativeBuild).toBeGreaterThan(-1)
    expect(pluginBuild).toBeGreaterThan(nativeBuild)
    expect(build).toContain('scripts\\fork-plugins-build.ts')
  })

  function fixture(brokenCache: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'dsh windows clean-'))
    temporaryRoots.push(root)
    const bin = join(root, 'bin')
    const log = join(root, 'launcher.log')
    const entry = join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
    const privateBin = join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', '.bin')
    const stub = join(root, 'pnpm-stub.mjs')
    mkdirSync(bin)
    mkdirSync(privateBin, { recursive: true })
    writeFileSync(join(privateBin, 'pnpm.cmd'), '@echo off\r\nnode "%~dp0..\\pnpm\\bin\\pnpm.mjs" %*\r\n')
    writeFileSync(join(bin, 'pnpm.cmd'), [
      '@echo off',
      'echo broken-corepack-shim>>"%DSH_TEST_LOG%"',
      'exit /b 33',
      '',
    ].join('\r\n'))
    writeFileSync(stub, [
      "import { appendFileSync } from 'node:fs'",
      `if (process.argv[2] === '--version') console.log(${JSON.stringify(pnpmVersion)})`,
      "else appendFileSync(process.env.DSH_TEST_LOG, `pnpm ${process.argv.slice(2).join(' ')}\\n`)",
      '',
    ].join('\n'))
    writeFileSync(join(bin, 'npm.cmd'), [
      '@echo off',
      'echo npm %*>>"%DSH_TEST_LOG%"',
      `if not exist "${join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', 'pnpm', 'bin')}" mkdir "${join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', 'pnpm', 'bin')}"`,
      `copy /y "${stub}" "${entry}" >nul`,
      'exit /b 0',
      '',
    ].join('\r\n'))
    if (brokenCache) {
      mkdirSync(join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', 'pnpm', 'bin'), { recursive: true })
      writeFileSync(entry, 'console.log("0.0.0")\n')
    }
    return { root, bin, log, entry }
  }

  function launch(
    launcher: string,
    root: string,
    bin: string,
    log: string,
    extraEnvironment: Record<string, string> = {},
  ) {
    const command = process.env.ComSpec
    if (command === undefined || !existsSync(command)) throw new Error('ComSpec does not name cmd.exe')
    return spawnSync(command, ['/d', '/c', launcher], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      input: '\n',
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        // Keep the fixture's command stubs ahead of the pinned private runtime.
        DSH_NODE_DIR: bin,
        TEMP: root,
        TMP: root,
        COREPACK_HOME: join(root, 'broken-corepack-cache'),
        DSH_HOME: join(root, 'dsh-home'),
        DSH_TEST_LOG: log,
        ...extraEnvironment,
      },
    })
  }

  /** A stand-in for `apps/cli/lib/bin.js` that records the launcher arguments and heap limit. */
  function builtEntry(root: string): string {
    const script = join(root, 'built-entry.mjs')
    writeFileSync(script, [
      "import { appendFileSync } from 'node:fs'",
      "import { getHeapStatistics } from 'node:v8'",
      'appendFileSync(process.env.DSH_TEST_LOG, JSON.stringify({',
      '  args: process.argv.slice(2), heapLimit: getHeapStatistics().heap_size_limit,',
      '}) + "\\n")',
      '',
    ].join('\n'))
    return script
  }

  it.skipIf(process.platform !== 'win32')('repairs a broken private pnpm install without reading the Corepack cache', () => {
    const { root, bin, log } = fixture(true)
    const result = launch(cleanLauncher, root, bin, log)

    expect(result.signal, result.stderr || result.stdout).toBeNull()
    expect(result.status, result.stderr || result.stdout).toBe(0)
    expect(result.stdout).toContain('Repository build outputs cleaned successfully.')
    const calls = readFileSync(log, 'utf8').trim().split(/\r?\n/)
    expect(calls[0]).toContain(`npm install --prefix "${join(root, `dsh-pnpm-${pnpmVersion}`)}"`)
    expect(calls[1]).toBe('pnpm run clean')
    expect(calls).toHaveLength(2)
  })

  it.skipIf(process.platform !== 'win32')('reuses a verified pnpm and drives build and the source fallback', () => {
    const { root, bin, log, entry } = fixture(false)
    mkdirSync(join(root, `dsh-pnpm-${pnpmVersion}`, 'node_modules', 'pnpm', 'bin'), { recursive: true })
    writeFileSync(entry, readFileSync(join(root, 'pnpm-stub.mjs')))

    const build = launch(buildLauncher, root, bin, log)
    const run = launch(runLauncher, root, bin, log, { DSH_CLI_ENTRY: join(root, 'missing-built-entry.js') })

    expect(build.status, build.stderr || build.stdout).toBe(0)
    expect(run.status, run.stderr || run.stdout).toBe(0)
    expect(run.stdout).toContain('Run build.cmd to build the project')
    expect(readFileSync(log, 'utf8').trim().split(/\r?\n/)).toEqual([
      'pnpm install --child-concurrency=4 --optimistic-repeat-install=false',
      'pnpm run build',
      `pnpm exec tsx ${join(repositoryRoot, 'scripts', 'fork-plugins-build.ts')}`,
      `pnpm exec node --expose-internals --import ${hostPreload} --import tsx/esm ${join(repositoryRoot, 'apps', 'cli', 'src', 'bin.ts')} web --patch ${join(repositoryRoot, 'fork-runtime', 'diagnostics', 'cordis.patch.yml')} --patch ${join(repositoryRoot, 'fork-runtime', 'web', 'perf.patch.yml')}`,
    ])
  })

  it.skipIf(process.platform !== 'win32').each([false, true])(
    'starts the built CLI with a 32 GiB heap and an optional next-launch memory overlay (overlay=%s)', (withOverlay) => {
      const { root, bin, log } = fixture(false)
      const profile = join(root, 'dsh-home', 'profiles', 'web')
      const overlay = join(profile, 'memory-limits.patch.yml')
      if (withOverlay) {
        mkdirSync(profile, { recursive: true })
        writeFileSync(overlay, '- id: local-memory-watchdog\n  config:\n    rssRestartMiB: 40960\n')
      }

      const result = launch(runLauncher, root, bin, log, { DSH_CLI_ENTRY: builtEntry(root) })

      expect(result.signal, result.stderr || result.stdout).toBeNull()
      expect(result.status, result.stderr || result.stdout).toBe(0)
      const captured = JSON.parse(readFileSync(log, 'utf8')) as { args: string[]; heapLimit: number }
      expect(captured.args).toEqual([
        'web', '--patch', join(repositoryRoot, 'fork-runtime', 'diagnostics', 'cordis.patch.yml'),
        ...withOverlay ? ['--patch', overlay] : [],
        '--patch', join(repositoryRoot, 'fork-runtime', 'web', 'perf.patch.yml'),
      ])
      expect(captured.heapLimit).toBeGreaterThanOrEqual(32 * 1024 ** 3)
      expect(captured.heapLimit).toBeLessThan(33 * 1024 ** 3)
    },
  )

  it.skipIf(process.platform !== 'win32')('keeps pnpm started by installation work off the broken Corepack shim', () => {
    const { root, bin, log } = fixture(false)
    writeFileSync(join(root, 'pnpm-stub.mjs'), [
      "import { appendFileSync } from 'node:fs'",
      "import { spawn, spawnSync } from 'node:child_process'",
      `if (process.argv[2] === '--version') console.log(${JSON.stringify(pnpmVersion)})`,
      'else {',
      "  appendFileSync(process.env.DSH_TEST_LOG, `pnpm ${process.argv.slice(2).join(' ')}\\n`)",
      "  if (process.argv[2] === 'install') {",
      "    const child = spawnSync(process.env.ComSpec, ['/d', '/c', 'pnpm --version'], { encoding: 'utf8' })",
      '    appendFileSync(process.env.DSH_TEST_LOG, `nested ${child.stdout.trim()}\\n`)',
      '    if (child.status !== 0) process.exit(child.status ?? 1)',
      '  }',
      '}',
      '',
    ].join('\n'))

    const result = launch(buildLauncher, root, bin, log)

    expect(result.signal).toBeNull()
    expect(result.status, result.stderr || result.stdout).toBe(0)
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain(`nested ${pnpmVersion}`)
    expect(calls).not.toContain('broken-corepack-shim')
  })

  it.skipIf(process.platform !== 'win32')('reports an incomplete npm install before invoking pnpm', () => {
    const { root, bin, log } = fixture(false)
    writeFileSync(join(bin, 'npm.cmd'), [
      '@echo off',
      'echo npm %*>>"%DSH_TEST_LOG%"',
      'exit /b 0',
      '',
    ].join('\r\n'))

    const result = launch(pnpmLauncher, root, bin, log)

    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain(`Installed pnpm ${pnpmVersion} is incomplete`)
    expect(result.stdout).not.toContain('MODULE_NOT_FOUND')
    expect(readFileSync(log, 'utf8')).toContain('npm install --prefix')
  })
  it.skipIf(process.platform !== 'win32')('raises the Host above normal priority while its children start at normal', () => {
    const script = "const os=require('os');const c=require('child_process').spawnSync(process.execPath,['-p','require(\"os\").getPriority()'],{encoding:'utf8'});console.log(os.getPriority(), c.stdout.trim())"
    const run = (env: Record<string, string>) => spawnSync(process.execPath, ['--import', hostPreload, '-e', script], {
      encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', ...env },
    })
    const raised = run({})
    expect(raised.status, raised.stderr).toBe(0)
    expect(raised.stdout.trim()).toBe(`${String(constants.priority.PRIORITY_ABOVE_NORMAL)} ${String(constants.priority.PRIORITY_NORMAL)}`)
    expect(run({ DSH_PROCESS_PRIORITY: 'normal' }).stdout.trim().split(' ')[0]).toBe(String(constants.priority.PRIORITY_NORMAL))
    const invalid = run({ DSH_PROCESS_PRIORITY: 'realtime' })
    expect(invalid.status).not.toBe(0)
    expect(invalid.stderr).toContain('DSH_PROCESS_PRIORITY must be one of')
  })

  it.skipIf(process.platform !== 'win32').each([
    { code: '0', status: 0, failure: false },
    { code: '-1', status: 4294967295, failure: true },
    { code: '7', status: 7, failure: true },
  ])('records the Host exit code $code and keeps the window open on any nonzero code', ({ code, status, failure }) => {
    const { root, bin, log } = fixture(false)
    const entry = join(root, 'exiting-entry.mjs')
    writeFileSync(entry, `process.exit(${code})\n`)

    const result = launch(runLauncher, root, bin, log, { DSH_CLI_ENTRY: entry })

    expect(result.signal, result.stderr || result.stdout).toBeNull()
    expect(result.status, result.stdout).toBe(status)
    const exits = readFileSync(join(root, 'dsh-home', 'diagnostics', 'host-exits.log'), 'utf8')
    expect(exits).toContain(`run.cmd: Host exited with code ${code}`)
    expect(exits).toContain(`exited with code ${String(status === 4294967295 ? -1 : status)}`)
    if (failure) expect(result.stdout).toContain(`ERROR: Failed while starting DeepSeek Harness (exit code ${code})`)
    else expect(result.stdout).not.toContain('ERROR:')
  })

  it('keeps every byte up to the Host launch line stable for a running run.cmd', () => {
    // cmd.exe resumes a running batch file at its byte offset once the Host exits,
    // so an update must leave everything through the launch line unchanged.
    const source = readFileSync(runLauncher, 'utf8')
    const launchLine = 'node --expose-internals --import "%DSH_HOST_PRELOAD%" "%DSH_BUILT_ENTRY%" web %DSH_DIAGNOSTICS_PATCH_ARG% %DSH_MEMORY_PATCH_ARGS% %DSH_PERF_PATCH_ARG%\r\n'
    const after = source.slice(source.indexOf(launchLine) + launchLine.length)
    expect(after.startsWith('rem Record every Host exit.')).toBe(true)
    expect(after).toContain('if not "%DSH_EXIT_CODE%"=="0" goto :failed')
    expect(source).not.toMatch(/(?<!\r)\n/u)
  })

  it.skipIf(process.platform !== 'win32')('records Host lifecycle evidence, ignores Ctrl+Break and shuts down on a closed console', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh host evidence-'))
    temporaryRoots.push(root)
    const run = (script: string) => spawnSync(process.execPath, ['--import', hostPreload, '-e', script], {
      encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', DSH_PROTECT_HOST: 'off', DSH_DIAGNOSTICS: root },
    })
    const exits = () => readFileSync(join(root, 'host-exits.log'), 'utf8')

    const ignored = run("process.emit('SIGBREAK', 'SIGBREAK'); console.log('alive')")
    expect(ignored.status, ignored.stderr).toBe(0)
    expect(ignored.stdout.trim()).toBe('alive')
    expect(ignored.stderr).toContain('Ctrl+Break ignored')
    expect(exits()).toContain('Ctrl+Break reached the console; ignored')
    expect(exits()).toMatch(/started; launcher pid \d+/u)
    expect(exits()).toContain('exited with code 0')

    const graceful = run("process.on('SIGTERM', () => { console.log('shutdown'); process.exit(0) }); process.emit('SIGHUP', 'SIGHUP'); setTimeout(() => {}, 5000)")
    expect(graceful.status, graceful.stderr).toBe(0)
    expect(graceful.stdout.trim()).toBe('shutdown')
    expect(exits()).toContain('console closed (SIGHUP); starting the SIGTERM shutdown')

    const bare = run("process.emit('SIGHUP', 'SIGHUP'); setTimeout(() => {}, 5000)")
    expect(bare.status).toBe(129)
    expect(exits()).toContain('exited with code 129')

    const silent = spawnSync(process.execPath, ['--import', hostPreload, '-e', ''], {
      encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', DSH_PROTECT_HOST: 'off', DSH_DIAGNOSTICS: '' },
    })
    expect(silent.status, silent.stderr).toBe(0)
  })

  it.skipIf(process.platform !== 'win32')('records a launcher that disappears while the Host keeps running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh launcher gone-'))
    temporaryRoots.push(root)
    const command = process.env.ComSpec as string
    // The launcher cmd.exe starts the Host and is then killed alone; the Host ends by itself.
    const host = join(root, 'host.mjs')
    writeFileSync(host, 'setTimeout(() => {}, 6000)\n')
    // Outer quotes: cmd /c strips the first and last quote of a command that holds several.
    const launcher = spawn(command, ['/d', '/s', '/c', `""${process.execPath}" --import ${hostPreload} "${host}""`], {
      env: { ...process.env, NODE_OPTIONS: '', DSH_PROTECT_HOST: 'off', DSH_DIAGNOSTICS: root },
      stdio: 'ignore', windowsVerbatimArguments: true,
    })
    const exits = join(root, 'host-exits.log')
    const until = async (predicate: () => boolean) => {
      for (let waited = 0; waited < 15_000 && !predicate(); waited += 100) await new Promise(resolve => setTimeout(resolve, 100))
    }
    await until(() => existsSync(exits) && readFileSync(exits, 'utf8').includes('started'))
    spawnSync('taskkill', ['/PID', String(launcher.pid), '/F'], { stdio: 'ignore' })
    await until(() => readFileSync(exits, 'utf8').includes('is gone'))
    expect(readFileSync(exits, 'utf8')).toContain(`launcher pid ${String(launcher.pid)} is gone while the Host keeps running`)
    await until(() => readFileSync(exits, 'utf8').includes('exited with code'))
    expect(readFileSync(exits, 'utf8')).toContain('exited with code 0')
  }, 30_000)
  it('runs both launchers on the pinned Node.js release, which satisfies the engine range', () => {
    const pinned = readFileSync(join(repositoryRoot, '.node-version'), 'utf8').trim()
    const engines = (JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { engines: { node: string } }).engines.node
    expect(semver.valid(pinned), '.node-version holds one exact version').toBe(pinned)
    expect(semver.satisfies(pinned, engines), `${pinned} satisfies ${engines}`).toBe(true)
    for (const launcher of ['run.cmd', 'build.cmd']) {
      const source = readFileSync(join(repositoryRoot, launcher), 'utf8')
      expect(source).toContain('if not defined DSH_NODE_DIR for /f "delims=" %%D in (\'powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\fork-windows-node.ps1"\') do set "DSH_NODE_DIR=%%D"')
      expect(source).toContain('set "PATH=%DSH_NODE_DIR%;%PATH%"')
      expect(source.indexOf('set "PATH=%DSH_NODE_DIR%;%PATH%"')).toBeLessThan(source.indexOf('node '))
    }
  })

  it.skipIf(process.platform !== 'win32')('keeps other processes of the same user from terminating the Host, which still exits by itself', async () => {
    // The guarded process ends on its own, so a failed assertion cannot leak it.
    const start = (env: Record<string, string>) => {
      const child = spawn(process.execPath, ['--import', hostPreload, '-e', "console.log('ready');setTimeout(()=>process.exit(0),4000)"], {
        env: { ...process.env, NODE_OPTIONS: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      const exited = new Promise<number | null>((resolve) => { child.once('exit', resolve) })
      const ready = new Promise<void>((resolve) => { child.stdout.once('data', () => { resolve() }) })
      return { child, exited, ready }
    }
    const guarded = start({})
    await guarded.ready
    const pid = guarded.child.pid as number
    expect(() => process.kill(pid, 'SIGKILL')).toThrow(expect.objectContaining({ code: 'EPERM' }))
    const taskkill = spawnSync('taskkill', ['/PID', String(pid), '/F'], { encoding: 'utf8' })
    expect(taskkill.status).not.toBe(0)
    expect(await guarded.exited).toBe(0)

    const open = start({ DSH_PROTECT_HOST: 'off' })
    await open.ready
    process.kill(open.child.pid as number, 'SIGKILL')
    expect(await open.exited).not.toBe(0)

    const invalid = spawnSync(process.execPath, ['--import', hostPreload, '-e', ''], {
      encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', DSH_PROTECT_HOST: 'yes' },
    })
    expect(invalid.status).not.toBe(0)
    expect(invalid.stderr).toContain('DSH_PROTECT_HOST must be on or off')
  }, 20_000)

  it('sizes UV_THREADPOOL_SIZE in host-process preload without overriding explicit user values', () => {
    const envUnset: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '', DSH_PROTECT_HOST: 'off', DSH_DIAGNOSTICS: '' }
    delete envUnset.UV_THREADPOOL_SIZE
    const autoSized = spawnSync(process.execPath, ['--import', hostPreload, '-e', 'process.stdout.write(String(process.env.UV_THREADPOOL_SIZE))'], {
      encoding: 'utf8', env: envUnset,
    })
    expect(autoSized.status, autoSized.stderr).toBe(0)
    const size = Number(autoSized.stdout)
    expect(size).toBeGreaterThanOrEqual(4)
    expect(size).toBeLessThanOrEqual(16)

    const preserved = spawnSync(process.execPath, ['--import', hostPreload, '-e', 'process.stdout.write(String(process.env.UV_THREADPOOL_SIZE))'], {
      encoding: 'utf8', env: { ...envUnset, UV_THREADPOOL_SIZE: '8' },
    })
    expect(preserved.status, preserved.stderr).toBe(0)
    expect(preserved.stdout).toBe('8')
  })

})
