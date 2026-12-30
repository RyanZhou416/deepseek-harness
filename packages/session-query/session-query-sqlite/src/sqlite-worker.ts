/** Dedicated worker thread owning one SQLite FTS5 search database connection. */

import { parentPort } from 'node:worker_threads'
import type { SQLInputValue } from 'node:sqlite'
import type { JournalMode } from './schema.ts'
import { SqliteIndexHandle, type WorkerReconcileBatch } from './sqlite-worker-ops.ts'

/** Discriminated SQLite command sent from {@link SqliteSearchWorkerClient} to the SQLite worker. */
export type SqliteWorkerRequest =
  | { readonly id: number; readonly op: 'open'; readonly path: string; readonly journalMode: JournalMode }
  | { readonly id: number; readonly op: 'read-state' }
  | { readonly id: number; readonly op: 'commit-reconcile'; readonly batch: WorkerReconcileBatch }
  | { readonly id: number; readonly op: 'query'; readonly sql: string; readonly bindings: readonly SQLInputValue[] }
  | { readonly id: number; readonly op: 'target-observation'; readonly sessionId: string; readonly hasPersistence: boolean }
  | { readonly id: number; readonly op: 'close' }

if (parentPort === null) throw new Error('sqlite search worker requires a parent port')
const port = parentPort
const handle = new SqliteIndexHandle()

port.on('message', (request: SqliteWorkerRequest) => {
  void (async () => {
    try {
      switch (request.op) {
        case 'open': {
          const value = await handle.open(request.path, request.journalMode)
          port.postMessage({ id: request.id, ok: true, value })
          return
        }
        case 'read-state': {
          const value = handle.readIndexState()
          port.postMessage({ id: request.id, ok: true, value })
          return
        }
        case 'commit-reconcile': {
          handle.commitReconcile(request.batch)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'query': {
          const value = handle.query(request.sql, request.bindings)
          port.postMessage({ id: request.id, ok: true, value })
          return
        }
        case 'target-observation': {
          const value = handle.targetObservation(request.sessionId, request.hasPersistence)
          port.postMessage({ id: request.id, ok: true, value })
          return
        }
        case 'close': {
          handle.close()
          port.postMessage({ id: request.id, ok: true })
          port.close()
          return
        }
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      port.postMessage({ id: request.id, ok: false, message, ...(code !== undefined ? { code } : {}) })
    }
  })()
})
