/**
 * Quota tracking for pool members: polls the providers' usage endpoints
 * (the same normalized `ProviderUsage` shape the Settings page consumes) and
 * turns the windows into a scheduling score.
 *
 * The score is a REQUIRED BURN RATE: the fraction of the window that must be
 * consumed per millisecond for the quota to be exactly used up at reset time
 * (`remaining / timeUntilReset`). Subscription quota does not roll over, so a
 * window about to reset with plenty left is the most urgent to spend — the
 * `quota_aware` strategy therefore prefers the highest-urgency member, which
 * over time converges on every window hitting zero right at its reset.
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { isMissingOrInvalidCredential, OAuthEndpointError } from './common.js'
import type { ProviderUsage, UsageFailureReason, UsageWindow } from './common.js'
import type { ProviderId } from '../auth/store.js'
import type { ConcretePoolMember } from './pool-family.js'
import type { UnifiedRateLimitState } from './unified-rate-limit.js'
import type { PersistedUsageAccount, PersistedUsageWindow, UsageStore } from './usage-store.js'

/** Near-full members are tried only after members below this fill level. */
export const QUOTA_FULL_PERCENT = 95
/**
 * Exhausted subscription windows stop routing unless Codex reports remaining
 * purchased credits. A missing or zero balance is not permission to spend.
 */
export const QUOTA_EXHAUSTED_PERCENT = 100
/** How long a usage snapshot is trusted before a background refresh. */
export const USAGE_TTL_MS = 5 * 60_000

/** Assumed window length when the provider discloses no `resetsAt`. */
const FALLBACK_HORIZON_MS: Record<UsageWindow['kind'], number> = {
  session: 5 * 60 * 60_000,
  weekly: 7 * 24 * 60 * 60_000,
  monthly: 30 * 24 * 60 * 60_000,
  other: 30 * 24 * 60 * 60_000,
}

/** The scheduling view of one member's quota. */
export interface MemberQuota {
  /** False when a window is near-full or the login is gone. */
  available: boolean
  /** A known exhausted window with no remaining Codex credits. */
  exhausted?: true
  /**
   * Included windows are exhausted, but Codex still reports spendable credits.
   * Ranked after every account that still has included quota.
   */
  creditFunded?: true
  /** Burn rate in strategy-specific units; 0 when unmeasured. */
  urgency: number
  /** Epoch ms of the snapshot this was computed from; 0 when none. */
  fetchedAt: number
  /** Applicable usage windows from the snapshot, when known (used by pool scheduling & Claude floor checks). */
  windows?: readonly UsageWindow[]
  /** True when the account holds a reset credit expiring soon (prefer spending before expiry). */
  preferFreshCredit?: boolean
  /**
   * True only when scored from a fresh, successful, supported snapshot that
   * contained at least one window applicable to this member. Absent for
   * unsupported providers, fetch errors, negative-cache fallbacks, stale SWR
   * reads, and snapshots without an applicable window.
   */
  freshEvidence?: true
}

/** Options controlling freshness requirements for {@link PoolUsageTracker.quotaFor}. */
export interface QuotaLookupOptions {
  /** Await a live refresh when the cached snapshot is stale instead of serving SWR. */
  fresh?: boolean
  /** Require a snapshot fetched at or after this epoch ms (still respects failure cooldowns). */
  minFetchedAt?: number
}

/** Options controlling cache-bypass pacing for {@link PoolUsageTracker.snapshotFor}. */
export interface UsageSnapshotOptions {
  /**
   * Minimum interval in ms between forced cache bypasses for one account
   * (used by status-bar badge clicks with `resetPoolHealth: false`).
   * Omitted by Settings' manual Refresh, which always bypasses a fresh snapshot.
   */
  minForceIntervalMs?: number
}

/** A successful snapshot, cached until `ttlMs` (or the entry's own `cooldownMs`) elapses. */
interface SnapshotEntry {
  snapshot: ProviderUsage
  fetchedAt?: number
  error?: undefined
  at: number
  cooldownMs?: undefined
}

/**
 * A cached fetch failure — the negative-cache counterpart of {@link SnapshotEntry}.
 * Without this, a failing endpoint (a 429, a timeout) is retried on every
 * single `quotaFor`/`snapshotFor` call, since nothing about a rejected
 * promise ever reached `entries`. For an endpoint that rate-limits
 * progressively (each hit within the window pushes the next one further
 * out), that retry storm is a permanent lockout, not a transient blip.
 *
 * `lastSnapshot` carries forward the most recent successful fetch, when one
 * exists, so a member/display that was showing real data before this
 * failure keeps showing it (stale, but not blank) through the cooldown
 * instead of falling back to the zero-urgency/no-data degraded state.
 */
