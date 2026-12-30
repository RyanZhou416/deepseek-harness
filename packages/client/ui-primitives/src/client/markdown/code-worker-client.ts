/**
 * Browser Web Worker pool offloading heavy Shiki syntax highlighting and Myers
 * diff computation from the UI thread, with LRU caching and synchronous fallback.
 */
import { useEffect, useMemo, useState } from 'react'
import workerSource from './code-worker.ts?raw'
import type { LanguageRegistration } from 'shiki/core'
import {
  buildDiffRows, buildFallbackDiffRows, type DiffHunk, type DiffRow,
} from '../diff-rows.ts'
import type { CodeWorkerRequest, CodeWorkerResponse } from './code-worker.ts'
import {
  cacheHighlightHtml, cacheHighlightLines, highlightLines, highlightToHtml,
  peekHighlightHtml, peekHighlightLines, readyGrammarDefinition,
  type HighlightSpan,
} from './highlight.ts'

/** Highlight blocks shorter than this run synchronously (< 0.3 ms) with zero flash. */
export const WORKER_HIGHLIGHT_MIN_CHARS = 1024
/** Diffs shorter than this run synchronously (< 0.3 ms) with zero flash. */
export const WORKER_DIFF_MIN_CHARS = 2048
/** Maximum concurrent browser Web Workers in the code/diff pool. */
const MAX_WORKERS = 2
/** Maximum cached diff-row computations kept in the client LRU. */
const DIFF_CACHE_MAX = 128

/** Minimal Worker surface required by {@link CodeWorkerPool}. */
export interface WorkerLike {
  onmessage: ((event: MessageEvent<CodeWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: CodeWorkerRequest): void
  terminate(): void
}

interface PendingJob {
  readonly resolve: (value: CodeWorkerResponse) => void
  readonly reject: (reason: Error) => void
}

interface WorkerSlot {
  readonly worker: WorkerLike
  readonly loadedLangs: Set<string>
  readonly pending: Map<number, PendingJob>
  inFlight: number
}

function isBundledWorkerSource(source: string): boolean {
  return source.length > 0 && !source.includes('export interface ')
}

function canUseBrowserWorkers(): boolean {
  return typeof Worker === 'function'
    && typeof Blob === 'function'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
    && isBundledWorkerSource(workerSource)
}

function createBrowserWorker(): WorkerLike {
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
  const worker = new Worker(url, { name: 'dsh-code-worker' })
  URL.revokeObjectURL(url)
  return worker
}

function diffCacheKey(diffs: readonly DiffHunk[]): string {
  let key = ''
  for (const diff of diffs) {
    key += `${diff.path}\0${diff.oldText ?? ''}\0${diff.newText}\u0001`
  }
  return key
}

function diffTotalChars(diffs: readonly DiffHunk[]): number {
  let total = 0
  for (const diff of diffs) {
    total += (diff.oldText?.length ?? 0) + diff.newText.length
  }
  return total
}

/**
 * Bounded pool of persistent Web Workers for Shiki highlighting and Myers diffs.
 */
export class CodeWorkerPool {
  private readonly slots: WorkerSlot[] = []
  private readonly inflightHtml = new Map<string, Promise<string | undefined>>()
  private readonly inflightLines = new Map<string, Promise<HighlightSpan[][] | undefined>>()
  private readonly inflightDiff = new Map<string, Promise<DiffRow[]>>()
  private readonly diffCache = new Map<string, DiffRow[]>()
  private nextId = 1
  private unavailable = false

  /**
   * @param createWorker - optional factory overriding browser Worker creation (for tests).
   * @param poolSize - maximum workers to spawn lazily.
   */
  constructor(
    private readonly createWorker: () => WorkerLike = createBrowserWorker,
    private readonly poolSize = MAX_WORKERS,
  ) {}

  /**
   * Whether the worker pool is currently usable.
   * @returns true when worker creation has not failed.
   */
  isAvailable(): boolean {
    return !this.unavailable
  }

  /**
   * Read a cached diff-row result synchronously if present.
   * @param diffs - edit hunks to look up.
   * @returns cached diff rows, or undefined on miss.
   */
  peekDiffRows(diffs: readonly DiffHunk[]): DiffRow[] | undefined {
    const key = diffCacheKey(diffs)
    const hit = this.diffCache.get(key)
    if (hit === undefined) return undefined
    this.diffCache.delete(key)
    this.diffCache.set(key, hit)
    return hit
  }

