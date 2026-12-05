/**
 * Shared directory application catalog, preference, and launch carrier for controls and menus.
 * A failed availability read stays retryable instead of becoming an empty catalog.
 */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  OPEN_IN_APP_APPS_ROUTE, OPEN_IN_APP_OPEN_ROUTE,
  type OpenInAppAppsPayload, type OpenInAppOpenPayload,
} from '@deepseek-ai/dsh-host-open-in-app/shared'

import { APP_LABEL_KEY } from './applications.ts'
import type { OpenInAppOutcome } from './outcome.ts'

/** Shared launch status for controls targeting the captured workspace path. */
export interface OpenInAppLaunchState {
  readonly phase: 'idle' | 'busy' | 'error'
  readonly path: string | null
}

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>

/**
 * Owns the once-per-page availability read, the persisted last choice, and
 * the launch POST. Availability and choice publish through uSES-safe sources
 * so Session menus and directory controls share the same catalog and choice.
 */
export class OpenInAppController {
  /** Installed app ids in host menu order; null until the host answered. */
  readonly apps: SnapshotStore<readonly string[] | null> = createSnapshotStore<readonly string[] | null>(null)
  /** Last chosen app id, or empty before the first choice, shared across sessions and browser restarts. */
  readonly choice: SnapshotStore<string> = createSnapshotStore<string>('', {
    persist: { name: 'dsh.open-in-app.choice' },
  })

  /** Current launch, shared by pointer and keyboard gestures. */
  readonly operation = createSnapshotStore<OpenInAppLaunchState>({ phase: 'idle', path: null })

  /**
   * Resolve the remembered nameable installed application, with the button's first-app fallback.
   * Retries an availability read that failed or has not answered yet.
   * @returns the installed app id, or undefined while unavailable.
   */
  currentApp(): string | undefined {
    if (this.apps.getSnapshot() === null) void this.load()
    const apps = (this.apps.getSnapshot() ?? []).filter(id => APP_LABEL_KEY[id] !== undefined)
    const choice = this.choice.getSnapshot()
    return apps.includes(choice) ? choice : apps[0]
  }

  private loading: Promise<void> | undefined
  private loaded = false
  private generation = 0

  /**
   * @param fetcher - HTTP carrier for the apps read and the launch POST.
   */
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  /**
   * Read availability; concurrent calls share the read, and a failed read
   * leaves the next call free to retry. A successful answer stays cached.
   * @returns after availability is published or the attempt failed.
   */
  load(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    if (this.loading !== undefined) return this.loading
    const generation = this.generation
    const loading = this.run(generation)
      .then(
        () => { if (generation === this.generation) this.loaded = true },
        () => { /* A failed read is retried by the next load(). */ },
      )
      .finally(() => { if (this.loading === loading) this.loading = undefined })
    this.loading = loading
    return loading
  }

  /**
   * Drop the cached answer and re-read it after the Host generation changed.
   * @returns after the replacement attempt settles.
   */
  reset(): Promise<void> {
    this.generation += 1
    this.loaded = false
    this.loading = undefined
    return this.load()
  }

  /**
   * Remember one picked app id.
   * @param appId - catalog id from the availability list.
   */
  choose(appId: string): void {
    if (this.operation.getSnapshot().phase !== 'busy') this.choice.set(appId)
  }

  /**
   * Launch one installed app on a workspace directory.
   * @param appId - catalog id from the availability list.
   * @param path - the session's absolute workspace directory.
   * Concurrent gestures are ignored until the current Host request settles.
   * @returns the acknowledged handoff, or `{ kind: 'skipped' }` while another
   * launch holds the operation, or a named failure when the Host refuses or
   * cannot be reached. Host and transport failures resolve without rejecting.
   */
  async launch(appId: string, path: string): Promise<OpenInAppOutcome> {
    if (this.operation.getSnapshot().phase === 'busy') return { kind: 'skipped' }
    this.operation.set({ phase: 'busy', path })
    const body: OpenInAppOpenPayload = { app: appId, path }
    try {
      const response = await this.fetcher(OPEN_IN_APP_OPEN_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(`open failed: HTTP ${String(response.status)}`)
      this.operation.set({ phase: 'idle', path })
      return { kind: 'opened' }
    } catch (_error) {
      // Refusal and transport failure share the same user-visible outcome.
      this.operation.set({ phase: 'error', path })
      return { kind: 'failed', failure: 'openError' }
    }
  }

  /**
   * Read and publish availability for one generation.
   * @param generation - the controller generation this read belongs to.
   * @returns after the answer is published, or rejects when the read failed
   * (a failed read leaves the previous list in place and may be retried).
   */
  private async run(generation: number): Promise<void> {
    const payload = await this.readAppsPayload()
    if (generation !== this.generation) return
    const apps = Array.isArray(payload.apps) ? payload.apps.filter(id => typeof id === 'string') : []
    this.apps.set(apps)
  }

  /** The Host's opener payload; a non-OK reply rejects so the next load retries it. */
  private async readAppsPayload(): Promise<OpenInAppAppsPayload> {
    const response = await this.fetcher(OPEN_IN_APP_APPS_ROUTE, { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`open-in-app availability failed: HTTP ${String(response.status)}`)
    return await response.json() as OpenInAppAppsPayload
  }
}
