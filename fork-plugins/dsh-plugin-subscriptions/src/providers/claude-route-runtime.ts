/**
 * Fork Claude route runtime helpers: policy limits, managed settings, org pin,
 * continuation identity state, credential ownership refresh, session attribution,
 * and tool execution guard.
 *
 * Extracted verbatim from the fork's `src/index.ts` so upstream `src/index.ts`
 * stays clean while preserving 100% of the fork's Claude anti-detection,
 * recording, continuation, and policy-enforcement stack.
 */

import { errorChain, type LlmError } from '@deepseek-ai/dsh-llm'
import type { FetchFn } from './common.js'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { pluginLlmError } from '../llm-error.js'
import type { ClaudeSession } from '../auth/store.js'
import {
  refreshClaudeSynced,
  resolveClaudeReadOnlyRefresh,
  type ClaudeSourceCredential,
} from '../auth/claude-code-creds.js'
import { resolveClaudeCredentialMode } from '../auth/claude-credential-ownership.js'
import { refreshClaude } from './claude.js'
import { claudeHttpLlmError, CLIENT_VERSION_UNSUPPORTED_CODE, type ClaudeFailureDecision } from './claude-failure.js'
import { claudeProtocolFingerprint, claudeRoleHeaders, CLAUDE_PROTOCOL_PROFILE } from './claude-protocol.js'
import {
  CLAUDE_DEFAULT_POLICY_ORIGIN,
  type ClaudePolicyLimitsOptions,
  type DshPolicyOperation,
  type PolicyKeyMapping,
  type PolicyLimitsReadFailure,
} from './claude-policy-limits.js'
import type { ClaudePolicyConsumer, ClaudePolicyHttpClassifier } from './claude-managed-settings.js'
import { parseOrgPin } from '../claude-core/org-pin.js'
import { HIPAA_TAINT, POLICY_KEYS } from '../claude-core/policy-registry.js'
import { coreFailure, type CoreFailure, type CoreTransport, type PolicyAnswer } from '../claude-core/index.js'
import type { ClaudeEnginePolicy } from '../claude-engine/index.js'
/**
 * The failure-recovery contract version the Claude route requires of its Host:
 * a hard non-retry disposition must survive failure normalization, the Session
 * log, and every automatic resend path before an adapter may rely on it.
 */
export const REQUIRED_FAILURE_RECOVERY_VERSION = 1

/**
 * The user agent the independent policy reads carry.
 *
 * It is the pinned protocol's own settings role, so these requests present the same
 * first-party client identity the other account endpoints do; no separate agent is invented.
 */
export const CLAUDE_POLICY_USER_AGENT = claudeRoleHeaders('settings')['user-agent'] ?? 'claude-code'

/** Fixed log code for a Host that does not declare the required contract. */
export const CLAUDE_HOST_INCOMPATIBLE = 'CLAUDE_HOST_INCOMPATIBLE'

/**
 * Host-registered consumers for the remote managed-settings keys this build can enforce.
 *
 * The one entry is the organization pin: `forceLoginOrgUUID` restricts which account may serve,
 * and this build enforces it exactly — every request passes the organization validation before
 * the wire — so the key is consumed here instead of being reported as an unhandled remote
 * setting, which would block every operation. This build maps no wire tool name onto a DSH
 * tool, so `permissions` keeps its fail-closed treatment: an adopted `permissions` value blocks
 * the tool scope, the status card reports `POLICY_UNSUPPORTED`, and the affected operations are
 * refused rather than run.
 * @returns the consumer for the pinned organization key.
 */
function claudeOrganizationPinConsumer(): ClaudePolicyConsumer {
  return {
    key: 'forceLoginOrgUUID',
    scope: 'unknown',
    parse(value: unknown) {
      const pin = parseOrgPin(value)
      if (pin.kind === 'invalid') {
        // A present-but-unusable pin is a refusal, never an absence: nothing is served for an
        // account whose organization this build cannot even read.
        return {
          restrictions: [],
          unsupported: [{
            key: 'forceLoginOrgUUID',
            scope: 'unknown',
            code: 'POLICY_INVALID_VALUE',
            detail: 'the pinned organization value is not usable',
          }],
        }
      }
      // A stated pin, or the absence of one, carries no per-operation restriction of its own:
      // the organization validation every request passes before the wire is what enforces it.
      return { restrictions: [], unsupported: [] }
    },
    decide: () => ({ decision: 'allow', reason: 'the organization validation enforces this pin before the wire' }),
  }
}

