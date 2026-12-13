/**
 * Surface layer on top of the session event log: an ordered view of events
 * that produce LLM messages. The append-only log remains the source of truth.
 *
 * Browser-safe: `types.ts` re-exports this module and web clients import that
 * entry, so it must stay free of `node:` imports (they break the vite bundle).
 *
 * @module @deepseek-ai/dsh-session/surface
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts'
import { SessionLogOffset } from './types.ts'
import type {
  SessionEvent,
  SessionEventType,
  SessionSeq,
  SurfaceEvent,
  SurfaceOp,
} from './types.ts'

/** Readonly history immediately before a message-projection event. */
export interface SessionMessageProjectionContext {
  /** Current message-producing event sequences in model-visible order. */
  nodes: readonly SessionSeq[]
  /** Contiguous event window; entries at or beyond the candidate seq are not committed inputs. */
  events: readonly SessionEvent[]
  /** Absolute sequence of the window's first event. */
  baseSeq: SessionLogOffset
  /** Previously projected messages keyed by their original event sequences. */
  messages: ReadonlyMap<SessionSeq, Message>
}

/** Pure interpretation of one plugin-owned event that changes existing message content. */
export interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  /** Event interpreted by this definition; declare it with `@messageProjection` in SessionEventMap. */
  type: T
  /**
   * Validate the complete durable decision before returning any updates. Preserve
   * message identities and publish immutable copies without mutating the input.
   * @param event - candidate event, not yet applied to the supplied history.
   * @param context - history preceding this decision.
   * @returns changed current messages keyed by their original sequences.
   * @throws when the durable decision cannot be applied to this history.
   */
  project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>
}

/** Runtime counterpart of the message-producing event union. */
const SURFACE_EVENT_TYPES = new Set<string>([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether an event type can join the model-visible surface.
 * @param type - event type to test.
 * @returns true for one of the message-producing event types.
 */
export function isSurfaceEligibleType(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/**
 * Narrow an event to a surface-eligible event carrying its required marker.
 * @param event - event to test.
 * @returns true when both the type and marker identify a surface event.
 */
export function isSurfaceEvent(event: SessionEvent): event is SurfaceEvent {
  if (!SURFACE_EVENT_TYPES.has(event.type)) return false
  const candidate: { surfaceOp?: unknown } = event
  return candidate.surfaceOp !== undefined
}

/**
 * Narrow an event to an append-origin surface event: one that entered the
 * surface at its own log position and was never itself a replacement copy.
 *
 * The model-visible surface deliberately shadows replaced ranges, so it is the
 * wrong source for a human transcript — a landed replacement would erase
 * conversation the user already saw. Append-origin events are that transcript's
 * durable source material; replacement copies stay model-only.
 * @param event - event to test.
 * @returns true when the event appended to the surface tail.
 */
export function isAppendSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: 'append' } {
  return isSurfaceEvent(event) && event.surfaceOp === 'append'
}

/**
 * Narrow an event to a surface replacement: a node that shadowed an existing
 * surface range instead of appending to the tail. The counterpart of
 * {@link isAppendSurfaceEvent} over the two {@link SurfaceOp} variants.
 * @param event - event to test.
 * @returns true when the event replaced a surface range.
 */
export function isReplacementSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: Extract<SurfaceOp, { op: 'replace' }> } {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append'
}

/**
 * Project a single event into the LLM message it derives to, or null when it
 * produces none — a non-surface event (attempt, boundary, log-only record) or an
 * empty-content system, developer, or assistant message, or a pending human revision. A caller
 * reconstructing model input supplies the same prefix's `projectedMessages`
 * from `foldSurface`; without that map this function reads original
 * event content. Session instance methods apply the live projection. Messages
 * are immutable and unchanged content retains its durable identity.
 * @param event - the event to project.
 * @param projectedMessages - message projections from the same log prefix's surface fold.
 * @returns the derived message, or null when the event produces none.
 */
export function deriveEventMessage(
  event: SessionEvent,
  projectedMessages?: ReadonlyMap<SessionSeq, Message>,
): Message | null {
  if (event.type === 'user/message' && event.data.source.kind === 'user' && 'pendingRevision' in event.data.source) return null
  const projected = projectedMessages?.get(event.seq)
  if (projected !== undefined) return projected
  // Intentionally non-exhaustive: only message-producing events derive
  // history; turn/step boundaries, failed attempts, and errors are trace/replay
  // data.
  switch (event.type) {
    // Ordinary prompts and injected context retain producer-owned framing.
    // See Derived history in packages/core/session/README.md.
    case 'user/message': {
      return event.data
    }
    // Empty system and developer nodes retain their surface positions without
    // adding wire messages. An empty assistant event hosts a max-tokens step's
    // usage and must not inject a content-less turn into the provider transcript.
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      if (event.data.message.content.length === 0) return null
      return event.data.message
    }
    case 'tool/result': {
      return event.data.message
    }
    default:
      // A non-surface event (boundary, attempt, log-only record) projects to
      // no message. Merge-extensible union: no assertNever here.
      return null
  }
}

