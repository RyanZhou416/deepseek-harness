/** Persistent worker entry for off-main-thread JSONL/Zstandard cold-log and tail-window decoding. */

import { parentPort } from 'node:worker_threads'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import { decodeStoredLogPayload } from './decode-log.ts'
import type { JsonlCompression } from './format.ts'
import { readJsonlTailWindow } from './window.ts'

/** Discriminated decode job sent from {@link JsonlDecodeWorkerPool} to the decode worker. */
export type DecodeWorkerRequest =
  | {
    readonly id: number
    readonly op: 'decode-log'
    readonly buffer: ArrayBuffer
    readonly compression: JsonlCompression
  }
  | {
    readonly id: number
    readonly op: 'read-tail-window'
    readonly buffer: ArrayBuffer
    readonly compression: JsonlCompression
    readonly headerValue: unknown
    readonly headerLine: string
    readonly maxEvents: number
  }

if (parentPort === null) throw new Error('jsonl decode worker requires a parent port')
const port = parentPort

port.on('message', (request: DecodeWorkerRequest) => {
  void (async () => {
    try {
      const buffer = Buffer.from(request.buffer)
      if (request.op === 'decode-log') {
        const payload = await decodeStoredLogPayload(buffer, request.compression, undefined, false)
        port.postMessage({ id: request.id, ok: true, payload })
        return
      }
      const window = await readJsonlTailWindow(
        buffer,
        request.compression,
        request.headerValue,
        request.headerLine,
        request.maxEvents,
      )
      port.postMessage({ id: request.id, ok: true, window })
    } catch (error: unknown) {
      const errorKind = error instanceof SessionFormatUnsupportedError ? 'SessionFormatUnsupportedError' : undefined
      const message = error instanceof Error ? error.message : String(error)
      port.postMessage({ id: request.id, ok: false, errorKind, message })
    }
  })()
})