export const CLAUDE_POLICY_CONSUMERS: readonly ClaudePolicyConsumer[] = [claudeOrganizationPinConsumer()]

/**
 * The trusted engine policy one request states, from the account's own accepted policy.
 *
 * One confirmed HIPAA taint withholds the mid-conversation betas for that account's builds; the
 * top-level system prompt the ordinary client sends is untouched, and nothing else changes. The
 * state this reads is the owner's own normalized projection: no raw document, no remote value
 * and no unnormalized taint crosses this seam, and a state whose snapshot could not be trusted
 * carries blockers and is refused before any request is built, so it never reaches this
 * decision.
 * @param status - the account's `policy_limits` status, or undefined when it holds none.
 * @returns the policy the engine builds this request under.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function claudeRequestPolicyFor(
  status: { readonly taints?: readonly string[] } | undefined,
): ClaudeEnginePolicy {
  return { suppressMidConversationSystem: status?.taints?.includes(HIPAA_TAINT) === true }
}

/** The identity one tool execution carries, as the execution-stage guard receives it. */
interface ToolExecutionIdentity {
  readonly name: string
  readonly agent?: { readonly session: { readonly id: unknown } }
}

/** One account's decision about one tool operation. */
interface ToolPolicyDecision {
  readonly decision: 'allow' | 'deny'
  /** Stable code naming what refused the call, when it was refused. */
  readonly code?: string
  /** The registered policy key behind a `policy_limits` refusal, for the model-facing reason. */
  readonly key?: string
  /** The answer's own fixed reason code, for the model-facing reason. */
  readonly reason?: string
}

/** The provider route every Claude protocol refusal is filed under. */
const CLAUDE_PROVIDER = 'claude'

/** The fixed code a key the live document refuses reports when it stops an operation. */
export const POLICY_LIMITS_DENIED = 'POLICY_LIMITS_DENIED'

/** The fixed code a key this build cannot map exactly reports when it stops an operation. */
export const POLICY_LIMITS_UNSUPPORTED = 'POLICY_LIMITS_UNSUPPORTED'

/** The fixed code a request refused because its `policy_limits` read failed reports. */
export const POLICY_LIMITS_UNAVAILABLE = 'POLICY_LIMITS_UNAVAILABLE'

/**
 * The redacted key name for a refusal whose supplied mapping names an unregistered key.
 *
 * The default operation mapping ignores unregistered keys. Any enforcing mapping still must
 * not echo remote key text into a model-facing error or a Session log.
 */
export const UNSUPPORTED_POLICY_KEY = 'unsupported_policy_key'

/**
 * The fixed code a request refused by the organization pin its accepted policy stated reports.
 *
 * The owner's own finer code (`org_pin_mismatch`, `org_verify_failed`, `invalid_input`) stays
 * inside the message: the client and the pool route read this one, which is the same for every
 * way a pin refuses an account.
 */
export const POLICY_ORG_PIN_REFUSED = 'POLICY_ORG_PIN_REFUSED'

/**
 * The name the harness's own web-fetch capability is registered under.
 *
 * `@deepseek-ai/dsh-tool-web` registers exactly this name (`src/fetch.ts`), and the harness
 * publishes no constant for it, so the literal lives here with its evidence rather than being
 * inferred from a tool name that merely looks similar.
 */
const HOST_WEB_FETCH_TOOL = 'web_fetch'

/** The pinned registry's own key names, the only key text a refusal may carry. */
const REGISTERED_POLICY_KEYS: ReadonlySet<string> = new Set(POLICY_KEYS)

/**
 * The provider, origin and protocol fingerprint one refusal is filed and matched by.
 *
 * Both values are this build's own constants — the route serves exactly one origin under one
 * pinned protocol profile — so a refusal discovered by any account's read names the whole
 * configuration, not just the account that happened to observe it.
 */