interface FailureEntry {
  snapshot?: undefined
  error: unknown
  at: number
  /** Overrides `ttlMs` — the endpoint's own `retry-after` when it sent one. */
  cooldownMs: number
  /** The last successful snapshot before this failure, when one exists. */
  lastSnapshot?: ProviderUsage
  lastSnapshotAt?: number
}

type CacheEntry = SnapshotEntry | FailureEntry

/** Options for constructing a {@link PoolUsageTracker}. */
export interface PoolUsageTrackerOptions {
  /**
   * Providers whose quota is updated passively from inference response headers
   * and only re-queried against the usage endpoint on an explicit manual
   * refresh (`force: true`). Prevents background polling from tripping strict
   * usage-endpoint rate limits (such as Anthropic's `/api/oauth/usage`).
   */
  readonly passiveProviders?: ReadonlySet<ProviderId>
  /** Optional durable cache store for seeding last-known readings and cooldowns across restarts. */
  readonly store?: UsageStore
  /** Optional local-only login check so cold passive reads still reject logged-out accounts without network I/O. */
  readonly hasSession?: (provider: ProviderId, account: string) => Promise<boolean>
}

/** Active cooldown on the upstream usage endpoint itself, kept separate from passive snapshots. */
interface EndpointCooldown {
  at: number
  cooldownMs: number
  error: unknown
}

/**
 * Per-ACCOUNT usage snapshots with in-flight dedupe and
 * stale-while-revalidate refresh. Providers without a usage endpoint
 * (copilot) resolve no fetcher and score a constant zero urgency — which
 * naturally ranks them behind every measured member. Fetchers are resolved
 * lazily per (provider, account) so accounts added after startup join
 * tracking on their first score.
 */
export class PoolUsageTracker {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<ProviderUsage>>()
  private readonly expiredFetches = new WeakSet<Promise<ProviderUsage>>()
  /** Start timestamp of the last rate-limited forced refresh per `provider/account`. */
  private readonly lastLimitedForceAt = new Map<string, number>()
  /** Live usage-endpoint failure cooldowns per `provider/account`, preserved across passive header updates. */
  private readonly fetchCooldowns = new Map<string, EndpointCooldown>()
  private readonly passiveProviders: ReadonlySet<ProviderId>
  private readonly store: UsageStore | undefined
  private readonly hasSession: ((provider: ProviderId, account: string) => Promise<boolean>) | undefined

  constructor(
    private readonly fetcherFor: (provider: ProviderId, account: string) => (() => Promise<ProviderUsage>) | undefined,
    private readonly ttlMs = USAGE_TTL_MS,
    options?: PoolUsageTrackerOptions,
  ) {
    this.passiveProviders = options?.passiveProviders ?? new Set<ProviderId>()
    this.store = options?.store
    this.hasSession = options?.hasSession
    if (this.store !== undefined) this.hydrateFromStore(this.store)
  }

