/** Model Remote catalog projection and account default-model initialization. */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { LlmAdapter, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmModelReasoningInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { ModelController, ModelControllerConfigSchema } from '../src/models.ts'
import SettingsController from '../src/index.ts'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'
import type { ModelCatalogSelection } from '../src/types.ts'

class CatalogAdapter extends LlmAdapter {
  constructor(
    private readonly name: string,
    private readonly models: readonly LlmModelInfo[] | Error,
    private readonly reasoning?: LlmModelReasoningInfo,
    private readonly exactError?: Error,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.name }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return this.models instanceof Error ? Promise.reject(this.models) : Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (this.exactError !== undefined) return Promise.reject(this.exactError)
    return Promise.resolve({
      provider, id: model, name: model,
      ...this.reasoning === undefined ? {} : { reasoning: this.reasoning },
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Catalog tests never enter provider streaming.
  }
}

const REASONING: LlmModelReasoningInfo = {
  efforts: [
    { id: brandString<ReasoningEffortId>('off'), name: 'Off' },
    { id: brandString<ReasoningEffortId>('high'), name: 'High' },
    { id: brandString<ReasoningEffortId>('max'), name: 'Max' },
  ],
  defaultEffort: brandString<ReasoningEffortId>('high'),
}

/**
 * Mount the model controller over the real LLM registry and an in-memory default.
 * @param options - the optional settings and credential providers.
 * @returns the context and its controller.
 */
async function boot(options: {
  readonly settings?: object
  readonly credentials?: object
  readonly catalogProviderTimeoutMs?: number
  readonly catalogCacheTtlMs?: number
  readonly catalogStaleFallbackMs?: number
} = {}) {
  const ctx = new Context()
  let selection: ModelCatalogSelection = { provider: 'deepseek-official', model: 'deepseek-chat' }
  await ctx.plugin(LlmRuntime)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => selection,
    saveSelection: (next: ModelCatalogSelection) => { selection = next; return Promise.resolve() },
  } as never)
  if (options.settings !== undefined) ctx.provide('settings', options.settings as never)
  if (options.credentials !== undefined) ctx.provide('credentials', options.credentials as never)
  const config = {
    ...(options.catalogProviderTimeoutMs === undefined ? {} : { catalogProviderTimeoutMs: options.catalogProviderTimeoutMs }),
    ...(options.catalogCacheTtlMs === undefined ? {} : { catalogCacheTtlMs: options.catalogCacheTtlMs }),
    ...(options.catalogStaleFallbackMs === undefined ? {} : { catalogStaleFallbackMs: options.catalogStaleFallbackMs }),
  }
  await ctx.plugin(ModelController, Object.keys(config).length === 0 ? undefined : config)
  return { ctx, models: ctx.modelController }
}

/**
 * Mount the model controller over the real settings document and Agent default-model service.
 * @param credentials - credential provider stub inspected for configured API keys.
 * @returns the configured context and its controller.
 */
async function bootConfigured(credentials: object) {
  const { ctx } = await configurationFixture({ hmr: false })
  await ctx.plugin(LlmRuntime)
  ctx.provide('credentials', credentials as never)
  await ctx.plugin(ModelController)
  return { ctx, models: ctx.modelController }
}

