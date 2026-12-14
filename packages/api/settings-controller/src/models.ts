/** Shared projection of the live LLM registry into the browser model catalog. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {
  ModelCatalog,
  ModelProviderGroup,
  ModelReasoning,
} from './types.ts'

/** Default per-provider deadline in milliseconds for `models.catalog()`. */
export const DEFAULT_CATALOG_PROVIDER_TIMEOUT_MS = 10_000
/** Default TTL in milliseconds for the Host in-memory model catalog cache; `0` disables caching. */
export const DEFAULT_CATALOG_CACHE_TTL_MS = 300_000
/**
 * Default maximum wait in milliseconds before an invalidated catalog refresh
 * falls back to the cached snapshot; `0` disables early fallback.
 */
export const DEFAULT_CATALOG_STALE_FALLBACK_MS = 150

const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Deployment configuration for {@link ModelController}. */
export interface ModelControllerConfig {
  /** Maximum time in milliseconds a single provider may take in `models.catalog()` before failing in isolation. */
  catalogProviderTimeoutMs: number
  /** Milliseconds a healthy Host model catalog snapshot stays fresh before stale-while-revalidate refresh; `0` disables caching. */
  catalogCacheTtlMs: number
  /** Maximum milliseconds an invalidated catalog refresh waits before returning the last cached snapshot; `0` waits for live completion. */
  catalogStaleFallbackMs: number
}

/** Validated configuration schema for {@link ModelController}. */
export const ModelControllerConfigSchema: Schema<Partial<ModelControllerConfig>, ModelControllerConfig> = Schema.object({
  catalogProviderTimeoutMs: Schema.number()
    .step(1)
    .min(1)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_CATALOG_PROVIDER_TIMEOUT_MS),
  catalogCacheTtlMs: Schema.number()
    .step(1)
    .min(0)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_CATALOG_CACHE_TTL_MS),
  catalogStaleFallbackMs: Schema.number()
    .step(1)
    .min(0)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_CATALOG_STALE_FALLBACK_MS),
})

class ProviderCatalogTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`model catalog load timed out after ${timeoutMs}ms`)
    this.name = 'ProviderCatalogTimeoutError'
  }
}

/**
 * Bound one provider's catalog discovery so a hanging adapter fails in isolation
 * without stalling healthy providers or leaking unhandled late rejections.
 */
