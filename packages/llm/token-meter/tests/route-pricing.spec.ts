import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmRuntime, LlmAdapter, createMessage, createToolResultMessage, createUserMessage, projectFilesToText, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmImageRequestPricing, Message, StreamChunk, TokenUsage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { type SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { Session, canonicalHeader } from '@deepseek-ai/dsh-session-store'
import type { EpochHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { estimateContent, estimateMessage } from '../src/estimate.ts'

/** Adapter double declaring fixed per-occurrence image prices for one route. */
class PricingAdapter extends LlmAdapter {
  constructor(private readonly pricing: (model: string) => LlmImageRequestPricing | undefined) {
    super()
  }

  override imageRequestPricing(_provider: string, model: string): LlmImageRequestPricing | undefined {
    return this.pricing(model)
  }

  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('the pricing adapter double does not stream')
  }
}

const VISUAL_TOKENS = 100
const HANDLE_TEXT = 'Image handle text'

const fixedPricing: LlmImageRequestPricing = {
  priceImages: images => images.map(() => ({ visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT })),
}

function imageRef(name: string): ImageAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(`sha256:${name.padEnd(8, '0')}`),
    mediaType: 'image/png',
    bytes: 2048,
    width: 800,
    height: 800,
    name,
  }
}

function imageMessage(name: string, text = 'look at this'): UserMessage {
  return createUserMessage({
    content: [
      { type: 'text', text },
      { type: 'image', attachment: imageRef(name) },
    ],
    source: { kind: 'user' },
  })
}

function fileRef(name: string): FileAttachmentRef {
  return {
    attachmentId: brandString<AttachmentId>(`sha256:${'ab'.repeat(32)}`),
    name,
    bytes: 2_447_000_000,
  }
}

function header(model: string): EpochHeader {
  return canonicalHeader({ config: { provider: 'mock', model } })
}

interface Harness {
  ctx: Context
  meter: TokenMeter
  session: Session
}

async function harness(pricing: (model: string) => LlmImageRequestPricing | undefined): Promise<Harness> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(MemorySessionDataService)
  new SessionProjectionRegistry(ctx)
  ctx.provide('attachments', {
    fileHostPath: (ref: FileAttachmentRef) => `/host/${ref.name}`,
  } as never)
  ctx.provide('fs', {
    processPathFromHostPath: (path: string) => path.replace('/host/', '/sandbox/'),
  } as never)
  const llm = new LlmRuntime(ctx)
  llm.registerAdapter(['mock'], new PricingAdapter(pricing))
  await ctx.plugin(TokenMeter)
  const meter = ctx.tokenMeter
  return {
    ctx,
    meter,
    session: await createUnpublishedSession(ctx, { id: brandString<SessionId>('route-priced'), projections: [imageOffloadProjection] }),
  }
}

/** Route price of one image-bearing message under the fixed pricing double. */
function routedMessageTokens(message: Message): number {
  const imageFree = estimateMessage({
    ...message,
    content: message.content.filter(block => block.type !== 'image'),
  })
  return imageFree + VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }])
}

function appendSuccessfulCall(session: Session, value: EpochHeader, usage?: TokenUsage): void {
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', { header: value, reason: 'initial' })
  session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      source: { kind: 'model', provider: value.config.provider, model: value.config.model },
    }),
    ...usage === undefined ? {} : { usage },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
}