  /**
   * Merge passive inference response-header quota telemetry into an account's
   * cached usage snapshot without hitting its active usage endpoint. Preserves
   * model-scoped windows (e.g. Claude `Fable`/`Sonnet`), `plan`, `credits`,
   * and `resetCredits` when omitted by the passive reading, while refreshing
   * account-wide `session`/`weekly` windows. Any live usage-endpoint 429
   * cooldown stays tracked in `fetchCooldowns` so a subsequent manual click
   * still respects it.
   * @param provider - provider route that answered the inference request.
   * @param account - canonical account key.
   * @param incoming - passive snapshot parsed from inference response headers.
   * @param observedAt - observation epoch milliseconds.
   * @returns the merged snapshot when usable telemetry was observed, else `undefined`.
   */
  observePassiveSnapshot(
    provider: ProviderId,
    account: string,
    incoming: ProviderUsage,
    observedAt: number = Date.now(),
  ): ProviderUsage | undefined {
    const incomingWindows = incoming.windows ?? []
    if (!incoming.supported || (incomingWindows.length === 0 && incoming.credits === undefined)) {
      return undefined
    }
    const at = Number.isFinite(observedAt) ? observedAt : Date.now()
    const key = `${provider}/${account}`
    const prior = this.entries.get(key)
    const priorObservedAt = prior?.snapshot !== undefined
      ? (prior.fetchedAt ?? prior.at)
      : prior?.lastSnapshotAt
    if (prior?.snapshot !== undefined && priorObservedAt !== undefined && Number.isFinite(priorObservedAt) && priorObservedAt > at) {
      return undefined
    }
    const base = prior?.snapshot ?? prior?.lastSnapshot
    const mergedWindows = incomingWindows.length > 0
      ? mergePassiveWindows(base?.windows ?? [], incomingWindows)
      : (base?.windows ?? [])
    const merged: ProviderUsage = {
      ...(base ?? { supported: true }),
      supported: true,
      windows: mergedWindows,
      ...(incoming.plan === undefined ? {} : { plan: incoming.plan }),
      ...(incoming.credits === undefined ? {} : { credits: incoming.credits }),
    }
    this.entries.set(key, { snapshot: merged, at, fetchedAt: at })
    this.persistSnapshot(provider, account, merged, at)
    return merged
  }

  /**
   * Merge passive Claude `anthropic-ratelimit-unified-*` inference response
   * headers into the account's cached usage snapshot without hitting
   * `/api/oauth/usage`.
   * @param account - canonical Claude account key.
   * @param state - parsed `anthropic-ratelimit-unified-*` response headers.
   * @returns the merged snapshot when at least one `5h`/`7d` utilization was observed, else `undefined`.
   */
  observeClaudeRateLimit(account: string, state: UnifiedRateLimitState): ProviderUsage | undefined {
    const incoming = claudePassiveWindows(state)
    if (incoming.length === 0) return undefined
    return this.observePassiveSnapshot(
      'claude',
      account,
      { supported: true, windows: incoming },
      Number.isFinite(state.observedAt) ? state.observedAt : Date.now(),
    )
  }

  /**
   * The quota view of one member. A cold cache awaits the first fetch; a
   * stale non-exhausted snapshot answers immediately while refreshing in the
   * background. Exhausted snapshots, and Codex accounts already known to be
   * spending credits, await their expired-cache refresh so a reset or a
   * depleted balance can change routing on this call. A live failure cooldown
   * never triggers another fetch.
   *
   * Failures discard stale urgency but preserve known exhaustion and a known
   * credit-funded fallback. An outage must not turn a blocked subscription
   * into permission to spend credits, and must not hide a balance that was
   * already confirmed. Only a successful usage lookup (or explicit
   * invalidation) clears either state.
   * @param member - the pool member to score (account resolved).
   * @returns availability plus the urgency score.
   */
  async quotaFor(member: ConcretePoolMember, normalized = false, options?: QuotaLookupOptions): Promise<MemberQuota> {
    const key = `${member.provider}/${member.account}`
    const fetcher = this.fetcherFor(member.provider, member.account)
    if (fetcher === undefined) return { available: true, urgency: 0, fetchedAt: 0 }
    const entry = this.entries.get(key)
    const minFetchedAt = options?.minFetchedAt ?? Number.NEGATIVE_INFINITY
    if (this.passiveProviders.has(member.provider)) {
      if (entry === undefined) return { available: true, urgency: 0, fetchedAt: 0 }
      if (entry.snapshot !== undefined) {
        const fresh = Date.now() - entry.at < this.ttlMs && entry.at >= minFetchedAt
        return this.score(member, entry, normalized, fresh)
      }
      return this.failedQuota(member, entry.error, entry.lastSnapshot)
    }
    if (entry !== undefined) {
      const withinWindow = Date.now() - entry.at < (entry.cooldownMs ?? this.ttlMs)
      if (entry.snapshot !== undefined) {
        const fresh = withinWindow && entry.at >= minFetchedAt
        const quota = this.score(member, entry, normalized, fresh)
        if (fresh) return quota
        if (options?.fresh !== true && !quota.exhausted && !quota.creditFunded && entry.at !== Number.NEGATIVE_INFINITY) {
          void this.refresh(key, fetcher).catch(() => undefined)
          return quota
        }
        // A reset may have restored the subscription since the last lookup.
      } else if (withinWindow) {
        return this.failedQuota(member, entry.error, entry.lastSnapshot)
      }
      // The cooldown expired: fall through to a fresh, blocking attempt.
    }
    try {
      const snapshot = await this.refresh(key, fetcher)
      const stored = this.entries.get(key)
      const current = stored?.snapshot === snapshot ? stored : undefined
      const fresh = current !== undefined && Number.isFinite(current.at) && current.at >= minFetchedAt
      return this.score(member, { snapshot, at: current?.fetchedAt ?? Date.now() }, normalized, fresh)
    } catch (error: unknown) {
      return this.failedQuota(member, error, entry?.snapshot ?? entry?.lastSnapshot)
    }
  }

