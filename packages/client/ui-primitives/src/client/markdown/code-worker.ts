/**
 * Self-contained browser Web Worker offloading Shiki syntax highlighting and
 * Myers diff computation off the UI thread.
 */
import { createHighlighterCoreSync, createCssVariablesTheme } from 'shiki/core'
import { createJavaScriptRegexEngine, defaultJavaScriptRegexConstructor } from 'shiki/engine/javascript'
import type { HighlighterCore, LanguageRegistration, ThemedToken } from 'shiki/core'
import type { CSSProperties } from 'react'
import { buildDiffRows, type DiffHunk, type DiffRow } from '../diff-rows.ts'

const TOKENIZE_MAX_LINE_LENGTH = 1000
const DECORATION_BITS: readonly (readonly [number, string])[] = [[4, 'underline'], [8, 'line-through']]

/** One highlighted token span returned by the code worker. */
export interface WorkerHighlightSpan {
  text: string
  style: CSSProperties
}

/** Discriminated message sent from the main thread to the code/diff Web Worker. */
export type CodeWorkerRequest =
  | {
    readonly id: number
    readonly op: 'highlight-html'
    readonly code: string
    readonly lang: string
    readonly grammar?: LanguageRegistration[] | undefined
  }
  | {
    readonly id: number
    readonly op: 'highlight-lines'
    readonly code: string
    readonly lang: string
    readonly grammar?: LanguageRegistration[] | undefined
  }
  | {
    readonly id: number
    readonly op: 'diff-rows'
    readonly diffs: DiffHunk[]
  }

/** Discriminated reply sent from the code/diff Web Worker to the main thread. */
export type CodeWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly html: string }
  | { readonly id: number; readonly ok: true; readonly lines: WorkerHighlightSpan[][] }
  | { readonly id: number; readonly ok: true; readonly rows: DiffRow[] }
  | { readonly id: number; readonly ok: false; readonly message: string }

let core: HighlighterCore | undefined

function getHighlighter(): HighlighterCore {
  if (core !== undefined) return core
  const theme = createCssVariablesTheme({
    name: 'css-variables',
    variablePrefix: '--shiki-',
    fontStyle: true,
  })
  const engine = createJavaScriptRegexEngine({
    forgiving: true,
    regexConstructor: pattern => defaultJavaScriptRegexConstructor(pattern, {
      lazyCompileLength: Number.POSITIVE_INFINITY,
    }),
  })
  core = createHighlighterCoreSync({
    themes: [theme],
    langs: [],
    engine,
  })
  return core
}

function spanStyle(token: ThemedToken): CSSProperties {
  const style: CSSProperties = { color: token.color }
  const bits = token.fontStyle ?? 0
  if ((bits & 1) !== 0) style.fontStyle = 'italic'
  if ((bits & 2) !== 0) style.fontWeight = 'bold'
  const decorations = DECORATION_BITS.filter(([bit]) => (bits & bit) !== 0)
  if (decorations.length > 0) style.textDecoration = decorations.map(([, value]) => value).join(' ')
  return style
}

function lineSpans(line: ThemedToken[]): WorkerHighlightSpan[] {
  const spans: WorkerHighlightSpan[] = []
  let pendingWhitespace = ''
  for (const [index, token] of line.entries()) {
    if (/^\s+$/.test(token.content) && index + 1 < line.length) {
      pendingWhitespace += token.content
      continue
    }
    spans.push({ text: pendingWhitespace + token.content, style: spanStyle(token) })
    pendingWhitespace = ''
  }
  return spans
}

/**
 * Execute one code/diff worker request synchronously inside the worker context.
 * Exported so unit tests can verify exact parity with main-thread highlight/diff.
 * @param request - highlight or diff message payload.
 * @returns structured worker response.
 */
export function handleCodeWorkerRequest(request: CodeWorkerRequest): CodeWorkerResponse {
  try {
    if (request.op === 'diff-rows') {
      return { id: request.id, ok: true, rows: buildDiffRows(request.diffs) }
    }
    const hl = getHighlighter()
    if (request.grammar !== undefined && !hl.getLoadedLanguages().includes(request.lang)) {
      hl.loadLanguageSync(request.grammar)
    }
    if (!hl.getLoadedLanguages().includes(request.lang)) {
      return { id: request.id, ok: false, message: `grammar not loaded: ${request.lang}` }
    }
    if (request.op === 'highlight-html') {
      const html = hl.codeToHtml(request.code, {
        lang: request.lang,
        theme: 'css-variables',
        tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
      })
      return { id: request.id, ok: true, html }
    }
    const { tokens } = hl.codeToTokens(request.code, {
      lang: request.lang,
      theme: 'css-variables',
      tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
    })
    return { id: request.id, ok: true, lines: tokens.map(lineSpans) }
  } catch (error: unknown) {
    return { id: request.id, ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

// Wire worker message handler only when executing inside a Web Worker global scope.
if (typeof globalThis.postMessage === 'function' && typeof globalThis.document === 'undefined') {
  globalThis.onmessage = (event: MessageEvent<CodeWorkerRequest>) => {
    globalThis.postMessage(handleCodeWorkerRequest(event.data))
  }
}