/** Build the validated surface node set for a resume cut, or return a diagnostic when any node exceeds the cut. */
function buildResumeNodeSet(
  throughSeq: SessionSeq,
  nodes: readonly SessionSeq[],
): Set<SessionSeq> | string {
  const nodeSet = new Set<SessionSeq>()
  for (const node of nodes) {
    if (node > throughSeq) return `the resume surface node ${Number(node)} is beyond the cut ${Number(throughSeq)}`
    nodeSet.add(node)
  }
  return nodeSet
}

/** Collect referenced surface events and shadowed replacement sources from one contiguous slice. */
function indexResumeChunk(
  chunk: readonly SessionEvent[],
  nodeSet: ReadonlySet<SessionSeq>,
  bySeq: Map<SessionSeq, SessionEvent>,
  shadowed: Set<SessionSeq>,
): void {
  for (const event of chunk) {
    if (nodeSet.has(event.seq)) bySeq.set(event.seq, event)
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append' && Array.isArray(event.sourceEventSeqs)) {
      for (const source of event.sourceEventSeqs) shadowed.add(source)
    }
  }
}

/** Find the first unshadowed surface event at or before `throughSeq` that is missing from `nodeSet`. */
function findMissingSurfaceEvent(
  chunk: readonly SessionEvent[],
  throughSeq: SessionSeq,
  nodeSet: ReadonlySet<SessionSeq>,
  shadowed: ReadonlySet<SessionSeq>,
): string | undefined {
  for (const event of chunk) {
    if (event.seq > throughSeq) break
    if (event.surfaceOp === undefined || !SURFACE_EVENT_TYPES.has(event.type)) continue
    if (!nodeSet.has(event.seq) && !shadowed.has(event.seq)) {
      return `the surface event ${Number(event.seq)} (${event.type}) is missing from the resume nodes`
    }
  }
  return undefined
}

/** Verify every in-window resume node and every pinned surface event against the indexed window. */
function validateResumeNodesAndPinned(
  firstSeq: SessionSeq,
  nodes: readonly SessionSeq[],
  nodeSet: ReadonlySet<SessionSeq>,
  bySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  pinnedEvents?: readonly SessionEvent[],
): string | undefined {
  for (const node of nodes) {
    if (node < firstSeq) continue
    const event = bySeq.get(node)
    if (event === undefined) return `the resume surface node ${Number(node)} has no event in the window`
    if (event.surfaceOp === undefined || !SURFACE_EVENT_TYPES.has(event.type)) {
      return `the resume surface node ${Number(node)} (${event.type}) is not a surface event`
    }
  }
  if (pinnedEvents !== undefined) {
    const seenPinned = new Set<SessionSeq>()
    for (const pinned of pinnedEvents) {
      if (pinned.type !== 'system/message' || !Object.hasOwn(pinned, 'surfaceOp')) {
        return `the pinned surface event ${Number(pinned.seq)} must be a system/message surface event`
      }
      if (seenPinned.has(pinned.seq)) return `the pinned surface event ${Number(pinned.seq)} is duplicated`
      seenPinned.add(pinned.seq)
      if (!nodeSet.has(pinned.seq)) return `the pinned surface event ${Number(pinned.seq)} is not in the resume nodes`
      if (pinned.seq < firstSeq) continue
      const event = bySeq.get(pinned.seq)
      if (event === undefined || !isDeepEqualJson(pinned, event)) {
        return `the pinned surface event ${Number(pinned.seq)} disagrees with the window`
      }
    }
  }
  return undefined
}