export function claudeProtocolFence(): { provider: string; origin: string; fingerprint: string } {
  return {
    provider: CLAUDE_PROVIDER,
    origin: CLAUDE_DEFAULT_POLICY_ORIGIN,
    fingerprint: claudeProtocolFingerprint(CLAUDE_PROTOCOL_PROFILE),
  }
}

/**
 * The refusal a request observes once the protocol configuration it would use is blocked.
 *
 * It is the same typed refusal the maintenance preflight throws, so a configuration refused
 * through the `policy_limits` path stops the request exactly like one refused through the
 * settings path, and no caller can retry or route around it.
 * @returns the refusal.
 */
export function claudeProtocolBlockedError(): LlmError {
  return pluginLlmError(
    'claude protocol configuration is blocked for this origin; update the client before retrying',
    CLIENT_VERSION_UNSUPPORTED_CODE,
    { retryDisposition: 'forbid', status: 400 },
  )
}

/**
 * The refusal a `policy_limits` verdict produces for one of this plugin's own operations.
 *
 * Its code is the policy decision's own, so the status card and the caller read the same
 * vocabulary a managed-settings refusal uses, and the disposition forbids a resend: the
 * verdict belongs to the account this request was going to use.
 * @param decision - the denial, with the key and reason that produced it.
 * @returns the refusal.
 */
export function policyLimitsRefusalError(decision: { readonly code?: string; readonly key?: string }): LlmError {
  return pluginLlmError(
    'claude request refused by the accepted policy_limits document'
    + `${decision.key === undefined ? '' : `: "${decision.key}"`}`,
    decision.code ?? POLICY_LIMITS_DENIED,
    { retryDisposition: 'forbid' },
  )
}

/**
 * The refusal a failed `policy_limits` read produces for a request.
 *
 * The failure's own fixed code and sub-reason are named; no status text, header or body
 * crosses this seam. A read that settled before producing an outcome is a transient fact, so
 * it is retryable; one the pinned retry policy forbade keeps that prohibition, which is what
 * stops the Host and the pool route from spending another account on it.
 * @param failure - the core failure the read produced.
 * @returns the refusal.
 */
export function policyLimitsReadError(failure: CoreFailure): LlmError {
  return pluginLlmError(
    `claude policy_limits could not be read for this account (${failure.code}`
    + `${failure.reason === undefined ? '' : `: ${failure.reason}`}); `
    + 'the request is refused rather than sent under an unknown policy',
    POLICY_LIMITS_UNAVAILABLE,
    failure.skipRetry === true ? { retryDisposition: 'forbid' } : {},
  )
}

