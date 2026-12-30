/**
 * Off-main-thread image read and WebP preview worker pool backed by
 * `node:worker_threads`, an in-memory LRU cache, and a disk preview cache.
 * @module @deepseek-ai/dsh-attachment-local/preview-worker-pool
 */

import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

/** Maximum bytes held in the in-memory preview LRU cache. */
const MAX_MEMORY_CACHE_BYTES = 48 * 1024 * 1024
/** Default WebP preview quality (fast encode, visually sharp for chat display). */
const PREVIEW_WEBP_QUALITY = 82
/** Default number of lazily started image worker threads. */
const DEFAULT_POOL_SIZE = 2
/** Source files smaller than this threshold are served verbatim without re-encoding. */
const MIN_PREVIEW_SOURCE_BYTES = 128 * 1024

/** Encoded image bytes paired with their HTTP Content-Type. */
export interface BinaryImagePayload {
  readonly data: Uint8Array
  readonly mediaType: string
}

interface WorkerJobMessage {
  readonly id: number
  readonly op: 'read-file' | 'render-preview'
  readonly path: string
  readonly cachePath?: string
  readonly maxBytes?: number
  readonly originalBytes?: number
  readonly maxWidth?: number
  readonly quality?: number
}

interface WorkerReplyMessage {
  readonly id: number
  readonly ok: boolean
  readonly buffer?: ArrayBuffer
  readonly code?: string
  readonly message?: string
}

interface PendingJob {
  readonly resolve: (value: Uint8Array | undefined) => void
  readonly reject: (reason: Error) => void
}

interface WorkerSlot {
  readonly worker: Worker
  inFlight: number
  readonly pending: Map<number, PendingJob>
}

const WORKER_SCRIPT = `
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

let sharpFn;
function getSharp() {
  if (sharpFn === undefined) {
    const req = createRequire(workerData.sharpOrigin);
    const loaded = req(workerData.sharpPath);
    sharpFn = typeof loaded === 'function' ? loaded : loaded.default;
    if (typeof sharpFn.cache === 'function') sharpFn.cache(false);
    if (typeof sharpFn.concurrency === 'function') sharpFn.concurrency(2);
  }
  return sharpFn;
}

function toTransferableArrayBuffer(buf) {
  // Native addon buffers (sharp) and pooled Buffer slabs may not be transferable
  // directly; copying into a fresh V8 Uint8Array guarantees zero-copy postMessage.
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy.buffer;
}

async function handleReadFile(msg) {
  const info = await fsp.stat(msg.path);
  if (!info.isFile()) {
    const err = new Error('not a regular file');
    err.code = 'NOT_FILE';
    throw err;
  }
  if (typeof msg.maxBytes === 'number' && info.size > msg.maxBytes) {
    const err = new Error('file exceeds byte limit');
    err.code = 'TOO_LARGE';
    throw err;
  }
  const buf = await fsp.readFile(msg.path);
  return toTransferableArrayBuffer(buf);
}

async function handleRenderPreview(msg) {
  if (msg.cachePath) {
    try {
      const cached = await fsp.readFile(msg.cachePath);
      if (cached.byteLength > 0) return toTransferableArrayBuffer(cached);
    } catch {
      // Cache miss; fall through to generate preview.
    }
  }
  const sharp = getSharp();
  if (typeof msg.path === 'string' && msg.path.toLowerCase().endsWith('.webp')) {
    const meta = await sharp(msg.path, { failOn: 'none', limitInputPixels: false }).metadata();
    if (typeof meta.pages === 'number' && meta.pages > 1) {
      const err = new Error('animated webp skipped');
      err.code = 'PREVIEW_SKIPPED';
      throw err;
    }
  }
  const out = await sharp(msg.path, { failOn: 'none', limitInputPixels: false })
    .rotate()
    .resize({ width: msg.maxWidth, withoutEnlargement: true })
    .webp({ quality: msg.quality || 82, effort: 2 })
    .toBuffer();
  if (typeof msg.originalBytes === 'number' && out.byteLength >= msg.originalBytes) {
    const err = new Error('preview not smaller than source');
    err.code = 'PREVIEW_SKIPPED';
    throw err;
  }
  if (msg.cachePath) {
    const dir = path.dirname(msg.cachePath);
    const tmp = msg.cachePath + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, out);
      await fsp.rename(tmp, msg.cachePath);
    } catch {
      try { await fsp.unlink(tmp); } catch { /* ignore temp cleanup failure */ }
    }
  }
  return toTransferableArrayBuffer(out);
}

parentPort.on('message', async (msg) => {
  try {
    const buffer = msg.op === 'read-file'
      ? await handleReadFile(msg)
      : await handleRenderPreview(msg);
    parentPort.postMessage({ id: msg.id, ok: true, buffer }, [buffer]);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'WORKER_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    parentPort.postMessage({ id: msg.id, ok: false, code, message });
  }
});
`