  /** Keep a known blocked or credit-funded state through usage-endpoint failures. */
  private failedQuota(member: ConcretePoolMember, error: unknown, snapshot?: ProviderUsage): MemberQuota {
    const degraded = degradedQuota(error)
    const previous = snapshot === undefined ? undefined : this.score(member, { snapshot, at: 0 })
    if (previous?.exhausted) return { ...degraded, available: false, exhausted: true }
    if (previous?.creditFunded) return { ...degraded, available: false, urgency: 0, creditFunded: true }
    return degraded
  }

  /**
   * Same cache as {@link quotaFor}, for direct display (the Settings page):
   * the raw snapshot, or the original fetch error, instead of a routing
   * score.
   * @param provider - the account's provider.
   * @param account - the account key.
   * @param force - bypass a fresh cached SNAPSHOT for an honest re-check (the
   *   manual Refresh button). A live failure cooldown is never bypassed —
   *   retrying through it is exactly what turns a 429 into a permanent
   *   lockout, so even a forced call still answers from the negative cache.
   * @param options - optionally limit repeated cache bypasses for a badge.
   * @returns `{ supported: false }` when the provider has no usage fetcher.
   */
  async snapshotFor(
    provider: ProviderId,
    account: string,
    force = false,
    options?: UsageSnapshotOptions,
  ): Promise<ProviderUsage> {
    const fetcher = this.fetcherFor(provider, account)
    if (fetcher === undefined) return { supported: false }
    const key = `${provider}/${account}`
    const now = Date.now()
    const entry = this.entries.get(key)
    const passive = this.passiveProviders.has(provider)
    const interval = force ? options?.minForceIntervalMs : undefined
    const last = this.lastLimitedForceAt.get(key)
    const limited = interval !== undefined && last !== undefined && now - last < interval
    if (passive && !force) {
      if (entry === undefined) {
        if (this.hasSession !== undefined && !(await this.hasSession(provider, account))) {
          throw new LlmError(`${provider} is not logged in`, 'MISSING_CREDENTIAL')
        }
        return { supported: true, windows: [] }
      }
      if (entry.snapshot !== undefined) return entry.snapshot
      if (entry.lastSnapshot !== undefined) return entry.lastSnapshot
      throw entry.error
    }
    const activeCooldown = this.fetchCooldowns.get(key)
    if (activeCooldown !== undefined && now - activeCooldown.at < activeCooldown.cooldownMs) {
      if (entry?.snapshot !== undefined) return entry.snapshot
      if (entry?.lastSnapshot !== undefined) return entry.lastSnapshot
      throw activeCooldown.error
    }
    if (entry !== undefined && now - entry.at < (entry.cooldownMs ?? this.ttlMs)) {
      if (entry.snapshot !== undefined) {
        // A second tab joins the first tab's pending refresh, even when it
        // cannot initiate a new one. Expired snapshots always fall through.
        if (!force || (limited && !this.inflight.has(key))) return entry.snapshot
      } else if (entry.lastSnapshot !== undefined) {
        // A stale-but-real snapshot beats surfacing the cooldown error to
        // every display surface — this is what was previously showing, so
        // keep showing it (even through a forced refresh: retrying past the
        // cooldown is exactly the retry storm `cooldownMs` exists to avoid).
        return entry.lastSnapshot
      } else {
        throw entry.error
      }
    }
    if (passive && force && limited && !this.inflight.has(key) && entry?.snapshot !== undefined) {
      return entry.snapshot
    }
    if (interval !== undefined && !limited) this.lastLimitedForceAt.set(key, now)
    try {
      return await this.refresh(key, fetcher, provider, account)
    } catch (error: unknown) {
      // Same fallback as the already-cooling-down branch above, for the
      // fetch that just failed on THIS call: `refresh` recorded whatever
      // snapshot was on record before it ran onto the new failure entry.
      const failed = this.entries.get(key)
      if (failed?.snapshot === undefined && failed?.lastSnapshot !== undefined) return failed.lastSnapshot
      throw error
    }
  }