describe('request projection pricing', () => {
  it('prices file blocks as the exact handle text dispatched to the provider', async () => {
    const { meter, session } = await harness(() => undefined)
    const ref = fileRef('archive.zip')
    const message = createUserMessage({
      content: [{ type: 'file', attachment: ref }],
      source: { kind: 'user' },
    })
    session.append('user/message', message, { surfaceOp: 'append' })

    const measurement = meter.measure(session)
    const projected = projectFilesToText([message], file => `/sandbox/${file.name}`)[0]
    if (projected === undefined) throw new Error('missing projected file message')
    expect(measurement.nodes[0]?.tokens).toBe(estimateMessage(projected))
    expect(measurement.nodes[0]?.tokens).toBeGreaterThan(estimateMessage(message))
  })

  it('prices a first multimodal request estimate with the routed visual tokens', async () => {
    const { ctx, meter, session } = await harness(() => fixedPricing)
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })

    const measurement = meter.measure(session)
    const expectedNode = routedMessageTokens(message)
    expect(measurement.nodes).toHaveLength(1)
    const node = measurement.nodes[0]!
    expect(node.tokens).toBe(expectedNode)
    expect(node.heuristicTokens).toBe(estimateMessage(message))
    expect(node.tokens).toBeGreaterThan(node.heuristicTokens)
    expect(measurement.baseline.kind).toBe('estimated')
    expect(measurement.surfaceTokens).toBe(expectedNode)
    expect(measurement.totalTokens).toBe(expectedNode)
    const breakdown = ctx.sessionProjections.getProjections(session).values.contextBreakdown
    expect(breakdown).toEqual({ systemTokens: 0, toolsTokens: 0, messageTokens: estimateMessage(message) })
    expect(breakdown?.messageTokens).not.toBe(measurement.surfaceTokens)
  })

  it('adds a post-anchor image at its routed price on top of provider usage', async () => {
    const { meter, session } = await harness(() => fixedPricing)
    const usage: TokenUsage = { inputTokens: 5000, outputTokens: 50 }
    appendSuccessfulCall(session, header('vision'), usage)
    const before = meter.measure(session)
    expect(before.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })

    const message = imageMessage('fresh')
    session.append('user/message', message, { surfaceOp: 'append' })
    const after = meter.measure(session)
    expect(after.baseline).toMatchObject({ kind: 'usage', tokens: 5050 })
    expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(routedMessageTokens(message))
    expect(after.totalTokens).toBe(5050 + after.surfaceDeltaTokens)
  })

  it('reprices the surface under the substitution pricing of a text-only route', async () => {
    const placeholder = '[image omitted for the text-only route]'
    const substitution: LlmImageRequestPricing = {
      priceImages: images => images.map(() => ({ visualTokens: 0, text: placeholder })),
    }
    const { meter, session } = await harness(model => (model === 'vision' ? fixedPricing : substitution))
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })

    const textOnly = meter.measure(session, header('text-only'))
    const imageFree = estimateMessage({
      ...message,
      content: message.content.filter(block => block.type !== 'image'),
    })
    expect(textOnly.nodes[0]!.tokens)
      .toBe(imageFree + estimateContent([{ type: 'text', text: placeholder }]))
    expect(textOnly.totalTokens).toBeLessThan(meter.measure(session).totalTokens)
  })

  it('keeps the fixed heuristic for routes and services that declare no pricing', async () => {
    const { meter, session } = await harness(() => undefined)
    const message = imageMessage('photo')
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const declared = meter.measure(session)
    expect(declared.nodes[0]!.tokens).toBe(estimateMessage(message))

    const unknownRoute = meter.measure(
      session,
      canonicalHeader({ config: { provider: 'unregistered', model: 'any' } }),
    )
    expect(unknownRoute.nodes[0]!.tokens).toBe(estimateMessage(message))
  })

  it('reprices logged offloads without changing surface node identities or heuristic totals', async () => {
    const placeholder = '[offloaded]'
    const markedPricing: LlmImageRequestPricing = {
      priceImages: images => images.map(block => (block.offloaded === true
        ? { visualTokens: 0, text: placeholder }
        : { visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT })),
    }
    const { ctx, meter, session } = await harness(() => markedPricing)
    session.append('turn/start', { turn: 1 })
    const older = imageMessage('older')
    const newer = imageMessage('newer')
    const olderSeq = session.append('user/message', older, { surfaceOp: 'append' }).seq
    session.append('user/message', newer, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const before = meter.measure(session)
    expect(before.nodes.map(node => node.tokens)).toEqual([routedMessageTokens(older), routedMessageTokens(newer)])

    session.append('image/offload', { targets: [{ seq: olderSeq, imageIndexes: [0] }] })
    const after = meter.measure(session)
    const imageFree = estimateMessage({ ...older, content: older.content.filter(block => block.type !== 'image') })
    expect(after.nodes[0]!.tokens).toBe(imageFree + estimateContent([{ type: 'text', text: placeholder }]))
    expect(after.nodes[1]!.tokens).toBe(routedMessageTokens(newer))
    expect(after.totalTokens).toBeLessThan(before.totalTokens)
    expect(after.nodes.map(node => node.seq)).toEqual(before.nodes.map(node => node.seq))
    expect(after.nodes.map(node => node.heuristicTokens)).toEqual(before.nodes.map(node => node.heuristicTokens))
    const breakdown = ctx.sessionProjections.getProjections(session).values.contextBreakdown
    expect(breakdown?.messageTokens).toBe(after.nodes.reduce((total, node) => total + node.heuristicTokens, 0))
    const restored = await createUnpublishedSession(ctx, {
      id: brandString<SessionId>('offloaded-restored'),
      seed: session.snapshotEvents(),
      projections: [imageOffloadProjection],
    })
    expect(meter.measure(restored).surfaceTokens).toBe(after.surfaceTokens)
  })

  it('fails loud when a route answers a mismatched occurrence count', async () => {
    const broken: LlmImageRequestPricing = { priceImages: () => [] }
    const { meter, session } = await harness(() => broken)
    session.append('user/message', imageMessage('photo'), { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    expect(() => meter.measure(session))
      .toThrow('route image pricing answered 0 prices for 1 occurrences')
  })

  it('offloads one of two equal attachments without rewriting the prior usage anchor', async () => {
    const placeholder = '[offloaded]'
    const { ctx, meter, session } = await harness(() => ({
      priceImages: images => images.map(block => block.offloaded === true
        ? { visualTokens: 0, text: placeholder }
        : { visualTokens: VISUAL_TOKENS, text: HANDLE_TEXT }),
    }))
    try {
      const ref = imageRef('same')
      const source = session.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: ref }, { type: 'image', attachment: ref }],
      }), { surfaceOp: 'append' })
      appendSuccessfulCall(session, header('vision'), { inputTokens: 5000, outputTokens: 10 })
      const before = meter.measure(session)
      session.append('image/offload', { targets: [{ seq: source.seq, imageIndexes: [0] }] })
      const after = meter.measure(session)
      const saving = VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }])
        - estimateContent([{ type: 'text', text: placeholder }])
      expect(after.baseline).toEqual(before.baseline)
      expect(after.surfaceDeltaTokens - before.surfaceDeltaTokens).toBe(-saving)
      expect(after.totalTokens).toBe(before.totalTokens - saving)
      expect(after.nodes[0]?.heuristicTokens).toBe(before.nodes[0]?.heuristicTokens)
      const projection = session.deriveMessages()[0]!
      expect(projection.content).toEqual([{ type: 'image', attachment: ref, offloaded: true }, { type: 'image', attachment: ref }])
      expect(estimateMessage(projection)).toBe(after.nodes[0]?.heuristicTokens)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('prices tool-result images through the same route pricing', async () => {
    const { meter, session } = await harness(() => fixedPricing)
    const result = createToolResultMessage({
      callId: brandString<ToolCallId>('call-1'),
      content: [
        { type: 'text', text: 'screenshot below' },
        { type: 'image', attachment: imageRef('nested') },
      ],
      isError: false,
    })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    session.append('request/header', { header: header('vision'), reason: 'initial' })
    const measurement = meter.measure(session)
    const imageFree = estimateMessage(createToolResultMessage({
      callId: brandString<ToolCallId>('call-1'),
      content: [{ type: 'text', text: 'screenshot below' }],
      isError: false,
    }))
    expect(measurement.nodes[0]!.tokens)
      .toBe(imageFree + VISUAL_TOKENS + estimateContent([{ type: 'text', text: HANDLE_TEXT }]))
  })
})