  /**
   * Highlight `code` to HTML in a background Worker, caching the result in the
   * shared highlight LRU and deduplicating concurrent identical requests.
   * @param code - source text.
   * @param resolvedLang - canonical shiki grammar id.
   * @param grammar - serialized grammar registration sent once per Worker.
   * @returns highlighted HTML string, or undefined on failure.
   */
  highlightHtml(
    code: string,
    resolvedLang: string,
    grammar: LanguageRegistration[],
  ): Promise<string | undefined> {
    const cached = peekHighlightHtml(code, resolvedLang)
    if (cached !== undefined) return Promise.resolve(cached)
    const key = `${resolvedLang}\0${code}`
    const existing = this.inflightHtml.get(key)
    if (existing !== undefined) return existing
    const job = this.dispatchHighlight('highlight-html', code, resolvedLang, grammar)
      .then((reply) => {
        if (reply.ok && 'html' in reply) {
          cacheHighlightHtml(code, resolvedLang, reply.html)
          return reply.html
        }
        return undefined
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.inflightHtml.get(key) === job) this.inflightHtml.delete(key)
      })
    this.inflightHtml.set(key, job)
    return job
  }

  /**
   * Tokenize `code` into per-line spans in a background Worker.
   * @param code - source text.
   * @param resolvedLang - canonical shiki grammar id.
   * @param grammar - serialized grammar registration sent once per Worker.
   * @returns per-line HighlightSpan arrays, or undefined on failure.
   */
  highlightLines(
    code: string,
    resolvedLang: string,
    grammar: LanguageRegistration[],
  ): Promise<HighlightSpan[][] | undefined> {
    const cached = peekHighlightLines(code, resolvedLang)
    if (cached !== undefined) return Promise.resolve(cached)
    const key = `${resolvedLang}\0${code}`
    const existing = this.inflightLines.get(key)
    if (existing !== undefined) return existing
    const job = this.dispatchHighlight('highlight-lines', code, resolvedLang, grammar)
      .then((reply) => {
        if (reply.ok && 'lines' in reply) {
          cacheHighlightLines(code, resolvedLang, reply.lines)
          return reply.lines
        }
        return undefined
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.inflightLines.get(key) === job) this.inflightLines.delete(key)
      })
    this.inflightLines.set(key, job)
    return job
  }

  /**
   * Compute Myers diff rows for `diffs` in a background Worker.
   * @param diffs - edit hunks.
   * @returns flattened diff rows.
   */
  computeDiffRows(diffs: DiffHunk[]): Promise<DiffRow[]> {
    const cached = this.peekDiffRows(diffs)
    if (cached !== undefined) return Promise.resolve(cached)
    const key = diffCacheKey(diffs)
    const existing = this.inflightDiff.get(key)
    if (existing !== undefined) return existing
    const job = this.dispatch({ op: 'diff-rows', diffs })
      .then((reply) => {
        if (reply.ok && 'rows' in reply) {
          this.putDiffCache(key, reply.rows)
          return reply.rows
        }
        return buildDiffRows(diffs)
      })
      .catch(() => buildDiffRows(diffs))
      .finally(() => {
        if (this.inflightDiff.get(key) === job) this.inflightDiff.delete(key)
      })
    this.inflightDiff.set(key, job)
    return job
  }

  /** Terminate all active workers and clear caches. */
  dispose(): void {
    this.diffCache.clear()
    this.inflightHtml.clear()
    this.inflightLines.clear()
    this.inflightDiff.clear()
    for (const slot of this.slots.splice(0)) {
      for (const pending of slot.pending.values()) pending.reject(new Error('code worker pool disposed'))
      slot.pending.clear()
      slot.worker.terminate()
    }
  }

  private putDiffCache(key: string, rows: DiffRow[]): void {
    this.diffCache.delete(key)
    this.diffCache.set(key, rows)
    if (this.diffCache.size > DIFF_CACHE_MAX) {
      const oldest = this.diffCache.keys().next().value
      if (oldest !== undefined) this.diffCache.delete(oldest)
    }
  }

  private pickSlot(preferredLang?: string): WorkerSlot {
    if (preferredLang !== undefined) {
      const warmIdle = this.slots.find(slot => slot.inFlight === 0 && slot.loadedLangs.has(preferredLang))
      if (warmIdle !== undefined) return warmIdle
    }
    if (this.slots.length < this.poolSize) {
      const idle = this.slots.find(slot => slot.inFlight === 0)
      if (idle !== undefined) return idle
      const spawned = this.spawnSlot()
      this.slots.push(spawned)
      return spawned
    }
    let best = this.slots[0]
    if (best === undefined) {
      const spawned = this.spawnSlot()
      this.slots.push(spawned)
      return spawned
    }
    for (const candidate of this.slots) {
      if (candidate.inFlight < best.inFlight) best = candidate
    }
    return best
  }

  private spawnSlot(): WorkerSlot {
    let worker: WorkerLike
    try {
      worker = this.createWorker()
    } catch (error: unknown) {
      this.unavailable = true
      throw error instanceof Error ? error : new Error(String(error))
    }
    const slot: WorkerSlot = {
      worker,
      loadedLangs: new Set(),
      pending: new Map(),
      inFlight: 0,
    }
    worker.onmessage = (event: MessageEvent<CodeWorkerResponse>) => {
      const reply = event.data
      const job = slot.pending.get(reply.id)
      if (job === undefined) return
      slot.pending.delete(reply.id)
      slot.inFlight = Math.max(0, slot.inFlight - 1)
      job.resolve(reply)
    }
    worker.onerror = () => {
      const idx = this.slots.indexOf(slot)
      if (idx >= 0) this.slots.splice(idx, 1)
      const failure = new Error('code worker crashed')
      for (const job of slot.pending.values()) job.reject(failure)
      slot.pending.clear()
      slot.inFlight = 0
      worker.terminate()
    }
    return slot
  }

  private dispatchHighlight(
    op: 'highlight-html' | 'highlight-lines',
    code: string,
    lang: string,
    grammar: LanguageRegistration[],
  ): Promise<CodeWorkerResponse> {
    const slot = this.pickSlot(lang)
    const needsGrammar = !slot.loadedLangs.has(lang)
    if (needsGrammar) slot.loadedLangs.add(lang)
    const id = this.nextId++
    slot.inFlight += 1
    return new Promise<CodeWorkerResponse>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject })
      slot.worker.postMessage({
        id,
        op,
        code,
        lang,
        ...(needsGrammar ? { grammar } : {}),
      })
    })
  }

  private dispatch(request: { readonly op: 'diff-rows'; readonly diffs: DiffHunk[] }): Promise<CodeWorkerResponse> {
    const slot = this.pickSlot()
    const id = this.nextId++
    slot.inFlight += 1
    return new Promise<CodeWorkerResponse>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject })
      slot.worker.postMessage({ ...request, id })
    })
  }
}