describe('models catalog', () => {
  it('groups successful providers and isolates provider failures', async () => {
    const { ctx, models } = await boot()
    ctx.llm.registerAdapter(['deepseek-official'], new CatalogAdapter('DeepSeek', [
      { provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { provider: 'deepseek-official', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: 'Reasoning model' },
    ], REASONING))
    ctx.llm.registerAdapter(['broken'], new CatalogAdapter('Broken Provider', new Error('catalog offline')))
    ctx.llm.registerAdapter(['metadata-broken'], new CatalogAdapter('Metadata Broken', [
      { provider: 'metadata-broken', id: 'listed', name: 'Listed' },
    ], undefined, new Error('reasoning metadata offline')))
    ctx.llm.registerAdapter(['empty'], new CatalogAdapter('Empty Provider', []))
    ctx.llm.registerAdapter(['duplicate'], new CatalogAdapter('Duplicate Provider', [
      { provider: 'duplicate', id: 'same', name: 'Same' },
      { provider: 'duplicate', id: 'same', name: 'Same Again' },
    ]))
    try {
      expect(await models.catalog()).toEqual({
        default: { provider: 'deepseek-official', model: 'deepseek-chat' },
        routableProviders: ['deepseek-official'],
        groups: [{
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: REASONING },
            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: 'Reasoning model', reasoning: REASONING },
          ],
        }],
        failures: [
          { id: 'broken', name: 'Broken Provider', message: 'catalog offline' },
          { id: 'metadata-broken', name: 'Metadata Broken', message: 'reasoning metadata offline' },
          {
            id: 'duplicate',
            name: 'Duplicate Provider',
            message: 'adapter returned invalid or duplicate model metadata for provider "duplicate"',
          },
        ],
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('preserves optional catalog metadata and string provider failures', async () => {
    const { ctx, models } = await boot()
    ctx.llm.registerAdapter(['plain'], new CatalogAdapter('Plain', [
      { provider: 'plain', id: 'plain-model', name: 'Plain Model' },
      { provider: 'plain', id: 'badged-model', name: 'Badged Model', badge: { text: { en: 'New', zh: '新' }, tone: 'info' } },
    ]))
    ctx.llm.registerAdapter(['described-reasoning'], new CatalogAdapter('Described Reasoning', [
      { provider: 'described-reasoning', id: 'reasoning-model', name: 'Reasoning Model' },
    ], {
      efforts: [{ id: brandString<ReasoningEffortId>('high'), name: 'High', description: 'More thinking' }],
    }))
    ctx.llm.registerAdapter(['string-failure'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error provider normalization is the scenario.
        return Promise.reject('string catalog failure')
      }
    }('String Failure', []))
    try {
      const catalog = await models.catalog()
      expect(catalog.groups).toEqual([
        { id: 'plain', name: 'Plain', models: [
          { id: 'plain-model', name: 'Plain Model' },
          { id: 'badged-model', name: 'Badged Model', badge: { text: { en: 'New', zh: '新' }, tone: 'info' } },
        ] },
        {
          id: 'described-reasoning',
          name: 'Described Reasoning',
          models: [{
            id: 'reasoning-model',
            name: 'Reasoning Model',
            reasoning: { efforts: [{ id: 'high', name: 'High', description: 'More thinking' }] },
          }],
        },
      ])
      expect(catalog.failures).toEqual([
        { id: 'string-failure', name: 'String Failure', message: 'string catalog failure' },
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('isolates hanging listModels and resolveModel providers at catalogProviderTimeoutMs without starving healthy providers', async () => {
    const { ctx, models } = await boot({ catalogProviderTimeoutMs: 40 })
    let abortedResolve = false
    const lateReject = Promise.withResolvers<readonly LlmModelInfo[]>()
    ctx.llm.registerAdapter(['healthy'], new CatalogAdapter('Healthy', [
      { provider: 'healthy', id: 'fast-model', name: 'Fast Model' },
    ]))
    ctx.llm.registerAdapter(['stalled-list'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        return lateReject.promise
      }
    }('Stalled List', []))
    ctx.llm.registerAdapter(['stalled-resolve'], new class extends CatalogAdapter {
      override resolveModel(_provider: string, _model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortedResolve = true
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
          }, { once: true })
        })
      }
    }('Stalled Resolve', [{ provider: 'stalled-resolve', id: 'slow-meta', name: 'Slow Meta' }]))
    try {
      const catalog = await models.catalog()
      expect(catalog.groups).toEqual([
        { id: 'healthy', name: 'Healthy', models: [{ id: 'fast-model', name: 'Fast Model' }] },
      ])
      expect(catalog.failures).toEqual([
        { id: 'stalled-list', name: 'Stalled List', message: 'model catalog load timed out after 40ms' },
        { id: 'stalled-resolve', name: 'Stalled Resolve', message: 'model catalog load timed out after 40ms' },
      ])
      expect(abortedResolve).toBe(true)
      // Late rejection after timeout settles cleanly without unhandled rejection.
      lateReject.reject(new Error('late transport failure'))
      await Promise.resolve()
    } finally { await ctx.fiber.dispose() }
  })

  it('validates catalogProviderTimeoutMs and forwards it through SettingsController', async () => {
    expect(() => ModelControllerConfigSchema({ catalogProviderTimeoutMs: 0 })).toThrow()
    expect(() => ModelControllerConfigSchema({ catalogProviderTimeoutMs: 1.5 })).toThrow()
    expect(() => ModelControllerConfigSchema({ catalogCacheTtlMs: -1 })).toThrow()
    expect(() => ModelControllerConfigSchema({ catalogStaleFallbackMs: -1 })).toThrow()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'healthy', model: 'fast-model' }),
      saveSelection: () => Promise.resolve(),
    } as never)
    await ctx.plugin(SettingsController, {
      catalogProviderTimeoutMs: 30,
      catalogCacheTtlMs: 60_000,
      catalogStaleFallbackMs: 20,
    })
    ctx.llm.registerAdapter(['healthy'], new CatalogAdapter('Healthy', [
      { provider: 'healthy', id: 'fast-model', name: 'Fast Model' },
    ]))
    ctx.llm.registerAdapter(['hung'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> { return new Promise(() => {}) }
    }('Hung', []))
    try {
      const catalog = await ctx.modelController.catalog()
      expect(catalog.groups).toHaveLength(1)
      expect(catalog.failures).toEqual([
        { id: 'hung', name: 'Hung', message: 'model catalog load timed out after 30ms' },
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('serves fresh and TTL-expired catalogs from Host memory with SWR, live default stamping, and opt-out at TTL=0', async () => {
    let version = 1
    let listCalls = 0
    const { ctx, models } = await boot({ catalogCacheTtlMs: 50, catalogStaleFallbackMs: 0 })
    ctx.llm.registerAdapter(['fast'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        listCalls += 1
        return Promise.resolve([{ provider: 'fast', id: `m-${version}`, name: `Model ${version}` }])
      }
    }('Fast', []))
    try {
      const first = await models.catalog()
      expect(first.groups[0]?.models[0]?.id).toBe('m-1')
      expect(listCalls).toBe(1)

      // Default selection updates are stamped live even on a cached hit.
      await ctx.agentDefaultModel.saveSelection({ provider: 'fast', model: 'm-1' })
      const warm = await models.catalog()
      expect(warm.default).toEqual({ provider: 'fast', model: 'm-1' })
      expect(listCalls).toBe(1)

      // After TTL expiry, catalog() returns stale immediately and triggers one background SWR refresh.
      version = 2
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
      try {
        const swr = await models.catalog()
        expect(swr.groups[0]?.models[0]?.id).toBe('m-1')
        // Calling again while SWR is in-flight does not start a second background refresh.
        await models.catalog()
        await vi.waitFor(() => { expect(listCalls).toBe(2) })
      } finally { now.mockRestore() }
      await vi.waitFor(async () => {
        expect((await models.catalog()).groups[0]?.models[0]?.id).toBe('m-2')
      })
    } finally { await ctx.fiber.dispose() }

    // catalogCacheTtlMs=0 disables caching and builds live on every call.
    let uncachedCalls = 0
    const liveBoot = await boot({ catalogCacheTtlMs: 0 })
    liveBoot.ctx.llm.registerAdapter(['live'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        uncachedCalls += 1
        return Promise.resolve([{ provider: 'live', id: 'm', name: 'M' }])
      }
    }('Live', []))
    try {
      await liveBoot.models.catalog()
      await liveBoot.models.catalog()
      expect(uncachedCalls).toBe(2)
    } finally { await liveBoot.ctx.fiber.dispose() }
  })

  it('falls back to cached catalog on slow invalidated refresh, reuses last-known-good groups on timeout, prunes removed providers, and pre-warms at startup', async () => {
    let slowGate: ReturnType<typeof Promise.withResolvers<readonly LlmModelInfo[]>> | undefined
    let hangOnNext = false
    let modelId = 'v1'
    const { ctx, models } = await boot({
      catalogProviderTimeoutMs: 40,
      catalogCacheTtlMs: 60_000,
      catalogStaleFallbackMs: 15,
    })
    const disposeExtra = ctx.llm.registerAdapter(['extra'], new CatalogAdapter('Extra', [
      { provider: 'extra', id: 'e1', name: 'E1' },
    ]))
    ctx.llm.registerAdapter(['primary'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        if (hangOnNext) return new Promise(() => {})
        if (slowGate !== undefined) return slowGate.promise
        return Promise.resolve([{ provider: 'primary', id: modelId, name: modelId }])
      }
    }('Primary', []))
    try {
      expect((await models.catalog()).groups.map(g => g.id)).toEqual(['extra', 'primary'])

      // Explicit invalidation + slow provider returns cached snapshot at catalogStaleFallbackMs while refresh completes in background.
      slowGate = Promise.withResolvers()
      modelId = 'v2'
      ctx.emit('llm/models-updated', 'primary')
      const fallback = await models.catalog()
      expect(fallback.groups.find(g => g.id === 'primary')?.models[0]?.id).toBe('v1')
      // A concurrent invalidation during the in-flight build keeps dirty=true until a fresh build finishes.
      ctx.emit('llm/models-updated', 'primary')
      slowGate.resolve([{ provider: 'primary', id: 'v2', name: 'v2' }])
      slowGate = undefined
      const afterInvalidation = await models.catalog()
      expect(afterInvalidation.groups.find(g => g.id === 'primary')?.models[0]?.id).toBe('v2')

      // Unregistering 'extra' prunes it from lastKnownGroups; timing out 'primary' reuses its last-known-good group.
      disposeExtra()
      hangOnNext = true
      const { ctx: noFallbackCtx, models: noFallbackModels } = await boot({
        catalogProviderTimeoutMs: 30,
        catalogCacheTtlMs: 60_000,
        catalogStaleFallbackMs: 0,
      })
      let hangPrimary = false
      const disposeSecond = noFallbackCtx.llm.registerAdapter(['removable'], new CatalogAdapter('Removable', [
        { provider: 'removable', id: 'r1', name: 'R1' },
      ]))
      noFallbackCtx.llm.registerAdapter(['primary'], new class extends CatalogAdapter {
        override listModels(): Promise<readonly LlmModelInfo[]> {
          if (hangPrimary) return new Promise(() => {})
          return Promise.resolve([{ provider: 'primary', id: 'v2', name: 'v2' }])
        }
      }('Primary', []))
      try {
        expect((await noFallbackModels.catalog()).groups.map(g => g.id)).toEqual(['removable', 'primary'])
        disposeSecond()
        hangPrimary = true
        const recovered = await noFallbackModels.catalog()
        expect(recovered.groups.map(g => g.id)).toEqual(['primary'])
        expect(recovered.groups[0]?.models[0]?.id).toBe('v2')
        expect(recovered.failures).toEqual([])
      } finally { await noFallbackCtx.fiber.dispose() }
    } finally { await ctx.fiber.dispose() }

    // Disposing while a build is in flight ignores the late settlement cleanly.
    const late = Promise.withResolvers<readonly LlmModelInfo[]>()
    const disposedBoot = await boot({ catalogCacheTtlMs: 60_000 })
    disposedBoot.ctx.llm.registerAdapter(['late'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> { return late.promise }
    }('Late', []))
    const pending = disposedBoot.models.catalog()
    await disposedBoot.ctx.fiber.dispose()
    late.resolve([{ provider: 'late', id: 'm', name: 'M' }])
    await pending

    // Startup pre-warm populates the cache when providers are already registered before ModelController mounts.
    let prewarmCalls = 0
    const prewarmCtx = new Context()
    await prewarmCtx.plugin(LlmRuntime)
    prewarmCtx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'prewarm', model: 'm1' }),
      saveSelection: () => Promise.resolve(),
    } as never)
    prewarmCtx.llm.registerAdapter(['prewarm'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        prewarmCalls += 1
        return Promise.resolve([{ provider: 'prewarm', id: 'm1', name: 'M1' }])
      }
    }('Prewarm', []))
    await prewarmCtx.plugin(ModelController, { catalogCacheTtlMs: 60_000 })
    try {
      await vi.waitFor(() => { expect(prewarmCalls).toBe(1) })
      expect((await prewarmCtx.modelController.catalog()).groups[0]?.id).toBe('prewarm')
      expect(prewarmCalls).toBe(1)
    } finally { await prewarmCtx.fiber.dispose() }
  })
})

