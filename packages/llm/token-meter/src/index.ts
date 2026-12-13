/**
 * Single replay-aware token-meter service for request and surface pressure.
 *
 * @module @deepseek-ai/dsh-token-meter
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { LlmImageRequestPricing, LlmRuntime, Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  EpochHeader,
  Session,
  SessionEvent,
  SessionSeq as SessionSeqType,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import {
  isSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {
  ContextPressureProjection,
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeterConfig,
} from './types.ts'
import { contextBreakdownProjectionDefinition } from './breakdown-projection.ts'
import { contextPressureProjectionDefinition, tokenUsageProjectionDefinition } from './usage-projection.ts'
import type { ContextPressureState } from './usage-projection.ts'
import { estimateMessage, estimateToolsTokens } from './estimate.ts'
import { advanceMeasurement, measurementProjectionDefinition } from './measurement-projection.ts'
import type { MeasurementState } from './measurement-projection.ts'
import { commitSurfaceTokens, planSurfaceTokens } from './surface-fold.ts'
import type { MeterSurfaceNode } from './surface-fold.ts'
import { priceSurface } from './route-pricing.ts'

export type * from './types.ts'

/** Rebuildable positional prices, excluded from projection checkpoints. */
interface ReplayState {
  consumedEvents: SessionLogOffsetType
  surface: MeterSurfaceNode[]
  header: { seq: SessionSeqType; value: EpochHeader } | undefined
  anchorHeader: { seq: SessionSeqType; value: EpochHeader } | undefined
  anchorNodes: readonly MeterSurfaceNode[]
  /** Preserve synchronous construction-time reads before registration completes. */
  pendingMeasurement: MeasurementState
}

/** Checkpoint extension that stores {@link ReplayState} prices, so a restore replays only later events. */
const PRICE_EXTENSION = 'tokenMeter'
const PRICE_EXTENSION_VERSION = 2

const seqField = zod.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq)
const isPlainObject = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value)
const surfaceNodeSchema = zod.object({
  seq: seqField,
  heuristicTokens: zod.number(),
  imageStructuralTokens: zod.number(),
  fileStructuralTokens: zod.number(),
  images: zod.array(zod.custom<MeterSurfaceNode['images'][number]>(isPlainObject)).readonly(),
  files: zod.array(zod.custom<MeterSurfaceNode['files'][number]>(isPlainObject)).readonly(),
}).strict()
/**
 * Stored prices at one checkpoint cut. Headers are stored by the sequence of their `request/header` event, and the
 * pre-assistant view as a surface prefix length when it still is one.
 */
const storedPricesSchema = zod.object({
  surface: zod.array(surfaceNodeSchema),
  anchor: zod.union([
    zod.object({ prefix: zod.number().int().nonnegative() }).strict(),
    zod.object({ nodes: zod.array(surfaceNodeSchema) }).strict(),
  ]),
  headerSeq: seqField.nullable(),
  anchorHeaderSeq: seqField.nullable(),
}).strict()

