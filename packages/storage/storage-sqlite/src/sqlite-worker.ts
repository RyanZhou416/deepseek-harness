/** Dedicated worker thread owning one SQLite KV storage connection. */

import { parentPort } from 'node:worker_threads'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import type { JournalMode } from './schema.ts'
import { SqliteStorageHandle, serializeWorkerError } from './sqlite-worker-ops.ts'

/** Discriminated command sent from {@link SqliteStorageWorkerClient} to the storage worker. */
export type SqliteStorageWorkerRequest =
  | { readonly id: number; readonly op: 'open'; readonly path: string; readonly journalMode: JournalMode }
  | { readonly id: number; readonly op: 'open-unit'; readonly descriptor: KvUnitDescriptor }
  | { readonly id: number; readonly op: 'load-all'; readonly unitName: string }
  | { readonly id: number; readonly op: 'put-record'; readonly unitName: string; readonly table: string; readonly key: string; readonly serialized: string }
  | { readonly id: number; readonly op: 'delete-record'; readonly unitName: string; readonly table: string; readonly key: string }
  | { readonly id: number; readonly op: 'delete-records'; readonly unitName: string; readonly table: string; readonly keys: readonly string[] }
  | { readonly id: number; readonly op: 'set-global'; readonly unitName: string; readonly serialized: string }
  | { readonly id: number; readonly op: 'close-unit'; readonly unitName: string }
  | { readonly id: number; readonly op: 'close' }

if (parentPort === null) throw new Error('sqlite storage worker requires a parent port')
const port = parentPort
const handle = new SqliteStorageHandle()

port.on('message', (request: SqliteStorageWorkerRequest) => {
  void (async () => {
    try {
      switch (request.op) {
        case 'open': {
          await handle.open(request.path, request.journalMode)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'open-unit': {
          handle.openUnit(request.descriptor)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'load-all': {
          const value = await handle.loadAll(request.unitName)
          port.postMessage({ id: request.id, ok: true, value })
          return
        }
        case 'put-record': {
          await handle.putRecord(request.unitName, request.table, request.key, request.serialized)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'delete-record': {
          await handle.deleteRecord(request.unitName, request.table, request.key)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'delete-records': {
          await handle.deleteRecords(request.unitName, request.table, request.keys)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'set-global': {
          await handle.setGlobal(request.unitName, request.serialized)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'close-unit': {
          await handle.closeUnit(request.unitName)
          port.postMessage({ id: request.id, ok: true })
          return
        }
        case 'close': {
          await handle.close()
          port.postMessage({ id: request.id, ok: true })
          port.close()
          return
        }
      }
    } catch (error: unknown) {
      port.postMessage({ id: request.id, ok: false, error: serializeWorkerError(error) })
    }
  })()
})