  /** Decorate a copy for UI consumers; raw snapshots and routing stay unchanged. */
  async displaySnapshotFor(
    provider: ProviderId,
    account: string,
    force = false,
    options?: UsageSnapshotOptions,
  ): Promise<ProviderUsage> {
    const snapshot = await this.snapshotFor(provider, account, force, options)
    const entry = this.entries.get(`${provider}/${account}`)
    if (!entry) return snapshot
    const fetchedAt = entry.snapshot !== undefined ? (entry.fetchedAt ?? entry.at) : entry.lastSnapshotAt
    return {
      ...snapshot,
      ...(fetchedAt === undefined || !Number.isFinite(fetchedAt) ? {} : { fetchedAt, staleAt: fetchedAt + this.ttlMs }),
      stale: entry.snapshot === undefined || Date.now() - entry.at >= this.ttlMs,
      refreshFailed: entry.snapshot === undefined,
      ...(entry.snapshot === undefined ? { retryAt: entry.at + entry.cooldownMs } : {}),
    }
  }

  /** Recheck after an inference quota failure without erasing another model lane's exhaustion. */
  expire(provider: ProviderId, account: string): void {
    const key = `${provider}/${account}`
    const entry = this.entries.get(key)
    // A background lookup started before this failure can finish after it.
    // Preserve its result for display, but never use it to lift the new cooldown.
    const pending = this.inflight.get(key)
    if (pending) this.expiredFetches.add(pending)
    // Respect a usage-endpoint cooldown; inference errors do not lift it.
    if (entry?.snapshot !== undefined) this.entries.set(key, { ...entry, at: Number.NEGATIVE_INFINITY })
  }