/**
 * The DSH operation one Host-registered tool exercises.
 *
 * The identity comes from the registry's own definition, never from a similar name: a tool
 * called `web-fetch` or `fetch_web` is a Host tool, not the harness web-fetch capability.
 * This build declares no other per-tool capability, and it publishes no file-transfer tool,
 * so every other definition reaches `host.tools` — the conservative answer that keeps a
 * capability this build cannot place inside the refusal rather than outside it.
 * @param definition - the Host's registered definition for the call, when it has one.
 * @returns the operation the call exercises.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function claudeToolOperation(definition: ToolDefinition | undefined): DshPolicyOperation {
  return definition?.name === HOST_WEB_FETCH_TOOL ? 'web_fetch' : 'host.tools'
}

/**
 * Decide one operation against the accepted `policy_limits` verdicts.
 *
 * An account this owner holds nothing for is never constrained by it. The owner's own
 * fail-closed state refuses the operation outright: an incomplete or untrusted snapshot could
 * have restricted anything, and a restriction that cannot be re-stated must not be read as
 * permission.
 *
 * With nothing adopted, the no-live-policy registry defaults are the provider's own capability
 * defaults, not a statement about this caller's operation — a registry key's `onCacheMiss`
 * deny is not evidence that the provider restricted anything — so they never refuse one here.
 * Only a document in force decides, and then a key is consulted only for the operations its
 * mapping declares: a refusal that reaches the web-fetch capability never stops the plugin's
 * own egress, and one that reaches the catalogue fetch never stops model inference. A key
 * whose mapping is `inapplicable` reaches nothing here. Unregistered keys are explicitly
 * `ignored` for forward compatibility; the owner reports their presence without their names.
 * A registered key this build cannot enforce exactly still refuses its mapped operations.
 * @param input - the owner's status, the keys in force, the operation and the answers.
 * @returns a denial, or an allow when nothing in force reaches the operation.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function policyLimitsOperationDenial(input: {
  readonly status: { readonly fallback: 'live' | 'stale' | 'none'; readonly blockers?: readonly string[] } | undefined
  readonly operation: DshPolicyOperation
  readonly keys: readonly string[]
  readonly verdict: (key: string) => PolicyAnswer
  readonly mapping: (key: string) => PolicyKeyMapping
}): ToolPolicyDecision {
  const status = input.status
  if (status === undefined) return { decision: 'allow' }
  const blocker = status.blockers?.[0]
  if (blocker !== undefined) {
    return { decision: 'deny', code: POLICY_LIMITS_UNSUPPORTED, reason: blocker }
  }
  if (status.fallback === 'none') return { decision: 'allow' }
  for (const key of input.keys) {
    const mapped = input.mapping(key)
    if (mapped.enforcement === 'inapplicable' || mapped.enforcement === 'ignored') continue
    const answer = input.verdict(key)
    // Ignoring an unregistered key does not turn an unsupported verdict for a mapped operation
    // into permission: known operation restrictions still require an explicit allow.
    if (answer.verdict === 'allow') continue
    if (!mapped.operations.includes(input.operation)) continue
    // Refusals may name only registered keys. A supplied enforcing mapping cannot expose
    // remote key text to the model, error projection or Session log.
    const registered = REGISTERED_POLICY_KEYS.has(key)
    return {
      decision: 'deny',
      code: mapped.enforcement === 'enforced' ? POLICY_LIMITS_DENIED : POLICY_LIMITS_UNSUPPORTED,
      key: registered ? key : UNSUPPORTED_POLICY_KEY,
      ...registered ? { reason: answer.reason } : {},
    }
  }
  return { decision: 'allow' }
}

/**
 * Non-serializable hooks that make an otherwise network-bound decision deterministic in
 * tests. The Loader never supplies them; every decision they replace is still enforced at
 * the same place.
 */
export interface SubscriptionInternals {
  /**
   * Replace the per-account tool-policy decision a guard asks for. Absent reads the live
   * accepted policy from the account-maintenance owner.
   */
  readonly toolPolicyDecision?: (account: string, tool: string) => ToolPolicyDecision
  /**
   * Replace the transport the independent `policy_limits` read uses. Absent performs the
   * request with this plugin's own fetch, exactly as a deployment does.
   */
  readonly policyLimitsTransport?: CoreTransport
  /**
   * Replace the transport the organization validation uses. Absent performs the request with
   * this plugin's own fetch, exactly as a deployment does.
   */
  readonly orgPinTransport?: CoreTransport
  /**
   * Replace the reader of Claude Code's own credential store. Absent reads the real store — the
   * credentials file, or the macOS Keychain on darwin. A test supplies a synthetic reader so no
   * case runs a real `security` command, reads the user's own credential file, or writes one.
   * The returned value keeps the scopes the source itself declared separate from the session
   * shape this plugin records.
   */
  readonly claudeCredentialSource?: () => ClaudeSourceCredential | undefined
  /**
   * Replace the transport one Claude Messages request is issued through. Absent uses this
   * plugin's own Bun transport, exactly as a deployment does. A test supplies a synthetic
   * transport so a successful request can be observed without a real runtime, the same way the
   * `policy_limits` and organization transports are injected.
   */
  readonly claudeMessagesFetch?: FetchFn
}

