/**
 * Persistent `worker_threads` pool for offloading heavy Zstandard decompression
 * and JSONL `JSON.parse` cold reads off the Host event loop.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/decode-worker-pool
 */

import { fileURLToPath } from 'node:url'
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import { decodeStoredLogPayload, type DecodedStoredLogPayload } from './decode-log.ts'
import type { JsonlCompression } from './format.ts'
import { readJsonlTailWindow, type JsonlTailWindow } from './window.ts'

/** Logs at or above this physical size offload decoding to the worker pool. */
export const MIN_OFFLOAD_DECODE_BYTES = 256 * 1024
/**
 * Maximum physical size for full-log zstd worker offload. Larger compressed logs
 * expand to hundreds of thousands of events whose structured-clone transfer back
 * across `MessagePort` stalls the main thread and spikes native ArrayBuffer RAM
 * worse than cooperative 16 ms in-process decoding.
 */
export const MAX_OFFLOAD_FULL_ZSTD_BYTES = 2 * 1024 * 1024
/** Maximum physical size for full-log plain JSONL worker offload. */
export const MAX_OFFLOAD_FULL_PLAIN_BYTES = 8 * 1024 * 1024
/**
 * Maximum physical size for tail-window worker offload. Tail windows return a
 * bounded event slice, so the upper bound only caps the synchronous input copy.
 */
export const MAX_OFFLOAD_TAIL_BYTES = 32 * 1024 * 1024
/** Default maximum decode worker threads per JSONL persistence instance. */
const DEFAULT_POOL_SIZE = 2

/**
 * Decide whether a full-log decode should run in the worker pool instead of the
 * cooperative main-thread decoder.
 * @param byteLength - physical log byte length.
 * @param compression - physical encoding of the log.
 * @returns true when the log sits inside the worker offload window.
 */
export function shouldOffloadFullDecode(byteLength: number, compression: JsonlCompression): boolean {
  const maxBytes = compression === 'zstd' ? MAX_OFFLOAD_FULL_ZSTD_BYTES : MAX_OFFLOAD_FULL_PLAIN_BYTES
  return byteLength >= MIN_OFFLOAD_DECODE_BYTES && byteLength <= maxBytes
}

/**
 * Decide whether a tail-window scan should run in the worker pool instead of
 * in-process.
 * @param byteLength - physical log byte length.
 * @returns true when the log sits inside the tail-window offload window.
 */
export function shouldOffloadTailWindow(byteLength: number): boolean {
  return byteLength >= MIN_OFFLOAD_DECODE_BYTES && byteLength <= MAX_OFFLOAD_TAIL_BYTES
}

interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly payload?: DecodedStoredLogPayload
  readonly window?: JsonlTailWindow | undefined
  readonly errorKind?: string
  readonly message?: string
}

interface PendingJob {
  readonly resolve: (reply: WorkerReply) => void
  readonly reject: (reason: Error) => void
}

interface WorkerSlot {
  readonly worker: Worker
  readonly pending: Map<number, PendingJob>
  inFlight: number
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(toError(signal.reason))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(toError(signal.reason)) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(toError(error))
      },
    )
  })
}

function copyToTransferableArrayBuffer(buffer: Buffer): ArrayBuffer {
  const copy = new Uint8Array(buffer.byteLength)
  copy.set(buffer)
  return copy.buffer
}