  /** Drop cached snapshots: one account, or a whole provider when `account` is omitted. */
  invalidate(provider: ProviderId, account?: string): void {
    if (account !== undefined) {
      const key = `${provider}/${account}`
      this.entries.delete(key)
      this.lastLimitedForceAt.delete(key)
      this.fetchCooldowns.delete(key)
      this.store?.remove(provider, account)
      return
    }
    const prefix = `${provider}/`
    const removedAccounts = new Set<string>()
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
        removedAccounts.add(key.slice(prefix.length))
      }
    }
    for (const key of [...this.lastLimitedForceAt.keys()]) {
      if (key.startsWith(prefix)) this.lastLimitedForceAt.delete(key)
    }
    for (const key of [...this.fetchCooldowns.keys()]) {
      if (key.startsWith(prefix)) {
        this.fetchCooldowns.delete(key)
        removedAccounts.add(key.slice(prefix.length))
      }
    }
    for (const removed of removedAccounts) this.store?.remove(provider, removed)
  }

  /**
   * Run (or join) the single in-flight fetch for one account key, caching
   * either outcome. A missing/invalid credential is deliberately NOT
   * negative-cached: it costs no network round trip (the session lookup
   * fails before the request goes out) and re-checking live means the
   * member rejoins routing the instant its login is fixed, rather than
   * waiting out a stale cooldown.
   */
  private refresh(
    key: string,
    fetcher: () => Promise<ProviderUsage>,
    provider?: ProviderId,
    account?: string,
  ): Promise<ProviderUsage> {
    let pending = this.inflight.get(key)
    if (pending === undefined) {
      const resolved = provider !== undefined && account !== undefined
        ? { provider, account }
        : splitEntryKey(key)
      // Captured before the fetch starts: whichever real snapshot is on
      // record right now is what a failure below should fall back to. A
      // failure entry's own `lastSnapshot` counts too — otherwise the stale
      // snapshot would survive exactly one cooldown and vanish on the next
      // consecutive failure, even though nothing newer ever replaced it.
      const prior = this.entries.get(key)
      const lastSnapshot = prior?.snapshot ?? prior?.lastSnapshot
      const lastSnapshotAt = prior?.snapshot !== undefined ? (prior.fetchedAt ?? prior.at) : prior?.lastSnapshotAt
      pending = fetcher().then(
        (snapshot) => {
          const fetchedAt = Date.now()
          const at = pending && this.expiredFetches.has(pending) ? Number.NEGATIVE_INFINITY : fetchedAt
          this.entries.set(key, { snapshot, at, fetchedAt })
          this.fetchCooldowns.delete(key)
          if (resolved !== undefined) this.persistSnapshot(resolved.provider, resolved.account, snapshot, fetchedAt)
          return snapshot
        },
        (error: unknown) => {
          if (isMissingOrInvalidCredential(error)) {
            // A missing login never reaches the provider and must not consume
            // the next badge refresh after the credentials become available.
            this.lastLimitedForceAt.delete(key)
            this.fetchCooldowns.delete(key)
          } else {
            const at = Date.now()
            const cooldownMs = cooldownFor(error, this.ttlMs)
            this.fetchCooldowns.set(key, { at, cooldownMs, error })
            this.entries.set(key, {
              error,
              at,
              cooldownMs,
              ...lastSnapshot === undefined ? {} : { lastSnapshot },
              ...lastSnapshotAt === undefined ? {} : { lastSnapshotAt },
            })
            if (resolved !== undefined) {
              this.persistFailure(resolved.provider, resolved.account, error, at, cooldownMs, lastSnapshot, lastSnapshotAt)
            }
          }
          throw error
        },
      ).finally(() => {
        this.inflight.delete(key)
      })
      this.inflight.set(key, pending)
    }
    return pending
  }

  /** Seed cached snapshots and still-live failure cooldowns from disk at startup. */
  private hydrateFromStore(store: UsageStore): void {
    const now = Date.now()
    for (const record of store.records()) {
      const key = `${record.provider}/${record.account}`
      const windows: UsageWindow[] = record.windows.map(window => ({
        kind: window.kind,
        ...window.scope === undefined ? {} : { scope: window.scope },
        usedPercent: window.usedPercent,
        ...window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt },
        ...defaultWindowDurationMs(record.provider, window.kind),
      }))
      const snapshot: ProviderUsage | undefined = windows.length > 0 || record.checkedAt !== undefined
        ? {
          supported: true,
          windows,
          ...record.plan === undefined ? {} : { plan: record.plan },
        }
        : undefined
      const fetchedAt = record.observedAt ?? record.checkedAt
      if (record.failure !== undefined && record.failure.retryAt > now) {
        const cooldownMs = Math.max(0, record.failure.retryAt - record.failure.at)
        const error = new OAuthEndpointError(
          `${record.provider} usage endpoint cooling down`,
          record.failure.status ?? 429,
          record.failure.code,
          cooldownMs,
        )
        this.fetchCooldowns.set(key, { at: record.failure.at, cooldownMs, error })
        this.entries.set(key, {
          error,
          at: record.failure.at,
          cooldownMs,
          ...snapshot === undefined ? {} : { lastSnapshot: snapshot },
          ...fetchedAt === undefined ? {} : { lastSnapshotAt: fetchedAt },
        })
      } else if (snapshot !== undefined) {
        this.entries.set(key, {
          snapshot,
          at: fetchedAt ?? 0,
          ...fetchedAt === undefined ? {} : { fetchedAt },
        })
      }
    }
  }

  /** Persist a successful or passively-observed snapshot to the durable cache store. */
  private persistSnapshot(provider: ProviderId, account: string, snapshot: ProviderUsage, observedAt: number): void {
    if (this.store === undefined || !snapshot.supported) return
    const windows = toPersistedWindows(snapshot.windows ?? [], observedAt)
    const cooldown = this.fetchCooldowns.get(`${provider}/${account}`)
    const now = Date.now()
    const failure = cooldown !== undefined && cooldown.at + cooldown.cooldownMs > now
      ? toPersistedFailure(cooldown.error, cooldown.at, cooldown.cooldownMs)
      : undefined
    const record: PersistedUsageAccount = {
      provider,
      account,
      ...windows.length > 0 ? { observedAt } : {},
      checkedAt: observedAt,
      ...snapshot.plan === undefined ? {} : { plan: snapshot.plan },
      windows,
      ...failure === undefined ? {} : { failure },
    }
    this.store.save(record)
  }

  /** Persist a failed usage read and its cooldown alongside the last known windows. */
  private persistFailure(
    provider: ProviderId,
    account: string,
    error: unknown,
    at: number,
    cooldownMs: number,
    lastSnapshot?: ProviderUsage,
    lastSnapshotAt?: number,
  ): void {
    if (this.store === undefined) return
    const windowTime = lastSnapshotAt ?? at
    const windows = lastSnapshot?.supported ? toPersistedWindows(lastSnapshot.windows ?? [], windowTime) : []
    const record: PersistedUsageAccount = {
      provider,
      account,
      ...lastSnapshotAt !== undefined && windows.length > 0 ? { observedAt: lastSnapshotAt } : {},
      ...lastSnapshotAt !== undefined ? { checkedAt: lastSnapshotAt } : {},
      ...lastSnapshot?.plan === undefined ? {} : { plan: lastSnapshot.plan },
      windows,
      failure: toPersistedFailure(error, at, cooldownMs),
    }
    this.store.save(record)
  }

  /** Score one member against a snapshot's windows. */
  private score(member: ConcretePoolMember, entry: SnapshotEntry, normalized = false, fresh = false): MemberQuota {
    const windows = entry.snapshot.supported
      ? (entry.snapshot.windows ?? []).filter(window =>
        Number.isFinite(window.usedPercent) && windowApplies(window, member.model, member.provider))
      : []
    let available = true
    let urgency = 0
    for (const window of windows) {
      if (window.usedPercent >= QUOTA_FULL_PERCENT) available = false
      urgency = Math.max(urgency, normalized ? normalizedWindowUrgency(window, Date.now()) : windowUrgency(window))
    }
    const windowExhausted = windows.some(window => window.usedPercent >= QUOTA_EXHAUSTED_PERCENT)
    const creditFunded = windowExhausted && codexCreditsFunded(entry.snapshot, member.provider)
    const exhausted = windowExhausted && !creditFunded
    return {
      available: available && !creditFunded,
      urgency: creditFunded ? 0 : urgency,
      fetchedAt: entry.at,
      ...fresh && windows.length > 0 ? { freshEvidence: true as const } : {},
      ...exhausted ? { exhausted: true as const } : {},
      ...creditFunded ? { creditFunded: true as const } : {},
    }
  }
}