/**
 * Decide one tool call against the accepted policy of the accounts its session uses.
 *
 * Evaluated per execution rather than once when the agent is created, so a managed policy
 * adopted long afterwards still stops the call, and a restriction that is no longer present
 * stops denying.
 *
 * Every tool the calling session runs is decided — including tools another plugin
 * registered: this build has no verified per-tool capability mapping, so a restriction it
 * cannot prove inapplicable must stop the operation rather than be skipped because the
 * plugin classified the operation too narrowly. The decision reads only the accounts THIS
 * session actually routed to, so one session's restriction can never reach another, and a
 * session with no bound account is never affected.
 * @param input - the call, the session's accounts, and the policy owner.
 * @returns a denial reason, or undefined to leave the call allowed.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function claudeToolPolicyDenial(input: {
  readonly execution: ToolExecutionIdentity
  readonly accountsFor: (sessionId: string) => ReadonlySet<string> | undefined
  readonly decide: (account: string, tool: string) => ToolPolicyDecision
}): string | undefined {
  const { execution } = input
  const sessionId = execution.agent === undefined ? undefined : String(execution.agent.session.id)
  if (sessionId === undefined) return undefined
  const accounts = input.accountsFor(sessionId)
  if (accounts === undefined || accounts.size === 0) return undefined
  for (const account of accounts) {
    const decision = input.decide(account, execution.name)
    if (decision.decision !== 'deny') continue
    // Model-facing: names the refusal, its stable code and — for a `policy_limits` refusal —
    // the registered key and fixed reason, never the remote document or any of its values.
    const named = decision.key === undefined
      ? ''
      : `; the accepted policy_limits document refuses "${decision.key}" (${decision.reason ?? 'denied'})`
    return `Managed policy${decision.code === undefined ? '' : ` (${decision.code})`} refuses the `
      + `"${execution.name}" tool for this session's bound subscription account${named}`
  }
  return undefined
}

/**
 * Select the Claude refresh path by credential ownership mode.
 * read-only one never falls through to this plugin's own grant — it is served from its external
 * source, checked against the reference the manager already holds, or the refresh stops. The
 * plugin's store is deliberately not read again here: this runs while the manager holds its own
 * durable lock on that account, and a second read through the same lock would deadlock.
 * @param session - the credential the refresh cycle is about to spend.
 * @param deps - the sync opt-in, the one credential-source reader and a warning sink.
 * @returns the credential to store.
 */
export function refreshForClaudeOwnership(
  session: ClaudeSession,
  deps: {
    readonly syncClaudeCodeCredentials: boolean
    readonly readSource: () => ClaudeSourceCredential | undefined
    readonly onWarn?: (message: string) => void
  },
): Promise<ClaudeSession> {
  switch (resolveClaudeCredentialMode(session)) {
    case 'read-only-import':
      return Promise.resolve(resolveClaudeReadOnlyRefresh(session, deps.readSource))
    case 'legacy-writeback':
      return deps.syncClaudeCodeCredentials
        ? refreshClaudeSynced(session, refreshClaude, deps.onWarn)
        : refreshClaude(session)
    case 'independent-oauth':
      return refreshClaude(session)
  }
}

/**
 * Auth operations behind the `/subscriptions-auth` RPC channel: start/complete
 * OAuth attempts in the background, feed pasted codes, cancel, log out, and
 * answer usage lookups.
 *
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
/**
 * The identity gate the auth lifecycle runs a Claude credential mutation behind.
 *
 * The real composition supplies the durable continuation state; a composition that owns no such
 * state leaves the gate unset and keeps its previous behaviour. Nothing here mints an identity:
 * `establish` prepares the account's owner, and `changed` runs the caller's write inside that
 * owner's gate and reports whether the change really published.
 */
export interface ClaudeAuthIdentityPort {
  /**
   * Establish the account's identity owner, which every change needs first.
   * @param account - the canonical account key.
   * @throws Error when the account's generation could not be established.
   */
  establish(account: string): Promise<void>
  /**
   * Run one whole identity change, the caller's credential mutation included.
   *
   * A commit that throws keeps its own error: the change is reported fail-closed, and the caller
   * still sees the failure its own write produced.
   * @param account - the canonical account key.
   * @param change - which identity change this is.
   * @param commit - the credential mutation itself.
   * @throws Error when the change was refused or did not settle; the commit's own error otherwise.
   */
  changed(
    account: string,
    change: 'login' | 'logout' | 'removal' | 'ownership',
    commit: () => Promise<void>,
  ): Promise<void>
}