/**
 * Explain why a stored resume state does not describe a stored window, or undefined when it does.
 *
 * A window restore imports the state's surface nodes for every event at or below its cut and
 * replays only later events, so an event the cut covers but the state omits is never rebuilt:
 * it silently disappears from the derived history. An event is legitimately absent from the
 * nodes only when a replacement in the window shadows it through `sourceEventSeqs`.
 *
 * The window must contain every event from the restore floor to the log end; the state's nodes
 * may refer to earlier events, which this check cannot verify and therefore leaves alone.
 * @param throughSeq - last event the resume state covers.
 * @param nodes - current surface event sequences the state carries.
 * @param events - stored window events in seq order.
 * @param pinnedEvents - optional pre-window pinned surface events carried by the resume state.
 * @returns a fixed diagnostic when the state contradicts the window, or undefined when it does not.
 */
export function windowResumeMismatch(
  throughSeq: SessionSeq,
  nodes: readonly SessionSeq[],
  events: readonly SessionEvent[],
  pinnedEvents?: readonly SessionEvent[],
): string | undefined {
  const first = events[0]
  const last = events.at(-1)
  if (first === undefined || last === undefined) return 'the window holds no events'
  if (throughSeq > last.seq) return `the resume cut ${Number(throughSeq)} is beyond the window end ${Number(last.seq)}`
  const nodeSet = buildResumeNodeSet(throughSeq, nodes)
  if (typeof nodeSet === 'string') return nodeSet
  const bySeq = new Map<SessionSeq, SessionEvent>()
  const shadowed = new Set<SessionSeq>()
  indexResumeChunk(events, nodeSet, bySeq, shadowed)
  const missing = findMissingSurfaceEvent(events, throughSeq, nodeSet, shadowed)
  if (missing !== undefined) return missing
  return validateResumeNodesAndPinned(first.seq, nodes, nodeSet, bySeq, pinnedEvents)
}

/**
 * Chunked asynchronous counterpart of {@link windowResumeMismatch} for auditing very large
 * resident ranges without blocking the event loop in one synchronous scan.
 * @param throughSeq - last event the resume state covers.
 * @param nodes - current surface event sequences the state carries.
 * @param startSeq - first sequence to inspect.
 * @param readChunk - returns a contiguous slice `[from, to)` of stored events.
 * @param yieldTurn - yields to the event loop between chunks.
 * @param pinnedEvents - optional pre-window pinned surface events carried by the resume state.
 * @param chunkSize - maximum events scanned between yields.
 * @returns a fixed diagnostic when the state contradicts the log, or undefined when it does not.
 */