let sharedPool: CodeWorkerPool | undefined

function getPool(): CodeWorkerPool | undefined {
  if (!canUseBrowserWorkers()) return undefined
  sharedPool ??= new CodeWorkerPool()
  return sharedPool.isAvailable() ? sharedPool : undefined
}

/**
 * Highlight a settled code block into Shiki HTML, running small blocks
 * synchronously and offloading large blocks (`>= 1 KiB`) to the Web Worker pool.
 * @param code - source code text.
 * @param lang - language hint.
 * @param enabled - whether highlighting is active (viewport gate / settled arm).
 * @param loaded - reactive grammar load counter.
 * @returns highlighted HTML string, or undefined while loading/off-thread.
 */
export function useAsyncHighlightHtml(
  code: string,
  lang: string | undefined,
  enabled: boolean,
  loaded: number,
): string | undefined {
  const pool = enabled && code.length >= WORKER_HIGHLIGHT_MIN_CHARS ? getPool() : undefined
  const ready = useMemo(
    () => (enabled ? readyGrammarDefinition(lang) : undefined),
    [enabled, lang, loaded],
  )
  const syncHtml = useMemo(() => {
    if (!enabled || ready === undefined) return undefined
    if (pool === undefined) return highlightToHtml(code, lang)
    return peekHighlightHtml(code, ready.resolved)
  }, [code, enabled, lang, pool, ready])
  const [asyncResult, setAsyncResult] = useState<{ key: string; html: string } | undefined>(undefined)
  const cacheKey = ready === undefined ? '' : `${ready.resolved}\0${code}`

  useEffect(() => {
    if (!enabled || pool === undefined || ready === undefined || syncHtml !== undefined) return
    let live = true
    void pool.highlightHtml(code, ready.resolved, ready.grammar).then((html) => {
      if (live && html !== undefined) setAsyncResult({ key: cacheKey, html })
    })
    return () => { live = false }
  }, [cacheKey, code, enabled, pool, ready, syncHtml])

  if (syncHtml !== undefined) return syncHtml
  return asyncResult?.key === cacheKey ? asyncResult.html : undefined
}