/**
 * Whether a Codex account may keep serving after its included windows are
 * exhausted. Only an unlimited flag or a positive reported balance counts;
 * a missing snapshot, a zero balance, or an overage block does not.
 */
export function codexCreditsFunded(snapshot: ProviderUsage, provider: ProviderId): boolean {
  if (provider !== 'codex') return false
  const credits = snapshot.credits
  if (credits === undefined || credits.overageLimitReached === true) return false
  if (credits.unlimited) return true
  if (credits.balance !== undefined) {
    const balance = Number(credits.balance)
    return Number.isFinite(balance) && balance > 0
  }
  return credits.hasCredits
}

/**
 * The routing view of a fetch failure. Logged out: the member cannot serve
 * at all. Any other failure (network, endpoint rate limit) must not block
 * routing — the member stays available with a zero score, degrading the
 * strategy to plain priority order for it.
 */
function degradedQuota(error: unknown): MemberQuota {
  return isMissingOrInvalidCredential(error)
    ? { available: false, urgency: 0, fetchedAt: 0 }
    : { available: true, urgency: 0, fetchedAt: 0 }
}

/** How long to hold a failure in the negative cache: the endpoint's own `retry-after`, or the default TTL. */
function cooldownFor(error: unknown, defaultTtlMs: number): number {
  return error instanceof OAuthEndpointError && error.retryAfterMs !== undefined ? error.retryAfterMs : defaultTtlMs
}

/**
 * Whether a window constrains this model: unscoped windows always do; a
 * model-scoped window (Claude's Opus/Sonnet lanes) applies when its scope
 * names the model family. Exported for the usage window tracker, which
 * places request counts by the same rule routing scores quota by.
 */
export function windowApplies(window: Pick<UsageWindow, 'scope'>, model: string, provider: ProviderId): boolean {
  if (window.scope === undefined) return true
  return model.toLowerCase().includes(window.scope.toLowerCase())
}

/** Dimensionless urgency for the opt-in strategy. Missing timing adds no reset bonus. */
export function normalizedWindowUrgency(window: UsageWindow, now: number): number {
  const remaining = Math.max(0, Math.min(1, 1 - window.usedPercent / 100))
  const { durationMs, resetsAt } = window
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0
    || resetsAt === undefined || !Number.isFinite(resetsAt)) return remaining
  const timeFraction = Math.min(1, Math.max(0.001, (resetsAt - now) / durationMs))
  return remaining / timeFraction
}