/**
 * The attribution one session's tool calls are judged by.
 *
 * A session is judged by the account its CURRENT request targets, never by every account it
 * has ever used: a session that moved from one Claude account to another, or from Claude to
 * another provider, must not keep answering to a retired account's restrictions. The
 * provider switch is observed on the committed request (`llm/stream`), not on a menu read,
 * and a request that names `claude` replaces the session's account set outright.
 *
 * A tool call dispatched for a session reads whatever is current at that instant; a call
 * already dispatched keeps the decision it was given, and a parallel child agent has its own
 * session, so no other session's policy can reach it.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function sessionAttribution(): {
  /** Record the provider of one committed model request for a session. */
  noteRequestOwner: (provider: string, sessionId: string | undefined) => void
  /** Record the account one committed Claude request targets, replacing any earlier one. */
  attributeAccount: (sessionId: string, account: string) => void
  /** The accounts the session's current request is judged by. */
  accountsFor: (sessionId: string) => ReadonlySet<string> | undefined
  /** Drop one session's attribution. */
  forgetSession: (sessionId: string) => void
  /** Drop every attribution of one account (logout, removal, rename). */
  forgetAccount: (account: string) => void
  /** Whether any session is still routing to this account. */
  hasAccount: (account: string) => boolean
} {
  const bySession = new Map<string, Set<string>>()
  return {
    noteRequestOwner: (provider, sessionId) => {
      if (sessionId === undefined) return
      // Another provider serves this session now, so no Claude account's policy may decide
      // its tool calls any more.
      if (provider !== 'claude') bySession.delete(sessionId)
    },
    attributeAccount: (sessionId, account) => { bySession.set(sessionId, new Set([account])) },
    accountsFor: sessionId => bySession.get(sessionId),
    forgetSession: (sessionId) => { bySession.delete(sessionId) },
    forgetAccount: (account) => {
      for (const [sessionId, accounts] of [...bySession]) {
        accounts.delete(account)
        if (accounts.size === 0) bySession.delete(sessionId)
      }
    },
    hasAccount: (account) => {
      for (const accounts of bySession.values()) {
        if (accounts.has(account)) return true
      }
      return false
    },
  }
}

/**
 * The maintenance cleanups this plugin has started and still owes.
 *
 * A release may be asynchronous, so it is tracked here the moment it starts: disposal waits
 * for every cleanup, and a rejection is reported through the warning sink instead of
 * surfacing as an unhandled rejection on a logout or a rename. The synchronous part of a
 * release — dropping the session's attribution — has already happened in the caller before
 * anything is tracked.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function ownedReleases(onWarn: (message: string) => void): {
  /** Track one started cleanup; the returned promise settles when it does. */
  track: (cleanup: Promise<void>, label: string) => Promise<void>
  /** Await every cleanup started so far. */
  drain: () => Promise<void>
} {
  const pending = new Set<Promise<void>>()
  return {
    track: (cleanup, label) => {
      const settling = cleanup.catch((error: unknown) => { onWarn(`${label}: ${errorChain(error)}`) })
      pending.add(settling)
      void settling.finally(() => { pending.delete(settling) })
      return settling
    },
    drain: async () => { await Promise.allSettled([...pending]) },
  }
}

/**
 * The classifier the managed-settings read reports a non-success response with.
 *
 * It is the reliability module's own classifier and bounded body reader, so a client-version
 * or permission refusal discovered on the settings endpoint carries exactly the decision —
 * including the hard-stop disposition — the Messages path produces. It classifies only: the
 * account-maintenance owner owns every side effect of a refusal it accepts, the shared
 * protocol-block record included, and awaits that before it refuses the request.
 * @returns the classifier the maintenance owner injects into its settings read.
 * @internal Exported for tests only; not part of the plugin's public surface.
 */
