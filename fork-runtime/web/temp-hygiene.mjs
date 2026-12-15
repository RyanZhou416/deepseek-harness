/**
 * Deferred, low-priority disk hygiene for orphaned DSH temp spill directories
 * and unbounded Host diagnostic files. Never touches live-PID artifacts or
 * recent directories inside the retention window, and never throws out of the
 * Host preload.
 * @module fork-runtime/web/temp-hygiene
 */

import { readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_DIR_PATTERN = /^dsh-(subprocess|spill)-[A-Za-z0-9_-]{6}$/
const SUBPROCESS_FILE_PID = /^dsh-subprocess-(\d+)-/
const REPORT_FILE_PATTERN = /^report\..+\.json$/
const MEMORY_RUN_DIR_PATTERN = /^run-.+-(\d+)-[A-Za-z0-9_-]+$/
const ROTATED_DIAGNOSTIC_LOGS = ['memory-watchdog.ndjson', 'memory-ownership.ndjson']

const DEFAULT_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_REPORTS = 50
const DEFAULT_REPORT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_MEMORY_RUNS = 20
const DEFAULT_MEMORY_RUN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MEMORY_RUN_MIN_AGE_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_MEMORY_RUNS_BYTES = 1024 * 1024 * 1024

/** Liveness check treating EPERM as alive so elevated or foreign-user PIDs are preserved. */
export function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function measureDir(dirPath, maxDepth, isPidAlive) {
  let bytes = 0
  let newestMtimeMs = 0
  let hasLivePid = false
  try {
    const rootInfo = await stat(dirPath)
    newestMtimeMs = rootInfo.mtimeMs
  } catch {
    return undefined
  }
  const walk = async (current, depth) => {
    let entries
    try { entries = await readdir(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(current, entry.name)
      const pidMatch = SUBPROCESS_FILE_PID.exec(entry.name)
      if (pidMatch !== null && isPidAlive(Number(pidMatch[1]))) hasLivePid = true
      try {
        const info = await stat(full)
        if (info.mtimeMs > newestMtimeMs) newestMtimeMs = info.mtimeMs
        if (entry.isFile()) bytes += info.size
        else if (entry.isDirectory() && depth < maxDepth) await walk(full, depth + 1)
      } catch {
        // Ignore concurrent removals or unreadable entries.
      }
    }
  }
  await walk(dirPath, 0)
  return { bytes, newestMtimeMs, hasLivePid }
}

/** Remove stale orphaned dsh-subprocess-* and dsh-spill-* directories under tempRoot. */
export async function pruneOrphanedTempDirs(options = {}) {
  const tempRoot = options.tempRoot ?? tmpdir()
  const now = options.now ?? Date.now()
  const maxAgeMs = options.tempMaxAgeMs ?? DEFAULT_TEMP_MAX_AGE_MS
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  let entries
  try { entries = await readdir(tempRoot, { withFileTypes: true }) } catch { return { removedDirs: 0, reclaimedBytes: 0 } }
  let removedDirs = 0
  let reclaimedBytes = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !TEMP_DIR_PATTERN.test(entry.name)) continue
    const full = join(tempRoot, entry.name)
    const measured = await measureDir(full, 2, isPidAlive)
    if (measured === undefined || measured.hasLivePid || (now - measured.newestMtimeMs) < maxAgeMs) continue
    try {
      await rm(full, { recursive: true, force: true })
      removedDirs++
      reclaimedBytes += measured.bytes
    } catch {
      // Locked handle or permission boundary; skip until next startup.
    }
  }
  return { removedDirs, reclaimedBytes }
}

