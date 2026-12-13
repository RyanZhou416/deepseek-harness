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
  ModelReasoning,
} from './types.ts'

/** Default per-provider deadline in milliseconds for `models.catalog()`. */
export const DEFAULT_CATALOG_PROVIDER_TIMEOUT_MS = 10_000

const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Deployment configuration for {@link ModelController}. */
export interface ModelControllerConfig {
  /** Maximum time in milliseconds a single provider may take in `models.catalog()` before failing in isolation. */
  catalogProviderTimeoutMs: number
}

/** Validated configuration schema for {@link ModelController}. */
export const ModelControllerConfigSchema: Schema<Partial<ModelControllerConfig>, ModelControllerConfig> = Schema.object({
  catalogProviderTimeoutMs: Schema.number()
    .step(1)
    .min(1)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_CATALOG_PROVIDER_TIMEOUT_MS),
})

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
      const error = new Error(`model catalog load timed out after ${timeoutMs}ms`)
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

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @param providerTimeoutMs - per-provider deadline in milliseconds.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
async function buildModelCatalog(ctx: Context, providerTimeoutMs: number): Promise<ModelCatalog> {
  const defaultSelection = ctx.agentDefaultModel.currentSelection()
  const providers = ctx.llm.listProviders()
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
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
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
  private readonly providerTimeoutMs: number

  /**
   * @param ctx - Host context containing the model and configuration services.
   * @param config - validated deployment timing options.
   */
  constructor(ctx: Context, config: Partial<ModelControllerConfig> = {}) {
    super(ctx, 'modelController', { namespace: 'models' })
    this.providerTimeoutMs = ModelControllerConfigSchema(config).catalogProviderTimeoutMs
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
    const catalog = await buildModelCatalog(this.ctx, this.providerTimeoutMs)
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
    return buildModelCatalog(this.ctx, this.providerTimeoutMs)
  }
}
