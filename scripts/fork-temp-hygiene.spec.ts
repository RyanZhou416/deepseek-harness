import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pruneDiagnosticsDir, pruneOrphanedTempDirs } from '../fork-runtime/web/temp-hygiene.mjs'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('fork host disk hygiene', () => {
  it('prunes expired dead-PID dsh-subprocess/dsh-spill dirs while preserving recent, live-PID, and unrelated dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-hygiene-tmp-'))
    roots.push(root)
    const now = Date.now()
    const oldDate = new Date(now - 48 * 3600 * 1000)
    const freshDate = new Date(now - 60 * 1000)

    const staleSub = join(root, 'dsh-subprocess-aB12cD')
    const liveSub = join(root, 'dsh-subprocess-eF34gH')
    const freshSpill = join(root, 'dsh-spill-iJ56kL')
    const unrelated = join(root, 'other-dir-123456')
    for (const d of [staleSub, liveSub, freshSpill, unrelated]) await mkdir(d, { recursive: true })

    await writeFile(join(staleSub, 'dsh-subprocess-99999-1-abc-stdout.log'), 'stale-bytes')
    await utimes(join(staleSub, 'dsh-subprocess-99999-1-abc-stdout.log'), oldDate, oldDate)
    await utimes(staleSub, oldDate, oldDate)
    await writeFile(join(liveSub, 'dsh-subprocess-4242-1-abc-stdout.log'), 'live-bytes')
    await utimes(join(liveSub, 'dsh-subprocess-4242-1-abc-stdout.log'), oldDate, oldDate)
    await utimes(liveSub, oldDate, oldDate)
    await writeFile(join(freshSpill, 'spill.txt'), 'fresh')
    await utimes(join(freshSpill, 'spill.txt'), freshDate, freshDate)
    await utimes(freshSpill, freshDate, freshDate)
    await utimes(unrelated, oldDate, oldDate)

    const res = await pruneOrphanedTempDirs({
      tempRoot: root,
      now,
      tempMaxAgeMs: 24 * 3600 * 1000,
      isPidAlive: (pid: number) => pid === 4242,
    })
    expect(res.removedDirs).toBe(1)
    expect(res.reclaimedBytes).toBeGreaterThan(0)
    expect(existsSync(staleSub)).toBe(false)
    expect(existsSync(liveSub)).toBe(true)
    expect(existsSync(freshSpill)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
  })

  it('prunes excess diagnostic reports, rotates oversized ndjson logs, and trims expired dead-PID memory-runs', async () => {
    const diag = await mkdtemp(join(tmpdir(), 'dsh-hygiene-diag-'))
    roots.push(diag)
    const now = Date.now()
    const oldDate = new Date(now - 10 * 24 * 3600 * 1000)
    const twoDaysAgo = new Date(now - 2 * 24 * 3600 * 1000)
    const freshDate = new Date(now - 60 * 1000)

    await writeFile(join(diag, 'report.1.json'), 'r1')
    await utimes(join(diag, 'report.1.json'), oldDate, oldDate)
    await writeFile(join(diag, 'report.2.json'), 'r2')
    await utimes(join(diag, 'report.2.json'), freshDate, freshDate)
    await writeFile(join(diag, 'memory-watchdog.ndjson'), 'x'.repeat(2048))

    const runsDir = join(diag, 'memory-runs')
    const deadOldRun = join(runsDir, 'run-2026-10-01T00-00-00.000Z-88888-AAAAAA')
    const deadBudgetRun = join(runsDir, 'run-2026-12-13T00-00-00.000Z-77777-BBBBBB')
    const liveRun = join(runsDir, 'run-2026-10-01T00-00-00.000Z-4242-CCCCCC')
    for (const d of [deadOldRun, deadBudgetRun, liveRun]) await mkdir(d, { recursive: true })
    await writeFile(join(deadOldRun, 'baseline.heapsnapshot'), 'a'.repeat(1000))
    await utimes(join(deadOldRun, 'baseline.heapsnapshot'), oldDate, oldDate)
    await utimes(deadOldRun, oldDate, oldDate)
    await writeFile(join(deadBudgetRun, 'baseline.heapsnapshot'), 'b'.repeat(1000))
    await utimes(join(deadBudgetRun, 'baseline.heapsnapshot'), twoDaysAgo, twoDaysAgo)
    await utimes(deadBudgetRun, twoDaysAgo, twoDaysAgo)
    await writeFile(join(liveRun, 'events.ndjson'), 'c'.repeat(500))
    await utimes(join(liveRun, 'events.ndjson'), oldDate, oldDate)
    await utimes(liveRun, oldDate, oldDate)

    const res = await pruneDiagnosticsDir(diag, {
      now,
      maxReports: 1,
      reportMaxAgeMs: 7 * 24 * 3600 * 1000,
      maxLogBytes: 1024,
      maxMemoryRuns: 5,
      memoryRunMaxAgeMs: 7 * 24 * 3600 * 1000,
      memoryRunMinAgeMs: 24 * 3600 * 1000,
      maxMemoryRunsBytes: 800,
      isPidAlive: (pid: number) => pid === 4242,
    })
    expect(res.removedReports).toBe(1)
    expect(res.rotatedLogs).toBe(1)
    expect(res.removedRuns).toBe(2)
    expect(existsSync(join(diag, 'memory-watchdog.ndjson.1'))).toBe(true)
    expect(existsSync(join(diag, 'memory-watchdog.ndjson'))).toBe(false)
    expect((await readdir(runsDir))).toEqual(['run-2026-10-01T00-00-00.000Z-4242-CCCCCC'])
  })
})