export async function windowResumeMismatchAsync(
  throughSeq: SessionSeq,
  nodes: readonly SessionSeq[],
  startSeq: number,
  readChunk: (from: number, to: number) => readonly SessionEvent[],
  yieldTurn: () => Promise<void>,
  pinnedEvents?: readonly SessionEvent[],
  chunkSize = 8_192,
): Promise<string | undefined> {
  const endExclusive = Number(throughSeq) + 1
  if (startSeq >= endExclusive) return 'the window holds no events'
  const nodeSet = buildResumeNodeSet(throughSeq, nodes)
  if (typeof nodeSet === 'string') return nodeSet
  const bySeq = new Map<SessionSeq, SessionEvent>()
  const shadowed = new Set<SessionSeq>()
  let firstSeq: SessionSeq | undefined
  let lastSeq: SessionSeq | undefined
  for (let offset = startSeq; offset < endExclusive; offset += chunkSize) {
    const chunk = readChunk(offset, Math.min(offset + chunkSize, endExclusive))
    const first = chunk[0]
    const last = chunk.at(-1)
    if (first === undefined || last === undefined) break
    firstSeq ??= first.seq
    lastSeq = last.seq
    indexResumeChunk(chunk, nodeSet, bySeq, shadowed)
    if (offset + chunkSize < endExclusive) await yieldTurn()
  }
  if (firstSeq === undefined || lastSeq === undefined) return 'the window holds no events'
  if (throughSeq > lastSeq) return `the resume cut ${Number(throughSeq)} is beyond the window end ${Number(lastSeq)}`
  for (let offset = startSeq; offset < endExclusive; offset += chunkSize) {
    const chunk = readChunk(offset, Math.min(offset + chunkSize, endExclusive))
    if (chunk.length === 0) break
    const missing = findMissingSurfaceEvent(chunk, throughSeq, nodeSet, shadowed)
    if (missing !== undefined) return missing
    if (offset + chunkSize < endExclusive) await yieldTurn()
  }
  return validateResumeNodesAndPinned(firstSeq, nodes, nodeSet, bySeq, pinnedEvents)
}

/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject noncanonical request-header fields, developer roles/content, and contradictory tool failure metadata.
 * This does not validate complete event payloads or embedded provider streams.
 * @param event - event whose locally related payload fields are inspected.
 * @param subject - event location to include in validation errors.
 * @throws when request-header fields, developer roles/content, or tool failure metadata are invalid.
 */
export function validateSessionEventData(
  event: Pick<SessionEvent, 'type' | 'data'>,
  subject: string,
): void {
  const data: unknown = event.data
  if (event.type === 'user/message' && isRecord(data) && isRecord(data['source'])
    && data['source']['kind'] === 'user' && Object.hasOwn(data['source'], 'pendingRevision')
    && data['source']['pendingRevision'] !== true) {
    throw new Error(subject + ' pendingRevision must be true when present')
  }
  if (SURFACE_EVENT_TYPES.has(event.type) && isRecord(data)) {
    const message = event.type === 'user/message' ? data : data['message']
    if (isRecord(message)) {
      if ((event.type === 'developer/message') !== (message['role'] === 'developer')) {
        throw new Error(`${subject} developer/message and developer role must occur together`)
      }
      if (message['role'] !== 'developer' && Array.isArray(message['content'])
        && message['content'].some((block: unknown) => isRecord(block)
          && (block['type'] === 'tool-addition' || block['type'] === 'tool-removal'))) {
        throw new Error(`${subject} tool-change blocks require developer role`)
      }
      if (event.type === 'developer/message' && Array.isArray(message['content'])) {
        let hasAdditions = false
        for (const block of message['content']) {
          if (!isRecord(block) || (block['type'] !== 'tool-addition' && block['type'] !== 'tool-removal')) continue
          if (typeof block['toolName'] !== 'string' || block['toolName'].length === 0) {
            throw new Error(`${subject} ${block['type']} requires a nonempty toolName`)
          }
          if (block['type'] === 'tool-addition') {
            hasAdditions = true
            if (Object.hasOwn(block, 'tool')) throw new Error(`${subject} tool-addition must omit inline tool definitions`)
          }
        }
        if (hasAdditions ? !isEventSeq(data['headerSeq']) : Object.hasOwn(data, 'headerSeq')) {
          throw new Error(`${subject} requires headerSeq exactly when tool additions are present`)
        }
      }
    }
  }
  if (event.type === 'request/header') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    const header = data['header']
    if (!isRecord(header)) throw new Error(`${subject} header must be an object`)
    if (Object.hasOwn(header, 'system')) throw new Error(`${subject} must omit header.system; use system/message`)
    if (Array.isArray(header['tools']) && header['tools'].length === 0) {
      throw new Error(`${subject} must omit empty tools`)
    }
    const defaults = header['adapterDefaults']
    if (isRecord(defaults) && Object.keys(defaults).length === 0) {
      throw new Error(`${subject} must omit empty adapterDefaults`)
    }
  } else if (event.type === 'tool/result') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    if (data['error'] === undefined) return
    const message = data['message']
    if (!isRecord(message) || message['isError'] !== true) {
      throw new Error(`${subject} error requires message.isError === true`)
    }
  }
}