/** Bound DSH_DIAGNOSTICS growth: prune reports, rotate oversized ndjson logs, trim expired dead-PID memory-runs. */
export async function pruneDiagnosticsDir(diagnosticsDir, options = {}) {
  if (typeof diagnosticsDir !== 'string' || diagnosticsDir.length === 0) {
    return { removedReports: 0, rotatedLogs: 0, removedRuns: 0, reclaimedBytes: 0 }
  }
  const now = options.now ?? Date.now()
  const maxReports = options.maxReports ?? DEFAULT_MAX_REPORTS
  const reportMaxAgeMs = options.reportMaxAgeMs ?? DEFAULT_REPORT_MAX_AGE_MS
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES
  const maxMemoryRuns = options.maxMemoryRuns ?? DEFAULT_MAX_MEMORY_RUNS
  const memoryRunMaxAgeMs = options.memoryRunMaxAgeMs ?? DEFAULT_MEMORY_RUN_MAX_AGE_MS
  const memoryRunMinAgeMs = options.memoryRunMinAgeMs ?? DEFAULT_MEMORY_RUN_MIN_AGE_MS
  const maxMemoryRunsBytes = options.maxMemoryRunsBytes ?? DEFAULT_MAX_MEMORY_RUNS_BYTES
  const keepMemoryRuns = options.keepMemoryRuns === true
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  let removedReports = 0, rotatedLogs = 0, removedRuns = 0, reclaimedBytes = 0
  let topEntries
  try { topEntries = await readdir(diagnosticsDir, { withFileTypes: true }) } catch { return { removedReports, rotatedLogs, removedRuns, reclaimedBytes } }

  const reports = []
  for (const entry of topEntries) {
    if (!entry.isFile() || !REPORT_FILE_PATTERN.test(entry.name)) continue
    const full = join(diagnosticsDir, entry.name)
    try {
      const info = await stat(full)
      reports.push({ full, mtimeMs: info.mtimeMs, size: info.size })
    } catch { /* vanished */ }
  }
  reports.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (let i = 0; i < reports.length; i++) {
    const item = reports[i]
    if (i < maxReports && (now - item.mtimeMs) < reportMaxAgeMs) continue
    try { await rm(item.full, { force: true }); removedReports++; reclaimedBytes += item.size } catch { /* locked */ }
  }

  for (const logName of ROTATED_DIAGNOSTIC_LOGS) {
    const logPath = join(diagnosticsDir, logName)
    try {
      const info = await stat(logPath)
      if (!info.isFile() || info.size <= maxLogBytes) continue
      const rotated = `${logPath}.1`
      await rm(rotated, { force: true }).catch(() => undefined)
      await rename(logPath, rotated)
      rotatedLogs++
    } catch { /* absent or locked */ }
  }

  if (!keepMemoryRuns) {
    const runsRoot = join(diagnosticsDir, 'memory-runs')
    let runEntries = []
    try { runEntries = await readdir(runsRoot, { withFileTypes: true }) } catch { runEntries = [] }
    const candidates = []
    let totalRunBytes = 0
    for (const entry of runEntries) {
      if (!entry.isDirectory()) continue
      const match = MEMORY_RUN_DIR_PATTERN.exec(entry.name)
      if (match === null) continue
      const pid = Number(match[1])
      const full = join(runsRoot, entry.name)
      const measured = await measureDir(full, 1, () => false)
      if (measured === undefined) continue
      totalRunBytes += measured.bytes
      if (isPidAlive(pid)) continue
      candidates.push({ full, mtimeMs: measured.newestMtimeMs, bytes: measured.bytes })
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const remaining = []
    for (let i = 0; i < candidates.length; i++) {
      const run = candidates[i]
      const age = now - run.mtimeMs
      if (age >= memoryRunMaxAgeMs || (i >= maxMemoryRuns && age >= memoryRunMinAgeMs)) {
        try { await rm(run.full, { recursive: true, force: true }); removedRuns++; reclaimedBytes += run.bytes; totalRunBytes -= run.bytes; continue } catch { /* keep */ }
      }
      remaining.push(run)
    }
    if (totalRunBytes > maxMemoryRunsBytes) {
      for (let i = remaining.length - 1; i >= 0 && totalRunBytes > maxMemoryRunsBytes; i--) {
        const run = remaining[i]
        if ((now - run.mtimeMs) < memoryRunMinAgeMs) continue
        try { await rm(run.full, { recursive: true, force: true }); removedRuns++; reclaimedBytes += run.bytes; totalRunBytes -= run.bytes } catch { /* locked */ }
      }
    }
  }
  return { removedReports, rotatedLogs, removedRuns, reclaimedBytes }
}

/** Run both temp and diagnostics hygiene once, swallowing any unexpected error. */
export async function runHostDiskHygiene(options = {}) {
  const temp = await pruneOrphanedTempDirs(options).catch(() => ({ removedDirs: 0, reclaimedBytes: 0 }))
  const diagnostics = await pruneDiagnosticsDir(options.diagnosticsDir, options).catch(() => ({
    removedReports: 0, rotatedLogs: 0, removedRuns: 0, reclaimedBytes: 0,
  }))
  return { temp, diagnostics }
}
