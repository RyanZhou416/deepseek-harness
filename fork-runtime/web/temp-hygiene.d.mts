/** Declarations for deferred Host disk hygiene in `temp-hygiene.mjs`. */

export interface DiskHygieneOptions {
  readonly tempRoot?: string
  readonly diagnosticsDir?: string
  readonly now?: number
  readonly tempMaxAgeMs?: number
  readonly maxReports?: number
  readonly reportMaxAgeMs?: number
  readonly maxLogBytes?: number
  readonly maxMemoryRuns?: number
  readonly memoryRunMaxAgeMs?: number
  readonly memoryRunMinAgeMs?: number
  readonly maxMemoryRunsBytes?: number
  readonly keepMemoryRuns?: boolean
  readonly isPidAlive?: (pid: number) => boolean
}

export interface TempPruneResult {
  readonly removedDirs: number
  readonly reclaimedBytes: number
}

export interface DiagnosticsPruneResult {
  readonly removedReports: number
  readonly rotatedLogs: number
  readonly removedRuns: number
  readonly reclaimedBytes: number
}

export interface HostDiskHygieneResult {
  readonly temp: TempPruneResult
  readonly diagnostics: DiagnosticsPruneResult
}

/** Liveness check treating EPERM as alive so elevated or foreign-user PIDs are preserved. */
export function defaultIsPidAlive(pid: number): boolean

/** Remove stale orphaned `dsh-subprocess-*` and `dsh-spill-*` directories under `tempRoot`. */
export function pruneOrphanedTempDirs(options?: DiskHygieneOptions): Promise<TempPruneResult>

/** Bound `DSH_DIAGNOSTICS` growth by pruning reports, rotating oversized logs, and trimming expired dead-PID `memory-runs`. */
export function pruneDiagnosticsDir(
  diagnosticsDir: string | undefined,
  options?: DiskHygieneOptions,
): Promise<DiagnosticsPruneResult>

/** Run both temp and diagnostics hygiene once, swallowing any unexpected error. */
export function runHostDiskHygiene(options?: DiskHygieneOptions): Promise<HostDiskHygieneResult>