/** One replacement operation observed while folding a session surface. */
export interface SurfaceFoldReplacement {
  /** Seq of the event that replaced the prior surface range. */
  seq: SessionSeq
  /** Declared inclusive start seq of the replaced surface range. */
  start: SessionSeq
  /** Declared inclusive end seq of the replaced surface range. */
  end: SessionSeq
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: SessionSeq[]
}

/** Complete result of replaying the surface operations in a session log. */
export interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: SessionSeq[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
  /** Immutable projected messages, keyed by their original event sequences. */
  projectedMessages: ReadonlyMap<SessionSeq, Message>
}

/** One system node on the current surface, including an empty head. */
export interface SystemSurfaceNode {
  readonly seq: SessionSeq
  /** Whether the logged content array has no blocks; a node with empty text blocks is not empty. */
  readonly isEmpty: boolean
}

/** Readonly live projection of the message-producing session events. */
export interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Current system nodes in surface order, scanned from the surface on each read; citations do not affect membership. */
  readonly systemNodes: readonly SystemSurfaceNode[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number
}

/**
 * JSON-safe surface fold state through one committed event, restored by a Session that loads only a window of its
 * log. Message projections are named by type and resolved against the restoring Session's definitions.
 */
export interface SurfaceResumeState {
  /** Last event folded into this state. */
  readonly throughSeq: SessionSeq
  /** Surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number
  /** Messages that committed message projections replaced, by the sequence of the event they derive from. */
  readonly projectedMessages: readonly (readonly [SessionSeq, Message])[]
  /** Types of the message projections whose changes this state includes. */
  readonly projectionTypes: readonly string[]
}

/** Whether a runtime value is a non-negative safe event sequence. */
function isEventSeq(value: unknown): value is SessionSeq {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && !Object.is(value, -0)
}

/** Whether a runtime value is the exact positional-replacement shape. */
function isReplaceOp(value: object): value is Extract<SurfaceOp, { op: 'replace' }> {
  const op = value as Record<string, unknown>
  return Object.keys(op).length === 3
    && Object.hasOwn(op, 'op')
    && Object.hasOwn(op, 'startSeq')
    && Object.hasOwn(op, 'endSeq')
    && op['op'] === 'replace'
    && isEventSeq(op['startSeq'])
    && isEventSeq(op['endSeq'])
}

/** Validate event-local surface eligibility and return its operation. */
function surfaceOpOf(event: SessionEvent): SurfaceOp | undefined {
  const raw: { surfaceOp?: unknown; sourceEventSeqs?: unknown } = event
  if (!isSurfaceEligibleType(event.type)) {
    // Unknown ignorable records retain opaque metadata without affecting history.
    if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable === true) return
    if (raw.surfaceOp !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry surfaceOp`)
    }
    if (raw.sourceEventSeqs !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry sourceEventSeqs`)
    }
    return
  }
  const op = raw.surfaceOp
  if (op === undefined) {
    throw new Error(`session event "${event.type}" is surface-eligible and requires a surfaceOp marker`)
  }
  if (op === 'append') return op
  if (op === null || typeof op !== 'object' || Array.isArray(op)) {
    throw new Error(`session event "${event.type}" carries an invalid surfaceOp`)
  }
  if (!isReplaceOp(op)) {
    throw new Error(`session event "${event.type}" carries an invalid replace surfaceOp`)
  }
  return op
}

/**
 * Validate cited source-event seqs against prior log entries and the replacement range.
 * @param event - event whose `sourceEventSeqs` is inspected.
 * @param shadowedSeqs - surface nodes a replacement removes; empty when only the format is checked.
 * @throws when the list is malformed, cites the event itself or a later event, or omits a shadowed node.
 */