async function withProviderTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const task = run(controller.signal)
  // Suppress an unhandled rejection if the slow provider fails after the deadline has already reported a timeout.
  void task.catch(() => undefined)
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderCatalogTimeoutError(timeoutMs)
      controller.abort(error)
      reject(error)
    }, timeoutMs)
    timer.unref()
  })
  try {
    return await Promise.race([task, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

/** Race a live refresh against a short stale-fallback deadline without cancelling the background refresh. */
async function raceWithStaleFallback(
  live: Promise<ModelCatalog>,
  fallback: () => ModelCatalog,
  waitMs: number,
): Promise<ModelCatalog> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<ModelCatalog>((resolve) => {
    timer = setTimeout(() => { resolve(fallback()) }, waitMs)
    timer.unref()
  })
  try {
    return await Promise.race([live, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @param providerTimeoutMs - per-provider deadline in milliseconds.
 * @param lastKnownGroups - optional per-provider last-known-good groups reused only on timeout.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
async function buildModelCatalog(
  ctx: Context,
  providerTimeoutMs: number,
  lastKnownGroups?: Map<string, ModelProviderGroup>,
): Promise<ModelCatalog> {
  const defaultSelection = ctx.agentDefaultModel.currentSelection()
  const providers = ctx.llm.listProviders()
  if (lastKnownGroups !== undefined) {
    const activeIds = new Set(providers.map(provider => provider.id))
    for (const id of lastKnownGroups.keys()) {
      if (!activeIds.has(id)) lastKnownGroups.delete(id)
    }
  }
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const entries = await withProviderTimeout(providerTimeoutMs, async (signal) => {
        const models = await ctx.llm.listModels(provider.id)
        return Promise.all(models.map(async (model) => {
          const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id, signal)
          let reasoning: ModelReasoning | undefined
          if (resolved.reasoning !== undefined) {
            reasoning = {
              efforts: resolved.reasoning.efforts.map(effort => ({
                id: effort.id,
                name: effort.name,
                ...(effort.description === undefined ? {} : { description: effort.description }),
              })),
              ...(resolved.reasoning.defaultEffort === undefined
                ? {}
                : { defaultEffort: resolved.reasoning.defaultEffort }),
            }
          }
          return {
            id: model.id,
            name: model.name,
            ...(model.description === undefined ? {} : { description: model.description }),
            ...(reasoning === undefined ? {} : { reasoning }),
            ...(model.badge === undefined ? {} : { badge: model.badge }),
          }
        }))
      })
      const group: ModelProviderGroup = { id: provider.id, name: provider.name, models: entries }
      if (lastKnownGroups !== undefined && entries.length > 0) lastKnownGroups.set(provider.id, group)
      return {
        kind: 'group' as const,
        group,
      }
    } catch (error) {
      if (error instanceof ProviderCatalogTimeoutError && lastKnownGroups !== undefined) {
        const fallback = lastKnownGroups.get(provider.id)
        if (fallback !== undefined) {
          return { kind: 'group' as const, group: fallback }
        }
      }
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  return {
    default: { ...defaultSelection },
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('models/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host model catalog and default-selection commands. */
    modelController: ModelController
  }
}

/** Global model selection API over the LLM registry and the configured Agent default. */
export class ModelController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel']
  static Config = ModelControllerConfigSchema
  private readonly config: ModelControllerConfig
  private readonly lastKnownGroups = new Map<string, ModelProviderGroup>()
  private cached: { readonly value: ModelCatalog; readonly builtAt: number } | undefined
  private dirty = false
  private version = 0
  private inflight: Promise<ModelCatalog> | undefined
  private disposed = false

  /**
   * @param ctx - Host context containing the model and configuration services.
   * @param config - validated deployment timing options.
   */
  constructor(ctx: Context, config: Partial<ModelControllerConfig> = {}) {
    super(ctx, 'modelController', { namespace: 'models' })
    this.config = ModelControllerConfigSchema(config)
    if (this.config.catalogCacheTtlMs > 0) {
      const invalidate = (): void => {
        this.dirty = true
        this.version += 1
      }
      ctx.on('llm/adapters-updated', invalidate)
      ctx.on('llm/models-updated', invalidate)
      ctx.on('settings/document-updated', invalidate)
      ctx.on('credentials/record-updated', invalidate)
      ctx.on('credentials/reference-updated', invalidate)
      if (ctx.llm.listProviders().length > 0) this.refreshInBackground()
    }
    ctx.effect(() => () => {
      this.disposed = true
      this.cached = undefined
      this.inflight = undefined
      this.lastKnownGroups.clear()
    }, 'model-controller: catalog cache')
  }

  /**
   * Make the default an account model after login when no provider API key is configured.
   * A saved default naming a listed account model is retained with its reasoning effort.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx, this.config.catalogProviderTimeoutMs)
    const models = catalog.groups.find(group => group.id === provider)?.models ?? []
    const model = models[0]
    if (model === undefined) throw new RemoteError('models/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved.provider === provider && models.some(listed => listed.id === saved.model)) return
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote
  catalog(): Promise<ModelCatalog> {
    if (this.config.catalogCacheTtlMs === 0) return this.startBuild()
    const cached = this.cached
    if (cached !== undefined && !this.dirty) {
      if (Date.now() - cached.builtAt >= this.config.catalogCacheTtlMs) this.refreshInBackground()
      return Promise.resolve(this.withCurrentDefault(cached.value))
    }
    const live = this.inflight ?? this.startBuild()
    if (cached === undefined || this.config.catalogStaleFallbackMs === 0) return live
    return raceWithStaleFallback(live, () => this.withCurrentDefault(cached.value), this.config.catalogStaleFallbackMs)
  }

  /** Return a cached catalog stamped with the live default model selection. */
  private withCurrentDefault(catalog: ModelCatalog): ModelCatalog {
    return { ...catalog, default: { ...this.ctx.agentDefaultModel.currentSelection() } }
  }

  /** Start one deduplicated catalog build and commit healthy snapshots to the Host cache. */
  private startBuild(): Promise<ModelCatalog> {
    const startVersion = this.version
    const groupsCache = this.config.catalogCacheTtlMs > 0 ? this.lastKnownGroups : undefined
    const operation = buildModelCatalog(this.ctx, this.config.catalogProviderTimeoutMs, groupsCache).then((result) => {
      if (!this.disposed && this.config.catalogCacheTtlMs > 0 && result.groups.length > 0 && result.failures.length === 0) {
        this.cached = { value: result, builtAt: Date.now() }
        if (this.version === startVersion) this.dirty = false
      }
      return result
    }).finally(() => {
      if (this.inflight === operation) this.inflight = undefined
    })
    this.inflight = operation
    return operation
  }

  /** Trigger one non-blocking background refresh when no refresh is already running. */
  private refreshInBackground(): void {
    if (this.disposed || this.inflight !== undefined) return
    void this.startBuild()
  }
}
