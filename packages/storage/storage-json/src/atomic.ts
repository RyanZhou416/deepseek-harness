/**
 * Atomic whole-file replacement for the JSON backend.
 *
 * Publish protocol: write a same-directory temp file, fsync it, then
 * `rename()` over the target. Rename is an atomic replace on POSIX and on
 * Windows (libuv maps it to `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)`),
 * and replacement is the intended semantic here — unlike the session-log
 * backend's link()+unlink() no-clobber protocol, a unit file has exactly one
 * writer per process and last-write-wins is correct. Transient rename locks
 * (`EPERM`/`EACCES`/`EBUSY`, common on Windows when indexers or antivirus hold
 * the target briefly) are retried with short bounded backoff before failing.
 * After the rename the parent directory is fsynced on POSIX so the new entry
 * is crash-durable.
 * @module @deepseek-ai/dsh-storage-json/src/atomic
 */

import { open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100] as const

/**
 * Rename `source` over `target`, retrying bounded transient lock errors
 * (`EPERM`/`EACCES`/`EBUSY`) before propagating the failure.
 * @param source - Temporary file path.
 * @param target - Destination file path.
 * @param doRename - Rename implementation, injectable for unit tests.
 * @param retryDelaysMs - Backoff delays in milliseconds for each retry.
 * @returns resolution once the rename succeeds.
 */
export async function renameWithRetry(
  source: string,
  target: string,
  doRename: (from: string, to: string) => Promise<void> = rename,
  retryDelaysMs: readonly number[] = RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const delayMs = retryDelaysMs[attempt]
      if (delayMs === undefined || code === undefined || !TRANSIENT_RENAME_CODES.has(code)) throw error
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/**
 * Durably replace `path` with `data`.
 * @param path - Absolute target file path.
 * @param data - Full new file content.
 * @returns resolution after the replacement is crash-durable.
 */
export async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(tmp, path)
    await fsyncDirectory(dirname(path))
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/**
 * Persist directory-entry changes on POSIX; skip this unsupported operation on Windows.
 * @param path - Absolute directory path.
 * @returns resolution after the directory is synced, or immediately on Windows.
 */
/* v8 ignore start -- Windows rejects O_RDONLY directory opens; POSIX coverage exercises this. */
export async function fsyncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
/* v8 ignore stop */
