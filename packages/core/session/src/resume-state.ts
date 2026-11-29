/** Validation of a stored {@link SessionResumeState} before a window restore trusts it. */

import type { Message } from '@deepseek-ai/dsh-llm'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { SessionSeq } from './types.ts'
import type { EpochHeader, RequestContext, SessionResumeState } from './types.ts'

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isCount = isSeq
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
// Stored by the exporting Session from its own validated state; the window restore folds them like live values.
const isMessage = (value: unknown): value is Message => isRecord(value) && typeof value.role === 'string' && Array.isArray(value.content)
const isHeader = (value: unknown): value is EpochHeader => isRecord(value) && isRecord(value.config)
const isContext = (value: unknown): value is RequestContext =>
  isRecord(value) && typeof value.provider === 'string' && typeof value.model === 'string'
const isProjectedEntry = (entry: unknown): entry is [number, Message] =>
  Array.isArray(entry) && entry.length === 2 && isSeq(entry[0]) && isMessage(entry[1])

/**
 * Accept one stored resume state when it has the fields and value types of the current record version. Message,
 * header, and route values are accepted as stored plain JSON; the restore folds them exactly as it does live state.
 * @param value - a value read from durable storage.
 * @returns the state, or `undefined` when a window restore must not use it.
 */
export function parseSessionResumeState(value: unknown): SessionResumeState | undefined {
  if (!isRecord(value) || value.version !== 1 || !isJsonValue(value)) return undefined
  const { requestHeader, requestContext, toolSeriesSeq, throughSeq } = value
  if (!isSeq(throughSeq)) return undefined
  const surface = value.surface
  if (!isRecord(surface)
    || !Array.isArray(surface.nodes) || !surface.nodes.every(isSeq)
    || !isCount(surface.replaceGeneration) || !isCount(surface.contentGeneration)
    || !Array.isArray(surface.projectedMessages)
    || !surface.projectedMessages.every(isProjectedEntry)
    || !Array.isArray(surface.projectionTypes) || !surface.projectionTypes.every(type => typeof type === 'string')
    || surface.throughSeq !== throughSeq) return undefined
  if (surface.nodes.some(seq => seq > throughSeq)) return undefined
  if (requestHeader !== undefined && !isHeader(requestHeader)) return undefined
  if (requestContext !== undefined && !isContext(requestContext)) return undefined
  if (toolSeriesSeq !== undefined && !(isSeq(toolSeriesSeq) && toolSeriesSeq <= throughSeq)) return undefined
  return {
    version: 1,
    throughSeq: SessionSeq(throughSeq),
    surface: {
      throughSeq: SessionSeq(throughSeq),
      nodes: surface.nodes.map(seq => SessionSeq(seq)),
      replaceGeneration: surface.replaceGeneration,
      contentGeneration: surface.contentGeneration,
      projectedMessages: surface.projectedMessages.map(([seq, message]) => [SessionSeq(seq), message] as const),
      projectionTypes: [...surface.projectionTypes],
    },
    ...requestHeader === undefined ? {} : { requestHeader },
    ...requestContext === undefined ? {} : { requestContext },
    ...toolSeriesSeq === undefined ? {} : { toolSeriesSeq: SessionSeq(toolSeriesSeq) },
  }
}
