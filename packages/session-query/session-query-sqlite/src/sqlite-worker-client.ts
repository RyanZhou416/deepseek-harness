/**
 * Host-side client for the dedicated SQLite FTS5 search worker thread.
 * @module @deepseek-ai/dsh-session-query-sqlite/sqlite-worker-client
 */

import { fileURLToPath } from 'node:url'
import { Worker, type WorkerOptions } from 'node:worker_threads'
import type { SQLInputValue } from 'node:sqlite'
import type { JournalMode } from './schema.ts'
import type {
  WorkerIndexState,
  WorkerReconcileBatch,
  WorkerSearchRow,
  WorkerTargetObservation,
} from './sqlite-worker-ops.ts'

interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly value?: unknown
  readonly code?: string
  readonly message?: string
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

/**
 * Dedicated worker client owning one SQLite search connection off the Host event loop.
 */
export class SqliteSearchWorkerClient {
  private worker: Worker | undefined
  private readonly pending = new Map<number, PendingCall>()
  private inFlight = 0
  private nextId = 1
  private closed = false

  /**
   * Spawn the worker and open the SQLite FTS5 search index.
   * @param path - database file path or `:memory:`.
   * @param journalMode - SQLite journal mode.
   * @returns initial global generation counter.
   */
  async open(path: string, journalMode: JournalMode): Promise<{ readonly globalGeneration: number }> {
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
        const err = new Error(reply.message ?? 'sqlite search worker operation failed') as Error & { code?: string }
        if (reply.code !== undefined) err.code = reply.code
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
      if (!this.closed) failAll(new Error(`sqlite search worker exited unexpectedly (code ${String(code)})`))
    })
    try {
      return await this.call<{ readonly globalGeneration: number }>({ op: 'open', path, journalMode })
    } catch (error: unknown) {
      await this.close()
      throw error
    }
  }

  /**
   * Read the current persisted/live session metadata and main generation.
   * @returns persisted/live metadata inventories and main generation counter.
   */
  readIndexState(): Promise<WorkerIndexState> {
    return this.call<WorkerIndexState>({ op: 'read-state' })
  }

  /**
   * Commit one atomic FTS5 reconciliation batch on the worker connection.
   * @param batch - pre-extracted session and document writes.
   */
  async commitReconcile(batch: WorkerReconcileBatch): Promise<void> {
    await this.call<void>({ op: 'commit-reconcile', batch })
  }

  /**
   * Execute one FTS5 `MATCH` query on the worker connection.
   * @param sql - prepared SQL query string.
   * @param bindings - positional parameter bindings.
   * @returns ranked search hit rows.
   */
  query(sql: string, bindings: readonly SQLInputValue[]): Promise<WorkerSearchRow[]> {
    return this.call<WorkerSearchRow[]>({ op: 'query', sql, bindings })
  }

  /**
   * Look up one target session's header and generation on the worker connection.
   * @param sessionId - target session id.
   * @param hasPersistence - whether persisted sessions are currently visible.
   * @returns target session observation, or undefined when absent.
   */
  targetObservation(sessionId: string, hasPersistence: boolean): Promise<WorkerTargetObservation | undefined> {
    return this.call<WorkerTargetObservation | undefined>({
      op: 'target-observation',
      sessionId,
      hasPersistence,
    })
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
    for (const job of this.pending.values()) job.reject(new Error('sqlite search worker closed'))
    this.pending.clear()
    this.inFlight = 0
    await worker.terminate()
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    const worker = this.worker
    if (worker === undefined) return Promise.reject(new Error('session-search SQLite index is closed'))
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
