// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { buildDiffRows, type DiffHunk } from '../src/client/diff-rows.ts'
import { handleCodeWorkerRequest, type CodeWorkerRequest, type CodeWorkerResponse } from '../src/client/markdown/code-worker.ts'
import { CodeWorkerPool, type WorkerLike } from '../src/client/markdown/code-worker-client.ts'
import { highlightLines, highlightToHtml, readyGrammarDefinition } from '../src/client/markdown/highlight.ts'

function createInProcessWorker(sent: CodeWorkerRequest[]): WorkerLike {
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message: CodeWorkerRequest) {
      sent.push(message)
      queueMicrotask(() => {
        const reply: CodeWorkerResponse = handleCodeWorkerRequest(message)
        worker.onmessage?.({ data: reply } as MessageEvent<CodeWorkerResponse>)
      })
    },
    terminate: vi.fn(),
  }
  return worker
}

describe('CodeWorker & CodeWorkerPool', () => {
  it('matches main-thread highlightToHtml, highlightLines, and buildDiffRows identically', async () => {
    const sent: CodeWorkerRequest[] = []
    const pool = new CodeWorkerPool(() => createInProcessWorker(sent), 1)
    try {
      const sample = 'export function add(a: number, b: number): number {\n  return a + b\n}\n'
      const grammar = readyGrammarDefinition('ts')!
      expect(grammar.resolved).toBe('typescript')

      const workerHtml = await pool.highlightHtml(sample, grammar.resolved, grammar.grammar)
      expect(workerHtml).toBe(highlightToHtml(sample, 'ts'))
      expect(sent[0]?.op).toBe('highlight-html')
      if (sent[0]?.op === 'highlight-html') expect(sent[0].grammar).toBeDefined()

      // Second call on the same worker must not re-send the grammar registration.
      const sample2 = 'const answer: number = 42\n'
      const workerLines = await pool.highlightLines(sample2, grammar.resolved, grammar.grammar)
      expect(workerLines).toEqual(highlightLines(sample2, 'ts'))
      expect(sent[1]?.op).toBe('highlight-lines')
      if (sent[1]?.op === 'highlight-lines') expect(sent[1].grammar).toBeUndefined()

      const diffs: DiffHunk[] = [{
        path: 'src/app.ts',
        oldText: 'const a = 1\nconst b = 2\n',
        newText: 'const a = 1\nconst b = 3\nconst c = 4\n',
      }]
      const workerRows = await pool.computeDiffRows(diffs)
      expect(workerRows).toEqual(buildDiffRows(diffs))
      // Subsequent peek hits the LRU cache synchronously.
      expect(pool.peekDiffRows(diffs)).toEqual(workerRows)
    } finally {
      pool.dispose()
    }
  })

  it('falls back cleanly to synchronous diff computation when the worker crashes', async () => {
    const crashingWorker = (): WorkerLike => {
      const worker: WorkerLike = {
        onmessage: null,
        onerror: null,
        postMessage() {
          queueMicrotask(() => {
            worker.onerror?.(new Event('error') as ErrorEvent)
          })
        },
        terminate: vi.fn(),
      }
      return worker
    }
    const pool = new CodeWorkerPool(crashingWorker, 1)
    try {
      const diffs: DiffHunk[] = [{ path: 'a.ts', oldText: 'old\n', newText: 'new\n' }]
      const rows = await pool.computeDiffRows(diffs)
      expect(rows).toEqual(buildDiffRows(diffs))
    } finally {
      pool.dispose()
    }
  })
})