/** The required burn rate of one window (fraction per ms). */
function windowUrgency(window: UsageWindow, now = Date.now()): number {
  const remaining = Math.max(0, 1 - window.usedPercent / 100)
  const horizon = window.resetsAt !== undefined
    ? Math.max(window.resetsAt - now, 1)
    : FALLBACK_HORIZON_MS[window.kind]
  return remaining / horizon
}

/** Extract account-wide `5h`/`7d` windows from Claude's `anthropic-ratelimit-unified-*` headers. */
function claudePassiveWindows(state: UnifiedRateLimitState): UsageWindow[] {
  const windows: UsageWindow[] = []
  for (const reading of state.windows) {
    if (reading.window !== '5h' && reading.window !== '7d') continue
    if (reading.utilization === undefined || !Number.isFinite(reading.utilization)) continue
    const usedPercent = Math.max(0, Math.min(100, Math.round(reading.utilization * 100)))
    const kind = reading.window === '5h' ? 'session' : 'weekly'
    const durationMs = reading.window === '5h' ? 5 * 60 * 60_000 : 7 * 24 * 60 * 60_000
    windows.push({
      kind,
      usedPercent,
      durationMs,
      ...reading.resetsAt === undefined ? {} : { resetsAt: reading.resetsAt },
    })
  }
  return windows
}

/** Merge incoming account-wide passive windows with existing windows, preserving model-scoped buckets. */
function mergePassiveWindows(
  existing: readonly UsageWindow[],
  incoming: readonly UsageWindow[],
): UsageWindow[] {
  const incomingByKind = new Map<UsageWindow['kind'], UsageWindow>()
  for (const window of incoming) incomingByKind.set(window.kind, window)
  const result: UsageWindow[] = []
  const placed = new Set<UsageWindow['kind']>()
  for (const window of existing) {
    if (window.scope === undefined && incomingByKind.has(window.kind)) {
      if (!placed.has(window.kind)) {
        result.push(incomingByKind.get(window.kind)!)
        placed.add(window.kind)
      }
      continue
    }
    result.push(window)
  }
  const missing: UsageWindow[] = []
  for (const kind of ['session', 'weekly'] as const) {
    const window = incomingByKind.get(kind)
    if (window !== undefined && !placed.has(kind)) missing.push(window)
  }
  return missing.length > 0 ? [...missing, ...result] : result
}

function splitEntryKey(key: string): { provider: ProviderId; account: string } | undefined {
  const slash = key.indexOf('/')
  if (slash <= 0 || slash >= key.length - 1) return undefined
  return { provider: key.slice(0, slash) as ProviderId, account: key.slice(slash + 1) }
}

function defaultWindowDurationMs(provider: ProviderId, kind: PersistedUsageWindow['kind']): { durationMs?: number } {
  if (provider !== 'claude') return {}
  if (kind === 'session') return { durationMs: 5 * 60 * 60_000 }
  if (kind === 'weekly') return { durationMs: 7 * 24 * 60 * 60_000 }
  return {}
}

function toPersistedWindows(windows: readonly UsageWindow[], observedAt: number): PersistedUsageWindow[] {
  const out: PersistedUsageWindow[] = []
  for (const window of windows) {
    if (!Number.isFinite(window.usedPercent)) continue
    const kind: PersistedUsageWindow['kind'] = window.kind === 'session' || window.kind === 'weekly' ? window.kind : 'other'
    out.push({
      kind,
      ...window.scope === undefined ? {} : { scope: window.scope },
      usedPercent: window.usedPercent,
      ...window.resetsAt === undefined || !Number.isFinite(window.resetsAt) ? {} : { resetsAt: window.resetsAt },
      observedAt,
    })
  }
  return out
}

function toPersistedFailure(error: unknown, at: number, cooldownMs: number): NonNullable<PersistedUsageAccount['failure']> {
  let reason: UsageFailureReason = 'unknown'
  let status: number | undefined
  let code: string | undefined
  if (error instanceof OAuthEndpointError) {
    status = error.status
    code = error.oauthCode
    if (error.status === 429) reason = 'rate_limited'
    else if (error.status === 401 || error.status === 403) reason = 'unauthorized'
    else if (error.status >= 500) reason = 'unreachable'
  }
  return {
    at,
    retryAt: at + cooldownMs,
    reason,
    ...status === undefined ? {} : { status },
    ...code === undefined ? {} : { code },
  }
}