function workerSpawn(): { readonly entry: string | URL; readonly options: WorkerOptions } {
  /* v8 ignore next 6 -- built-worker coverage owns the bundled path. */
  if (!import.meta.url.endsWith('.ts')) {
    return {
      entry: fileURLToPath(new URL('./decode-worker.cjs', import.meta.url)),
      options: { execArgv: [] },
    }
  }
  const workerEntry = new URL('./decode-worker.ts', import.meta.url)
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
 * Bounded worker-thread pool decoding large JSONL / Zstandard session logs
 * without blocking the Host main thread.
 */
export class JsonlDecodeWorkerPool {
  private readonly workers: WorkerSlot[] = []
  private nextJobId = 1
  private disposed = false
  private unavailable = false

  /**
   * @param poolSize - maximum worker threads spawned lazily.
   */
  constructor(private readonly poolSize = DEFAULT_POOL_SIZE) {}

  /**
   * Decode a full current-generation log buffer in a worker thread, falling back
   * in-process when worker threads are unavailable on the current platform.
   * @param buffer - complete log bytes.
   * @param compression - physical encoding.
   * @param signal - optional cancellation signal.
   * @returns decoded payload matching {@link decodeStoredLogPayload}.
   */
  async decodeStoredLog(
    buffer: Buffer,
    compression: JsonlCompression,
    signal?: AbortSignal,
  ): Promise<DecodedStoredLogPayload> {
    signal?.throwIfAborted()
    if (this.disposed || this.unavailable || !shouldOffloadFullDecode(buffer.byteLength, compression)) {
      return decodeStoredLogPayload(buffer, compression, signal, true)
    }
    let slot: WorkerSlot
    try {
      slot = this.pickWorker()
    } catch {
      this.unavailable = true
      return decodeStoredLogPayload(buffer, compression, signal, true)
    }
    const transferred = copyToTransferableArrayBuffer(buffer)
    const reply = await awaitWithAbort(
      this.dispatch(slot, { op: 'decode-log', buffer: transferred, compression }, [transferred]),
      signal,
    )
    if (!reply.ok) {
      if (reply.errorKind === 'SessionFormatUnsupportedError') {
        throw new SessionFormatUnsupportedError(reply.message ?? 'unsupported session log format')
      }
      throw new Error(reply.message ?? 'jsonl decode worker failed')
    }
    if (reply.payload === undefined) throw new Error('jsonl decode worker returned empty payload')
    return reply.payload
  }

  /**
   * Decode a trailing history window from a large log buffer in a worker thread.
   * @param buffer - complete log bytes.
   * @param compression - physical encoding.
   * @param headerValue - parsed physical header object.
   * @param headerLine - raw physical header line.
   * @param maxEvents - maximum trailing events to return.
   * @param signal - optional cancellation signal.
   * @returns decoded tail window or undefined when the file cannot supply one.
   */
  async readTailWindow(
    buffer: Buffer,
    compression: JsonlCompression,
    headerValue: unknown,
    headerLine: string,
    maxEvents: number,
    signal?: AbortSignal,
  ): Promise<JsonlTailWindow | undefined> {
    signal?.throwIfAborted()
    if (this.disposed || this.unavailable || !shouldOffloadTailWindow(buffer.byteLength)) {
      return readJsonlTailWindow(buffer, compression, headerValue, headerLine, maxEvents, signal)
    }
    let slot: WorkerSlot
    try {
      slot = this.pickWorker()
    } catch {
      this.unavailable = true
      return readJsonlTailWindow(buffer, compression, headerValue, headerLine, maxEvents, signal)
    }
    const transferred = copyToTransferableArrayBuffer(buffer)
    const reply = await awaitWithAbort(
      this.dispatch(slot, {
        op: 'read-tail-window',
        buffer: transferred,
        compression,
        headerValue,
        headerLine,
        maxEvents,
      }, [transferred]),
      signal,
    )
    if (!reply.ok) throw new Error(reply.message ?? 'jsonl tail-window worker failed')
    return reply.window
  }

  /** Terminate all active decode workers. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const slots = this.workers.splice(0)
    await Promise.allSettled(slots.map(async (slot) => {
      for (const pending of slot.pending.values()) {
        pending.reject(new Error('jsonl decode worker pool disposed'))
      }
      slot.pending.clear()
      await slot.worker.terminate()
    }))
  }

  private pickWorker(): WorkerSlot {
    if (this.workers.length < this.poolSize) {
      const idle = this.workers.find(slot => slot.inFlight === 0)
      if (idle !== undefined) return idle
      const spawned = this.spawnWorker()
      this.workers.push(spawned)
      return spawned
    }
    let best = this.workers[0]
    if (best === undefined) {
      const spawned = this.spawnWorker()
      this.workers.push(spawned)
      return spawned
    }
    for (const candidate of this.workers) {
      if (candidate.inFlight < best.inFlight) best = candidate
    }
    return best
  }

  private spawnWorker(): WorkerSlot {
    const { entry, options } = workerSpawn()
    const worker = new Worker(entry, options)
    worker.unref()
    const slot: WorkerSlot = { worker, pending: new Map(), inFlight: 0 }
    worker.on('message', (reply: WorkerReply) => {
      const job = slot.pending.get(reply.id)
      if (job === undefined) return
      slot.pending.delete(reply.id)
      slot.inFlight = Math.max(0, slot.inFlight - 1)
      if (slot.inFlight === 0) slot.worker.unref()
      job.resolve(reply)
    })
    const failSlot = (cause: Error): void => {
      const idx = this.workers.indexOf(slot)
      if (idx >= 0) this.workers.splice(idx, 1)
      for (const job of slot.pending.values()) job.reject(cause)
      slot.pending.clear()
      slot.inFlight = 0
    }
    worker.on('error', (error) => { failSlot(toError(error)) })
    worker.on('exit', (code) => {
      if (!this.disposed) failSlot(new Error(`jsonl decode worker exited unexpectedly (code ${String(code)})`))
    })
    return slot
  }

  private dispatch(
    slot: WorkerSlot,
    message: Record<string, unknown>,
    transferList: readonly ArrayBuffer[],
  ): Promise<WorkerReply> {
    const id = this.nextJobId++
    if (slot.inFlight === 0) slot.worker.ref()
    slot.inFlight += 1
    return new Promise<WorkerReply>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject })
      slot.worker.postMessage({ ...message, id }, transferList)
    })
  }
}