export function assertSourceEventReferences(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[],
): void {
  const raw: unknown = event.sourceEventSeqs
  if (event.type === 'assistant/message' && raw !== undefined) {
    throw new Error('assistant/message embeds its source stream and cannot carry sourceEventSeqs')
  }
  const sources = new Set<SessionSeq>()
  if (raw !== undefined) {
    if (!Array.isArray(raw)) {
      throw new Error(`sourceEventSeqs on event at seq ${event.seq} must be an array when present`)
    }
    if (raw.length === 0) {
      throw new Error('sourceEventSeqs must not be empty')
    }
    let nonEarlierSource: SessionSeq | undefined
    for (const source of raw) {
      if (!isEventSeq(source)) {
        throw new Error(`session event "${event.type}" sourceEventSeqs must densely contain non-negative safe integers`)
      }
      sources.add(source)
      if (nonEarlierSource === undefined && source >= event.seq) nonEarlierSource = source
    }
    if (sources.size !== raw.length) {
      throw new Error('sourceEventSeqs must not contain duplicates')
    }
    if (nonEarlierSource !== undefined) {
      throw new Error(`sourceEventSeqs must reference earlier events: ${nonEarlierSource} >= current seq ${event.seq}`)
    }
  }
  const missing = shadowedSeqs.filter(seq => !sources.has(seq))
  if (missing.length > 0) {
    throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(', ')}`)
  }
}

/**
 * Validate one event's surface metadata without checking membership in a log or surface.
 * @param event - event whose marker and source sequence values are inspected.
 * Unknown ignorable records retain opaque metadata and never change the surface.
 * @returns the validated operation, or undefined for a log-only or unknown ignorable event.
 * @throws when metadata violates event-local eligibility, marker, or source-sequence rules.
 */
export function validateSurfaceMetadata(event: SessionEvent): SurfaceOp | undefined {
  const op = surfaceOpOf(event)
  if (op !== undefined && op !== 'append'
    && (op.startSeq >= event.seq || op.endSeq >= event.seq)) {
    throw new Error(`surface replace at seq ${event.seq}: startSeq and endSeq must reference earlier events`)
  }
  if (event.type === 'user/message' && event.data.source.kind === 'user'
    && 'pendingRevision' in event.data.source) {
    if (op === undefined || op === 'append' || !('replacesUserMessage' in event.data.source)
      || event.data.source.replacesUserMessage !== op.startSeq) {
      throw new Error('a pending user revision must replace its declared original prompt')
    }
  }
  if (op !== undefined) assertSourceEventReferences(event, [])
  return op
}

import type { SessionResumeState } from './types.ts'

/**
 * Lowest sequence number a window restore must read from storage to cover every
 * live surface node (excluding pre-window pinned system nodes) and the active
 * tool-history declaration series.
 * @param resume - persisted resume state validated from the projection cache.
 * @returns the first sequence the window must contain.
 */
export function resumeWindowFloor(resume: SessionResumeState): SessionLogOffset {
  const pinned = resume.pinnedEvents === undefined
    ? undefined
    : new Set(resume.pinnedEvents.map(event => event.seq))
  const unpinnedNodes = pinned === undefined
    ? resume.surface.nodes
    : resume.surface.nodes.filter(seq => !pinned.has(seq))
  return SessionLogOffset(Math.min(resume.throughSeq + 1, resume.toolSeriesSeq ?? 0, ...unpinnedNodes))
}

/**
 * Deep structural equality over the session-event JSON value domain
 * (null/boolean/number/string, arrays, plain objects). Replaces
 * `node:util`'s isDeepStrictEqual to keep this module browser-safe.
 * @param a - first plain JSON value.
 * @param b - second plain JSON value.
 * @returns true when both values are structurally identical.
 */
export function isDeepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => isDeepEqualJson(item, b[i]))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aKeys = Object.keys(a)
  const bRecord = b as Record<string, unknown>
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every(key => Object.hasOwn(b, key) && isDeepEqualJson((a as Record<string, unknown>)[key], bRecord[key]))
}