describe('checkpointed prices', () => {
  type CheckpointSource = Extract<UserMessage['source'], { readonly kind: 'compact-checkpoint' }>

  /** Replace every surface node but the last with one summary, the way a compaction does. */
  function compact(session: Session, label: string): void {
    const nodes = session.surface.nodes
    const source: CheckpointSource = { kind: 'compact-checkpoint', compactionId: label as CheckpointSource['compactionId'] }
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `summary ${label}` }], source }), {
      surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes.at(-2)! }, sourceEventSeqs: nodes.slice(0, -1),
    })
  }

  /**
   * Restore `source` from its events with the checkpoint rows it reported, and measure it cold.
   * The provider seeds the registered state cells from those rows; the price cache is a registry
   * checkpoint extension, so only `hydrate` installs it.
   */
  function restoredMeasure(ctx: Context, source: Session, rows: ReturnType<Context['sessionProjections']['checkpoint']>) {
    const events = source.snapshotEvents()
    const provider = ctx.get('sessionData')
    if (!(provider instanceof MemorySessionDataService)) throw new Error('harness() mounts the Memory provider')
    const checkpoint = JSON.parse(JSON.stringify(rows)) as ReturnType<Context['sessionProjections']['checkpoint']>
    const data = provider.replayDecodedLog({
      header: source.header,
      events,
      inheritedEventCount: SessionLogOffset(0),
      eventState: 'shared-frozen',
    }, { checkpoint })
    const restored = Session.fromData(data, { mode: 'restore', projections: [imageOffloadProjection] })
    ctx.sessionProjections.hydrate(restored, checkpoint)
    const read = vi.spyOn(restored, 'eventAt')
    const measured = ctx.tokenMeter.measure(restored)
    return { measured, reads: read.mock.calls.map(([seq]) => seq) }
  }

  it.each([
    ['an anchor that is a surface prefix', false],
    ['an anchor that a later replacement made a non-prefix', true],
  ])('seeds from %s and measures like a complete replay, replaying only events after the cut', async (_, replaceAfterAnchor) => {
    const { ctx, meter, session } = await harness(model => model === 'vision' ? fixedPricing : undefined)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', imageMessage('first'), { surfaceOp: 'append' })
    appendSuccessfulCall(session, header('vision'), { inputTokens: 5_000, outputTokens: 10 })
    const offloaded = session.append('user/message', imageMessage('offloaded'), { surfaceOp: 'append' }).seq
    session.append('image/offload', { targets: [{ seq: offloaded, imageIndexes: [0] }] })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'more' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    if (replaceAfterAnchor) compact(session, 'after-anchor')
    meter.measure(session)
    const rows = ctx.sessionProjections.checkpoint(session)
    const cut = session.seq
    // Later events, including a header change and a replacement, replay onto the seeded prices.
    session.append('user/message', imageMessage('later'), { surfaceOp: 'append' })
    session.append('request/header', { header: header('text-only'), reason: 'change' })
    compact(session, 'after-cut')
    const expected = meter.measure(session)
    const { measured, reads } = restoredMeasure(ctx, session, rows)
    expect(measured).toEqual({ ...expected, logRevision: expected.logRevision + 1 })
    expect(reads.every(seq => seq >= cut - 8)).toBe(true)
  })

  it.each([
    ['a missing row', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => { delete rows['$ext:tokenMeter'] }],
    ['an older row version', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => { rows['$ext:tokenMeter']!.ver = 0 }],
    ['a cut past the log end', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => { rows['$ext:tokenMeter']!.seq = 10_000 }],
    ['a malformed value', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => { rows['$ext:tokenMeter']!.val = { surface: 'x' } }],
    ['a header reference that is not a header', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => {
      (rows['$ext:tokenMeter']!.val as { headerSeq: number }).headerSeq = 1
    }],
    ['an anchor header reference that is not a header', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => {
      (rows['$ext:tokenMeter']!.val as { anchorHeaderSeq: number }).anchorHeaderSeq = 1
    }],
    ['an anchor prefix longer than the surface', (rows: Record<string, { ver: number; seq: number; val: unknown }>) => {
      (rows['$ext:tokenMeter']!.val as { anchor: unknown }).anchor = { prefix: 99 }
    }],
  ])('replays from the log start after %s', async (_, corrupt) => {
    const { ctx, meter, session } = await harness(() => undefined)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', imageMessage('first'), { surfaceOp: 'append' })
    appendSuccessfulCall(session, header('plain'), { inputTokens: 900, outputTokens: 10 })
    const expected = meter.measure(session)
    type Rows = Record<string, { ver: number; seq: number; val: unknown }>
    const rows = JSON.parse(JSON.stringify(ctx.sessionProjections.checkpoint(session))) as Rows
    corrupt(rows)
    const { measured, reads } = restoredMeasure(ctx, session, rows as never)
    expect(measured).toEqual({ ...expected, logRevision: expected.logRevision + 1 })
    expect(reads).toContain(0)
  })
})