function resolveSharpPath(): string {
  const req = createRequire(import.meta.url)
  return req.resolve('sharp')
}

function previewCacheKey(sourcePath: string, version: string, maxWidth: number): string {
  return createHash('sha256')
    .update(`${sourcePath}\0${version}\0${String(maxWidth)}\0webp-q${String(PREVIEW_WEBP_QUALITY)}`)
    .digest('hex')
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

/**
 * Dedicated worker-thread pool for image file reads and WebP preview rendering,
 * paired with an in-memory LRU cache and an on-disk preview cache.
 */
export class ImagePreviewWorkerPool {
  private readonly workers: WorkerSlot[] = []
  private readonly memoryCache = new Map<string, Uint8Array>()
  private memoryBytes = 0
  private readonly inflight = new Map<string, Promise<BinaryImagePayload | undefined>>()
  private nextJobId = 1
  private disposed = false
  private sharpPath: string | undefined

  /**
   * @param previewCacheDir - directory holding persisted `.webp` previews.
   * @param poolSize - maximum worker threads to spawn lazily.
   */
  constructor(
    private readonly previewCacheDir: string,
    private readonly poolSize = DEFAULT_POOL_SIZE,
  ) {}

  /**
   * Read a file off the main thread with zero-copy ArrayBuffer transfer.
   * @param filePath - absolute host file path.
   * @param maxBytes - inclusive byte ceiling.
   * @param signal - optional abort signal.
   * @returns file bytes, or undefined when the file does not exist.
   */
  async readFile(
    filePath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    signal?.throwIfAborted()
    if (this.disposed) return undefined
    try {
      return await awaitWithAbort(
        this.dispatch({ op: 'read-file', path: filePath, maxBytes }),
        signal,
      )
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'NOT_FILE')) {
        return undefined
      }
      throw error
    }
  }

  /**
   * Render or retrieve a cached WebP preview for `sourcePath` off the main thread.
   * Skips small files (`< 128 KiB`) and returns `undefined` on any decode error so
   * callers can seamlessly fall back to the original bytes.
   * @param sourcePath - absolute source image path.
   * @param options - target maximum width and file version token.
   * @param signal - optional abort signal.
   * @returns WebP preview payload, or undefined to serve the original.
   */
  async renderPreview(
    sourcePath: string,
    options: { readonly maxWidth: number; readonly version: string; readonly minSourceBytes?: number },
    signal?: AbortSignal,
  ): Promise<BinaryImagePayload | undefined> {
    signal?.throwIfAborted()
    if (this.disposed) return undefined
    const maxWidth = Math.max(64, Math.min(2400, Math.round(options.maxWidth)))
    const key = previewCacheKey(sourcePath, options.version, maxWidth)
    const memHit = this.getMemoryCache(key)
    if (memHit !== undefined) {
      return { data: memHit, mediaType: 'image/webp' }
    }
    let shared = this.inflight.get(key)
    if (shared === undefined) {
      shared = this.computePreview(sourcePath, key, maxWidth, options.minSourceBytes ?? MIN_PREVIEW_SOURCE_BYTES)
      this.inflight.set(key, shared)
      void shared.finally(() => {
        if (this.inflight.get(key) === shared) this.inflight.delete(key)
      })
    }
    return awaitWithAbort(shared, signal)
  }

  /** Terminate all worker threads and clear cached buffers. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.memoryCache.clear()
    this.memoryBytes = 0
    this.inflight.clear()
    const slots = this.workers.splice(0)
    await Promise.allSettled(slots.map(async (slot) => {
      for (const pending of slot.pending.values()) {
        pending.reject(new Error('image preview worker pool disposed'))
      }
      slot.pending.clear()
      await slot.worker.terminate()
    }))
  }

  private async computePreview(
    sourcePath: string,
    key: string,
    maxWidth: number,
    minSourceBytes: number,
  ): Promise<BinaryImagePayload | undefined> {
    let originalBytes: number
    try {
      const info = await stat(sourcePath)
      if (!info.isFile() || info.size < minSourceBytes) return undefined
      originalBytes = info.size
    } catch {
      return undefined
    }
    const cachePath = join(this.previewCacheDir, key.slice(0, 2), `${key}.webp`)
    try {
      const bytes = await this.dispatch({
        op: 'render-preview',
        path: sourcePath,
        cachePath,
        originalBytes,
        maxWidth,
        quality: PREVIEW_WEBP_QUALITY,
      })
      if (bytes === undefined || bytes.byteLength === 0) return undefined
      this.putMemoryCache(key, bytes)
      return { data: bytes, mediaType: 'image/webp' }
    } catch {
      // Any preview generation failure falls back cleanly to original bytes.
      return undefined
    }
  }

  private getMemoryCache(key: string): Uint8Array | undefined {
    const hit = this.memoryCache.get(key)
    if (hit === undefined) return undefined
    // Refresh LRU recency.
    this.memoryCache.delete(key)
    this.memoryCache.set(key, hit)
    return hit
  }

  private putMemoryCache(key: string, bytes: Uint8Array): void {
    if (bytes.byteLength > MAX_MEMORY_CACHE_BYTES / 4) return
    const existing = this.memoryCache.get(key)
    if (existing !== undefined) {
      this.memoryBytes -= existing.byteLength
      this.memoryCache.delete(key)
    }
    this.memoryCache.set(key, bytes)
    this.memoryBytes += bytes.byteLength
    while (this.memoryBytes > MAX_MEMORY_CACHE_BYTES && this.memoryCache.size > 1) {
      const oldestKey = this.memoryCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.memoryCache.get(oldestKey)
      this.memoryCache.delete(oldestKey)
      if (oldest !== undefined) this.memoryBytes -= oldest.byteLength
    }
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
    this.sharpPath ??= resolveSharpPath()
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(WORKER_SCRIPT)}`), {
      execArgv: [],
      workerData: {
        sharpOrigin: import.meta.url,
        sharpPath: this.sharpPath,
      },
    })
    worker.unref()
    const slot: WorkerSlot = {
      worker,
      inFlight: 0,
      pending: new Map(),
    }
    worker.on('message', (reply: WorkerReplyMessage) => {
      const job = slot.pending.get(reply.id)
      if (job === undefined) return
      slot.pending.delete(reply.id)
      slot.inFlight = Math.max(0, slot.inFlight - 1)
      if (slot.inFlight === 0) slot.worker.unref()
      if (reply.ok && reply.buffer !== undefined) {
        job.resolve(new Uint8Array(reply.buffer))
      } else {
        const error = new Error(reply.message ?? 'image worker failed') as Error & { code?: string }
        if (reply.code !== undefined) error.code = reply.code
        job.reject(error)
      }
    })
    const failSlot = (cause: Error): void => {
      const idx = this.workers.indexOf(slot)
      if (idx >= 0) this.workers.splice(idx, 1)
      for (const job of slot.pending.values()) job.reject(cause)
      slot.pending.clear()
      slot.inFlight = 0
    }
    worker.on('error', (error) => {
      failSlot(error instanceof Error ? error : new Error(String(error)))
    })
    worker.on('exit', (code) => {
      if (!this.disposed) failSlot(new Error(`image preview worker exited unexpectedly (code ${String(code)})`))
    })
    return slot
  }

  private dispatch(job: Omit<WorkerJobMessage, 'id'>): Promise<Uint8Array | undefined> {
    const slot = this.pickWorker()
    const id = this.nextJobId++
    if (slot.inFlight === 0) slot.worker.ref()
    slot.inFlight += 1
    return new Promise<Uint8Array | undefined>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject })
      slot.worker.postMessage({ ...job, id })
    })
  }
}