/**
 * Tokenize a code block into per-line spans, running small blocks synchronously
 * and offloading large blocks (`>= 1 KiB`) to the Web Worker pool.
 * @param code - source code text.
 * @param lang - language hint.
 * @param enabled - whether highlighting is active.
 * @param loaded - reactive grammar load counter.
 * @returns per-line HighlightSpan arrays, or undefined while loading/off-thread.
 */
export function useAsyncHighlightLines(
  code: string,
  lang: string | undefined,
  enabled: boolean,
  loaded: number,
): HighlightSpan[][] | undefined {
  const pool = enabled && code.length >= WORKER_HIGHLIGHT_MIN_CHARS ? getPool() : undefined
  const ready = useMemo(
    () => (enabled ? readyGrammarDefinition(lang) : undefined),
    [enabled, lang, loaded],
  )
  const syncLines = useMemo(() => {
    if (!enabled || ready === undefined) return undefined
    if (pool === undefined) return highlightLines(code, lang)
    return peekHighlightLines(code, ready.resolved)
  }, [code, enabled, lang, pool, ready])
  const [asyncResult, setAsyncResult] = useState<{ key: string; lines: HighlightSpan[][] } | undefined>(undefined)
  const cacheKey = ready === undefined ? '' : `${ready.resolved}\0${code}`

  useEffect(() => {
    if (!enabled || pool === undefined || ready === undefined || syncLines !== undefined) return
    let live = true
    void pool.highlightLines(code, ready.resolved, ready.grammar).then((lines) => {
      if (live && lines !== undefined) setAsyncResult({ key: cacheKey, lines })
    })
    return () => { live = false }
  }, [cacheKey, code, enabled, pool, ready, syncLines])

  if (syncLines !== undefined) return syncLines
  return asyncResult?.key === cacheKey ? asyncResult.lines : undefined
}

/**
 * Compute Myers diff rows for {@link DiffBlock}, running small diffs synchronously
 * and offloading large diffs (`>= 2 KiB`) to the Web Worker pool with an instant
 * O(N) un-diffed fallback while computing.
 * @param diffs - edit hunks.
 * @returns flattened diff rows.
 */
export function useAsyncDiffRows(diffs: DiffHunk[]): DiffRow[] {
  const total = useMemo(() => diffTotalChars(diffs), [diffs])
  const pool = total >= WORKER_DIFF_MIN_CHARS ? getPool() : undefined
  const key = useMemo(() => (pool === undefined ? '' : diffCacheKey(diffs)), [diffs, pool])
  const syncRows = useMemo(() => {
    if (pool === undefined) return buildDiffRows(diffs)
    return pool.peekDiffRows(diffs)
  }, [diffs, pool])
  const [asyncResult, setAsyncResult] = useState<{ key: string; rows: DiffRow[] } | undefined>(undefined)

  useEffect(() => {
    if (pool === undefined || syncRows !== undefined) return
    let live = true
    void pool.computeDiffRows(diffs).then((rows) => {
      if (live) setAsyncResult({ key, rows })
    })
    return () => { live = false }
  }, [diffs, key, pool, syncRows])

  const fallbackRows = useMemo(
    () => (syncRows !== undefined || asyncResult?.key === key ? undefined : buildFallbackDiffRows(diffs)),
    [asyncResult?.key, diffs, key, syncRows],
  )
  if (syncRows !== undefined) return syncRows
  if (asyncResult?.key === key) return asyncResult.rows
  return fallbackRows ?? []
}
