/**
 * Host-side client for the dedicated SQLite KV storage worker thread.
 * @module @deepseek-ai/dsh-storage-sqlite/sqlite-worker-client
 */

import { fileURLToPath } from 'node:url'
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { StorageError, type KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import type { JournalMode } from './schema.ts'
import {
  deserializeWorkerError,
  type SerializedWorkerError,
  type WorkerLoadAllResult,
} from './sqlite-worker-ops.ts'

interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: SerializedWorkerError
}

interface PendingCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function workerSpawn(): { readonly entry: string | URL; readonly options: WorkerOptions } {
  /* v8 ignore next 6 -- built-worker coverage owns the bundled path. */
  if (!import.meta.url.endsWith('.ts')) {
    return {
      entry: fileURLToPath(new URL('./sqlite-worker.cjs', import.meta.url)),
      options: { execArgv: [] },
    }
  }
  const workerEntry = new URL('./sqlite-worker.ts', import.meta.url)
  const bootstrap = [
    `import { register as registerEsm } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}`,
    `import { register as registerCjs } from ${JSON.stringify(import.meta.resolve('tsx/cjs/api'))}`,
    'registerCjs()',
    'registerEsm()',
    `await import(${JSON.stringify(workerEntry.href)})`,
  ].join('\n')
  return {
    entry: new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`),
    options: { execArgv: [] },
  }
}

/** Dedicated worker client owning one SQLite KV storage connection off the Host event loop. */
export class SqliteStorageWorkerClient {
  private worker: Worker | undefined
  private readonly pending = new Map<number, PendingCall>()
  private inFlight = 0
  private nextId = 1
  private closed = false

  /**
   * Spawn the worker and open the SQLite storage database.
   * @param path - filesystem database path or `:memory:`.
   * @param journalMode - validated SQLite journal mode.
   */
  async open(path: string, journalMode: JournalMode): Promise<void> {
    const { entry, options } = workerSpawn()
    const worker = new Worker(entry, options)
    worker.unref()
    this.worker = worker
    worker.on('message', (reply: WorkerReply) => {
      const job = this.pending.get(reply.id)
      if (job === undefined) return
      this.pending.delete(reply.id)
      this.inFlight = Math.max(0, this.inFlight - 1)
      if (this.inFlight === 0) worker.unref()
      if (reply.ok) job.resolve(reply.value)
      else {
        const err = reply.error !== undefined
          ? deserializeWorkerError(reply.error)
          : new Error('sqlite storage worker operation failed')
        job.reject(err)
      }
    })
    const failAll = (cause: Error): void => {
      if (this.worker === worker) this.worker = undefined
      for (const job of this.pending.values()) job.reject(cause)
      this.pending.clear()
      this.inFlight = 0
    }
    worker.on('error', (error) => { failAll(toError(error)) })
    worker.on('exit', (code) => {
      if (!this.closed) failAll(new Error(`sqlite storage worker exited unexpectedly (code ${String(code)})`))
    })
    try {
      await this.call<void>({ op: 'open', path, journalMode })
    } catch (error: unknown) {
      await this.close()
      throw error
    }
  }

  /**
   * Materialize and open one KV unit on the worker connection.
   * @param descriptor - validated unit descriptor.
   */
  async openUnit(descriptor: KvUnitDescriptor): Promise<void> {
    await this.call<void>({ op: 'open-unit', descriptor })
  }

  /**
   * Load and JSON-parse all records and the global slot of one unit.
   * @param unitName - opened unit name.
   * @returns tuple-encoded tables and global value.
   */
  loadAll(unitName: string): Promise<WorkerLoadAllResult> {
    return this.call<WorkerLoadAllResult>({ op: 'load-all', unitName })
  }

  /**
   * Insert or replace one pre-serialized record row.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param key - record key.
   * @param serialized - JSON-serialized record payload.
   */
  async putRecord(unitName: string, table: string, key: string, serialized: string): Promise<void> {
    await this.call<void>({ op: 'put-record', unitName, table, key, serialized })
  }

  /**
   * Delete one record row by key.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param key - record key.
   */
  async deleteRecord(unitName: string, table: string, key: string): Promise<void> {
    await this.call<void>({ op: 'delete-record', unitName, table, key })
  }

  /**
   * Delete a batch of keys inside one `BEGIN IMMEDIATE` transaction.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param keys - keys to delete.
   */
  async deleteRecords(unitName: string, table: string, keys: readonly string[]): Promise<void> {
    await this.call<void>({ op: 'delete-records', unitName, table, keys })
  }

  /**
   * Upsert one pre-serialized unit global slot.
   * @param unitName - opened unit name.
   * @param serialized - JSON-serialized global payload.
   */
  async setGlobal(unitName: string, serialized: string): Promise<void> {
    await this.call<void>({ op: 'set-global', unitName, serialized })
  }

  /**
   * Close one open unit inside the worker.
   * @param unitName - unit name to close.
   */
  async closeUnit(unitName: string): Promise<void> {
    await this.call<void>({ op: 'close-unit', unitName })
  }

  /** Close the SQLite database cleanly and terminate the worker thread. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const worker = this.worker
    if (worker === undefined) return
    try {
      await this.call<void>({ op: 'close' })
    } catch (_closeFailed) {
      // Proceed to terminate the worker even if graceful close failed.
    }
    this.worker = undefined
    for (const job of this.pending.values()) job.reject(new StorageError('closed', 'sqlite storage backend is closed'))
    this.pending.clear()
    this.inFlight = 0
    await worker.terminate()
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    const worker = this.worker
    if (worker === undefined) return Promise.reject(new StorageError('closed', 'sqlite storage backend is closed'))
    const id = this.nextId++
    if (this.inFlight === 0) worker.ref()
    this.inFlight += 1
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => { resolve(value as T) },
        reject,
      })
      worker.postMessage({ ...payload, id })
    })
  }
}