describe('models initializeDefaultModel', () => {
  it('checks configured key references even for empty catalogs and skips profiles without keys', async () => {
    const describe = vi.fn(async () => ({ configured: true, writable: true }))
    const { ctx, models } = await boot({
      credentials: { describe },
      settings: { describe: () => [{ ns: 'profiles', value: {
        providers: { blank: { apiKeyEnv: '' }, absent: {}, configured: { apiKeyEnv: 'CUSTOM_KEY' } },
      } }] },
    })
    const routes = ['missing', 'blank', 'absent', 'configured']
    ctx.effect(() => ctx.llm.registerConfigurableProviders(routes.map(provider => ({
      provider, displayName: provider, settingsNs: 'profiles',
      settingsPath: provider === 'missing' ? ['missing', 'nested'] : ['providers', provider],
    }))))
    try {
      await expect(models.initializeDefaultModel()).resolves.toBeUndefined()
      expect(describe).toHaveBeenCalledExactlyOnceWith('CUSTOM_KEY')
      describe.mockRejectedValueOnce(new Error('credential read failed'))
      await expect(models.initializeDefaultModel()).rejects.toThrow('credential read failed')
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['settings', 'credentials'] as const)('refuses initialization without %s inspection', async (missing) => {
    const { ctx, models } = await boot({
      ...missing === 'settings' ? {} : { settings: {} },
      ...missing === 'credentials' ? {} : { credentials: {} },
    })
    try {
      await expect(models.initializeDefaultModel()).rejects.toMatchObject({ code: 'models/provider-credentials-unavailable' })
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    { outcome: 'replaces a default of another provider', configuredKey: false, saved: { provider: 'removed', model: 'saved' }, replaced: true },
    { outcome: 'keeps the default when another API key is configured', configuredKey: true, saved: { provider: 'removed', model: 'saved' }, replaced: false },
    {
      outcome: 'keeps a listed account model with its effort', configuredKey: false, replaced: false,
      saved: { provider: 'deepseek-account', model: 'second-model', reasoningEffort: brandString<ReasoningEffortId>('max') },
    },
    {
      outcome: 'replaces an account model the account no longer lists', configuredKey: false, replaced: true,
      saved: { provider: 'deepseek-account', model: 'delisted-model', reasoningEffort: brandString<ReasoningEffortId>('max') },
    },
  ])('account login $outcome', async ({ configuredKey, saved, replaced }) => {
    const describe = vi.fn(async () => ({ configured: configuredKey, writable: true }))
    const { ctx, models } = await bootConfigured({ describe })
    ctx.effect(() => ctx.llm.registerAdapter(['deepseek-account'], new CatalogAdapter('Account', [
      { provider: 'deepseek-account', id: 'first-model', name: 'First' },
      { provider: 'deepseek-account', id: 'second-model', name: 'Second' },
    ], REASONING)))
    ctx.effect(() => ctx.llm.registerConfigurableProviders([
      { provider: 'deepseek-account', displayName: 'Account', settingsNs: 'account', settingsPath: [] },
      { provider: 'removed-model-provider', displayName: 'Custom', settingsNs: 'first', settingsPath: ['providers', 'custom'] },
    ]))
    vi.spyOn(ctx.settings, 'describe').mockReturnValue([{
      ns: 'first' as never, autoGenerate: false, schema: {}, revision: 0, applies: 'live',
      value: { providers: { custom: { apiKeyEnv: 'CUSTOM_API_KEY', models: [] } } },
    }])
    await ctx.agentDefaultModel.saveSelection(saved)
    await models.initializeDefaultModel()
    expect(describe).toHaveBeenCalledWith('CUSTOM_API_KEY')
    expect(ctx.agentDefaultModel.currentSelection()).toEqual(replaced
      ? { provider: 'deepseek-account', model: 'first-model', reasoningEffort: 'high' }
      : saved)
  })

  it('initializes the account model without reasoning metadata and rejects an empty account catalog', async () => {
    const { ctx, models } = await bootConfigured({ describe: vi.fn() })
    const dispose = ctx.llm.registerAdapter(['deepseek-account'], new CatalogAdapter('Account', [
      { provider: 'deepseek-account', id: 'basic', name: 'Basic' },
    ]))
    await models.initializeDefaultModel()
    expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'deepseek-account', model: 'basic' })
    dispose()
    await expect(models.initializeDefaultModel()).rejects.toMatchObject({
      code: 'models/provider-models-unavailable', details: { provider: 'deepseek-account' },
    })
  })
})