/** Sum disjoint provider usage buckets without double-counting reasoning output. */
function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/** Compare optional envelopes so a headerless estimate can track later surface deltas. */
function optionalHeaderEquals(
  left: EpochHeader | undefined,
  right: EpochHeader | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return headerEquals(left, right)
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateConfigKeys(config: TokenMeterConfig): void {
  for (const key of Object.keys(config)) {
    throw new Error(`TokenMeterConfig: unknown key "${key}" (no settings are supported)`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenMeter: TokenMeter
  }
}

/** Replay owner for one service-wide estimator and isolated per-session folds. */
export class TokenMeter extends Service {
  // Schemastery preserves untrusted loader keys on an empty object schema;
  // the public type excludes settings while validateConfigKeys rejects them.
  static Config: z<TokenMeterConfig> = z.object({}) as unknown as z<TokenMeterConfig>

  static inject = ['sessionProjections']

  private readonly states = new WeakMap<Session, ReplayState>()
  private measurementProjectionHandle: ProjectionHandle<MeasurementState> | undefined
  private contextPressureProjectionHandle!: ProjectionHandle<ContextPressureState>

  constructor(ctx: Context, config: TokenMeterConfig = {}) {
    super(ctx, 'tokenMeter')
    validateConfigKeys(config)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.measurementProjectionHandle = await ctx.sessionProjections.register(measurementProjectionDefinition)
    await ctx.sessionProjections.register(tokenUsageProjectionDefinition)
    this.contextPressureProjectionHandle = await ctx.sessionProjections.register(contextPressureProjectionDefinition)
    await ctx.sessionProjections.register(contextBreakdownProjectionDefinition)
    ctx.effect(() => ctx.sessionProjections.registerCheckpointExtension(PRICE_EXTENSION, {
      version: PRICE_EXTENSION_VERSION,
      export: session => this._exportPrices(session),
      // The exported surface is the positional fold of the log at this cut; a
      // value that disagrees with the Session surface would be trusted by the
      // next restore and never revisit the events it missed.
      validate: (session, value) => {
        const parsed = storedPricesSchema.safeParse(value)
        if (!parsed.success) return false
        const nodes = session.surface.nodes
        return parsed.data.surface.length === nodes.length
          && parsed.data.surface.every((node, index) => node.seq === nodes[index])
      },
    }), 'tokenMeter.checkpointExtension')

    // Readers catch up independently, while eager observation bounds ordinary
    // read latency without creating state for sessions no consumer has read.
    ctx.on('session/event', (session) => {
      if (this.states.has(session)) this._sync(session)
    })
  }

  /**
   * Read the latest logged provider prompt size and route capacity.
   * @param session - Session whose committed usage and request capacity are read.
   * @returns context pressure; fields remain absent until their source events are recorded.
   */
  contextPressure(session: Session): Pick<ContextPressureProjection, 'pressureTokens' | 'contextWindow'> {
    const { pressureTokens, contextWindow } = this.contextPressureProjectionHandle.stateOf(session)
    return {
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...contextWindow === undefined ? {} : { contextWindow },
    }
  }

  /**
   * Measure current request pressure and surface through the durable tail.
   *
   * The effective envelope's routed provider/model selects the request-image
   * pricing every node is priced under: a route whose adapter declares image
   * pricing charges each retained image its visual tokens plus its
   * model-visible text, while other routes keep the fixed heuristic. Provider
   * usage is reused only when the latest successful call's canonical request
   * envelope matches `requestHeader` and its total is no lower than that
   * call's full route-priced anchor; otherwise the complete envelope and
   * surface are repriced. The anchor includes all surface nodes immediately
   * before the assistant message, including inputs admitted after step/start.
   *
   * `requestHeader` replaces the latest logged envelope for pressure and node
   * pricing; the node set always describes the current session surface. Every
   * call clones those positional nodes, so measurement is O(surface).
   *
   * @param session - session to replay through its current durable tail.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns a detached deeply immutable pressure and surface measurement.
   */
  measure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    return this._measure(session, requestHeader, true)
  }

  /**
   * Measure after discarding the checkpoint seed and replaying the complete log.
   *
   * A persisted price row that disagrees with the log is a stale cache, never
   * history: rebuilding it costs one replay and must not fail a consumer such as
   * compaction. A Session restored from a window materializes its prefix here.
   * @param session - session to replay from its first event.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns the replayed pressure and surface measurement.
   */
  remeasure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    this.states.delete(session)
    return this._measure(session, requestHeader, false)
  }

  private _measure(session: Session, requestHeader: EpochHeader | undefined, useProjection: boolean): TokenMeasurement {
    const { prices: state, measurement } = this._sync(session, useProjection)
    const header = requestHeader === undefined
      ? this._cachedHeader(state, measurement.headerSeq)
      : canonicalHeader(requestHeader)
    const pricing = this._routeImagePricing(header)
    const fileText = this._fileRequestText()
    const surface = priceSurface(state.surface, pricing, fileText)
    const anchor = measurement.anchor

    let baseline: TokenMeasurementBaseline
    let surfaceDeltaTokens: number
    if (anchor !== null && optionalHeaderEquals(this._cachedHeader(state, anchor.headerSeq), header)) {
      // Matching headers share one route, so the anchored snapshot reprices
      // under the same pricing as the current surface and the signed delta
      // compares like with like.
      const anchorSurfaceTokens = priceSurface(state.anchorNodes, pricing, fileText).surfaceTokens
        + anchor.assistantTokens
      const estimatedAnchorTokens = estimateToolsTokens(header) + anchorSurfaceTokens
      const usage = anchor.usage
      // Signed heuristic deltas remain conservative only from an anchor
      // that is at least as large as the matching full heuristic price.
      baseline = usage !== null && usageTokens(usage) >= estimatedAnchorTokens
        ? { kind: 'usage', tokens: usageTokens(usage), usage }
        : { kind: 'estimated', tokens: estimatedAnchorTokens }
      surfaceDeltaTokens = surface.surfaceTokens - anchorSurfaceTokens
    } else if (header === undefined && surface.surfaceTokens === 0) {
      baseline = { kind: 'none', tokens: 0 }
      surfaceDeltaTokens = 0
    } else {
      baseline = {
        kind: 'estimated',
        tokens: estimateToolsTokens(header) + surface.surfaceTokens,
      }
      surfaceDeltaTokens = 0
    }

    return deepFreeze(structuredClone({
      logRevision: state.consumedEvents,
      baseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens),
      surfaceTokens: surface.surfaceTokens,
      nodes: surface.nodes,
    }))
  }

  /** Resolve the routed model's image pricing, when the llm service and route declare one. */
  private _routeImagePricing(header: EpochHeader | undefined): LlmImageRequestPricing | undefined {
    const config = header?.config
    if (config === undefined) return undefined
    return this.ctx.get('llm')?.imageRequestPricing(config.provider, config.model)
  }

  /** Resolve request-time file projection when an LLM service is mounted. */
  private _fileRequestText(): (
    (ref: Parameters<LlmRuntime['fileRequestText']>[0]) => string
  ) | undefined {
    const llm = this.ctx.get('llm')
    return llm === undefined ? undefined : ref => llm.fileRequestText(ref)
  }

  /**
   * Heuristically price one model-visible message (instance face of the pure
   * `estimateMessage` export from `estimate.ts`).
   * @param message - message to price without mutation.
   * @returns content and role-framing tokens under the fixed service heuristic.
   */
  estimateMessage(message: Message): number {
    return estimateMessage(message)
  }

  /** Resolve one of the two header payloads retained by the rebuildable price cache. */
  private _cachedHeader(state: ReplayState, seq: SessionSeqType | null): EpochHeader | undefined {
    if (seq === null) return undefined
    if (state.header?.seq === seq) return state.header.value
    return state.anchorHeader?.value
  }

  /** Catch rebuildable prices up to the current durable tail. */
  private _sync(session: Session, useProjection = true): { prices: ReplayState; measurement: MeasurementState } {
    let state = this.states.get(session)
    if (state === undefined && useProjection) state = this._seedPrices(session)
    if (state !== undefined && !this.states.has(session)) this.states.set(session, state)
    if (state === undefined) {
      state = {
        consumedEvents: SessionLogOffset(0),
        surface: [],
        header: undefined,
        anchorHeader: undefined,
        anchorNodes: [],
        pendingMeasurement: measurementProjectionDefinition.init(),
      }
      this.states.set(session, state)
    }
    const projected = useProjection ? this.measurementProjectionHandle?.stateOf(session) : undefined
    while (state.consumedEvents < session.seq) {
      // Cold price caches may replay resident history.
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      const event = session.eventAt(SessionSeq(state.consumedEvents))!
      const next = projected !== undefined
        ? undefined
        : measurementProjectionDefinition.apply(state.pendingMeasurement, event)
      const measurement = next ?? projected
      if (measurement?.invalidSeq === event.seq) {
        // Match the original assistant validation order before committing any prices.
        if (event.type === 'assistant/message') planSurfaceTokens(state.surface, event)
        advanceMeasurement(measurement, event)
      }
      this._foldEvent(state, event)
      if (next !== undefined) state.pendingMeasurement = next
      state.consumedEvents = SessionLogOffset(state.consumedEvents + 1)
    }
    if (projected !== undefined && (projected.headerSeq !== (state.header?.seq ?? null)
      || (projected.anchor !== null && projected.anchor.headerSeq !== (state.anchorHeader?.seq ?? null)))) {
      // A checkpoint reference must match the original journal. Discard the
      // rebuildable cache and use the same calculation from the beginning.
      this.states.delete(session)
      return this._sync(session, false)
    }
    // An initialized registration supplies `projected`; earlier reads keep the same pure fold locally.
    return { prices: state, measurement: projected ?? state.pendingMeasurement }
  }

  /**
   * Export the current prices for a checkpoint, referencing headers by the sequence of their event.
   * @returns the stored form.
   */
  private _exportPrices(session: Session): zod.input<typeof storedPricesSchema> {
    const { prices } = this._sync(session)
    const prefix = prices.anchorNodes.length <= prices.surface.length
      && prices.anchorNodes.every((node, index) => node === prices.surface[index])
    return {
      surface: prices.surface,
      anchor: prefix ? { prefix: prices.anchorNodes.length } : { nodes: [...prices.anchorNodes] },
      headerSeq: prices.header?.seq ?? null,
      anchorHeaderSeq: prices.anchorHeader?.seq ?? null,
    }
  }

  /**
   * Seed prices from the checkpoint the Session was restored from, so only later events are replayed. Any value that
   * fails validation, a cut outside the log, or a header reference that is not a `request/header` event seeds nothing.
   * @returns the seeded state, or `undefined` to replay from the log start.
   */
  private _seedPrices(session: Session): ReplayState | undefined {
    if (this.measurementProjectionHandle === undefined) return undefined
    const stored = this.ctx.sessionProjections.checkpointExtensionOf(session, PRICE_EXTENSION)
    if (stored === undefined || stored.seq < 0 || stored.seq >= session.seq) return undefined
    const parsed = storedPricesSchema.safeParse(stored.value)
    if (!parsed.success) return undefined
    const { surface, anchor, headerSeq, anchorHeaderSeq } = parsed.data
    const headerAt = (seq: SessionSeqType | null): ReplayState['header'] | null => {
      if (seq === null) return undefined
      // One indexed read of a header the stored prices reference.
      const event = session.eventAt(seq)
      return event?.type === 'request/header' ? { seq, value: canonicalHeader(event.data.header) } : null
    }
    const header = headerAt(headerSeq)
    const anchorHeader = headerAt(anchorHeaderSeq)
    if (header === null || anchorHeader === null) return undefined
    if ('prefix' in anchor && anchor.prefix > surface.length) return undefined
    return {
      consumedEvents: SessionLogOffset(stored.seq + 1),
      surface,
      header,
      anchorHeader,
      anchorNodes: 'prefix' in anchor ? surface.slice(0, anchor.prefix) : anchor.nodes,
      pendingMeasurement: measurementProjectionDefinition.init(),
    }
  }

  /** Update only discardable positional prices and the pre-assistant view. */
  private _foldEvent(state: ReplayState, event: SessionEvent): void {
    if (event.type === 'request/header') state.header = { seq: event.seq, value: canonicalHeader(event.data.header) }
    if (event.type === 'image/offload') {
      const offloaded = new Map(event.data.targets.map(target => [target.seq, new Set(target.imageIndexes)]))
      state.surface = state.surface.map((node) => {
        const indexes = offloaded.get(node.seq)
        if (indexes === undefined) return node
        return {
          ...node,
          images: node.images.map((image, index) => (indexes.has(index) ? { ...image, offloaded: true as const } : image)),
        }
      })
    }
    const plan = isSurfaceEvent(event) ? planSurfaceTokens(state.surface, event) : undefined
    if (event.type === 'assistant/message') {
      state.anchorNodes = [...state.surface]
      state.anchorHeader = state.header
    }
    if (plan !== undefined) commitSurfaceTokens(state.surface, plan)
  }
}

export default TokenMeter