export function claudeSettingsFailureClassifier(): ClaudePolicyHttpClassifier {
  return async (response, context) => {
    let decided: ClaudeFailureDecision | undefined
    try {
      // The reliability helper reports its classified failure by throwing it; the ordered
      // decision it hands to `onDecision` is what this seam reports.
      await claudeHttpLlmError(response, {
        label: 'claude managed settings',
        profile: CLAUDE_PROTOCOL_PROFILE,
        onDecision: (decision) => { decided = decision },
      })
    } catch (error: unknown) {
      if (decided === undefined) throw error
    }
    if (decided === undefined) return undefined
    return {
      reason: decided.reason,
      ...decided.serverCode === undefined ? {} : { serverCode: decided.serverCode },
      ...decided.status === undefined ? {} : { status: decided.status },
      stage: decided.stage,
      scope: decided.scope,
      ...decided.retryDisposition === 'forbid' ? { retryDisposition: 'forbid' as const } : {},
      ...decided.retryAfterMs === undefined ? {} : { retryAfterMs: decided.retryAfterMs },
      outputDelivered: decided.outputDelivered,
      // The identity the caller was already reading under: never recomputed here.
      origin: context.origin,
      protocolFingerprint: context.protocolFingerprint,
    }
  }
}

  /**
   * The unified classifier for one failed `policy_limits` read.
   *
   * It reuses the same ordered reliability classifier the Messages and settings paths use —
   * no second regex lives here — and reports the reader's own vocabulary: a refusal the
   * classifier called final becomes `skipRetry`, so the reader stops rather than spending its
   * budget on it. It classifies only: it owns no side effect, and the shared protocol-block
   * record is written by the owner's failure handler, which is the plugin's single writer.
   * @returns the classifier the `policy_limits` owner injects into its read.
   * @internal Exported for tests only; not part of the plugin's public surface.
   */
export function claudePolicyLimitsFailureClassifier(): NonNullable<ClaudePolicyLimitsOptions['classifyFailure']> {
  return async (input) => {
    // The classifier reads `retry-after`; every other header it needs is not part of this
    // decision, so the synthetic response carries only what the shared rules read.
    const headers = new Headers()
    const retryAfter = input.headers.get('retry-after')
    if (retryAfter !== null) headers.set('retry-after', retryAfter)
    const response = new Response(input.body, { status: input.status, headers })
    let decided: ClaudeFailureDecision | undefined
    try {
      await claudeHttpLlmError(response, {
        label: 'claude policy limits',
        profile: CLAUDE_PROTOCOL_PROFILE,
        onDecision: (decision) => { decided = decision },
      })
    } catch (error: unknown) {
      if (decided === undefined) throw error
    }
    if (decided === undefined) return undefined
    // The reader's own failure vocabulary: a refusal the classifier called final is
    // terminal for both ends, and its fixed reason is carried without a response excerpt.
    return coreFailure(
      decided.retryDisposition === 'forbid' && decided.reason === CLIENT_VERSION_UNSUPPORTED_CODE
        ? 'unsupported'
        : 'request_failed',
      {
        status: input.status,
        reason: decided.reason,
        ...decided.retryDisposition === 'forbid' ? { skipRetry: true } : {},
      },
    )
  }
}

/** The per-operation accounting input in force when the configuration states none. */
export const DEFAULT_CONTINUATION_STATE_DEADLINE_MS = 5_000
/** The lock backoff and lease input in force when the configuration states none. */
export const DEFAULT_CONTINUATION_STATE_LOCK_TIMEOUT_MS = 2_000
const CONTINUATION_STATE_DEADLINE_MARGIN_MS = 2_000

/** Resolve continuation-state lock timeout from plugin config. */
export function resolveContinuationStateLockTimeoutMs(config: { continuationStateLockTimeoutMs?: number }): number {
  return config.continuationStateLockTimeoutMs ?? DEFAULT_CONTINUATION_STATE_LOCK_TIMEOUT_MS
}

/** Resolve continuation-state accounting deadline from plugin config. */
export function resolveContinuationStateDeadlineMs(config: { continuationStateDeadlineMs?: number; continuationStateLockTimeoutMs?: number }): number {
  const stated = config.continuationStateDeadlineMs ?? DEFAULT_CONTINUATION_STATE_DEADLINE_MS
  return Math.max(stated, resolveContinuationStateLockTimeoutMs(config) + CONTINUATION_STATE_DEADLINE_MARGIN_MS)
}
