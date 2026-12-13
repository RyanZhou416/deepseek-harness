/**
 * Generic pi-ai-backed implementation of the Harness LLM seam.
 *
 * Each resolution produces one **immutable** snapshot — the profiles plus a
 * `Models` collection holding the `Provider` each route built — and an
 * operation captures a whole snapshot before its first `await`. A
 * configuration change builds a *new* collection rather than mutating the one
 * in use, because `Models.streamSimple()` is lazy: it resolves the provider
 * when the stream is first consumed, which is after the credential await, so a
 * mutated collection would let a request that started under one configuration
 * finish under another — or fail with a provider that no longer exists. This is
 * what makes the seam's per-step call freeze (`llm.prepareCall()`) hold all the
 * way down: switching models mid-reply takes effect on the next step, never
 * inside the one in flight.
 *
 * A route naming a credential reference still resolves it through the harness
 * seam and passes it as the request's `apiKey` option, which pi-ai treats as
 * the highest-priority auth override — that is what keeps the fail-loud
 * reference semantics. Everything that override does not cover reaches pi-ai
 * through the collection's own auth: the credential store holds the records a
 * login wrote and a refresh rotates, and the auth context answers the ambient
 * questions a provider asks while resolving. Both are stable across snapshots,
 * so a configuration change rebuilds the collection without forgetting who is
 * signed in.
 *
 * @module dsh-llm-pi-ai/adapter
 */

import type {
  Api,
  AuthContext,
  CredentialStore,
  Model,
  Models,
  ModelThinkingLevel,
  MutableModels,
  ProviderResponse,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import { createHash } from 'node:crypto'
import { estimateTextAndImageContentTokens } from '@earendil-works/pi-ai/utils/estimate'
import {
  attributionHeaders,
  contentHasImage,
  errorChain,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  ImageAttachmentAccess,
  LlmFailure,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ReasoningEffortId as ReasoningEffortIdType,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { CC_WIRE_PARITY_MEMBER_HEADERS, CC_WIRE_PARITY_OWNED_HEADERS } from './config.ts'
import type { PiAiCcWireParityCache, ResolvedPiAiProviderProfile } from './config.ts'
import { leadingSystemText, requestImageTarget, toPiContext } from './context.ts'
import { resolveImageRequestBudget } from './image-policy.ts'
import { conversationUpdates, createModels, getSupportedThinkingLevels } from './models.ts'
import { ProviderErrorCapture } from './pool-error.ts'
import { encodeSessionNameHeader, sanitizeSessionName } from './session-name.ts'
import { toStreamChunks } from './stream.ts'
import { bindThinkingToPrefix } from './prefix-binding.ts'
import type { PrefixDigests } from './prefix-binding.ts'
import type { PiAiRequestHeaderContext } from './types.ts'

/**
 * Initially active declaration added to an Anthropic request whose projected
 * tools are all deferred, because Anthropic rejects a tool list without one.
 */
const ANTHROPIC_TOOL_UPDATE_PLACEHOLDER: ToolSchema = {
  name: 'DeferredToolPlaceholder',
  description: 'Reserved placeholder that keeps deferred tool loading active; never call this tool.',
  parameters: { type: 'object', properties: {} },
}

/** One resolution's frozen view: the profiles and the collection built from them. */
interface PiAiSnapshot {
  /** The resolved profiles this collection was built from, used as its identity. */
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /** Providers for exactly those profiles; never mutated once published. */
  models: Models
}

/** One attempt's derived ledger identity, computed only for a route that uses it. */
interface AttemptLedger {
  /** Wire identity this attempt sends; a deliberate retry adds its nonce. */
  readonly requestId: string
  /** 1-based attempt number within its logical request. */
  readonly attempt: number
}

/** The session identity header a conversation-aware Claude endpoint reads. */
const CLAUDE_SESSION_HEADER = 'X-Claude-Code-Session-Id'

/** The session display name header the pool decodes for display; never forwarded to a provider. */
const SESSION_NAME_HEADER = 'x-cc-session-name'

/** The request's ledger identity, derived once per logical request and repeated by its retries. */
const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

/** Longest session identity such an endpoint accepts. */
const MAX_SESSION_HEADER_LENGTH = 256

/**
 * Sessions whose attempt counters for diagnostics are retained. The bound caps
 * the adapter state a long-lived host accumulates; eviction only restarts
 * attempt numbering.
 */
const MAX_TRACKED_SESSIONS = 64

/**
 * One message's contribution to a logical request's identity.
 *
 * A durable message carries its own stable identity, so the request position
 * does not depend on content. A one-shot request input carries none, and
 * digesting its content is what keeps two different inputs from sharing a
 * position.
 * @param message - one message of the assembled request.
 * @returns the message's stable identity within the request.
 */
function messageIdentity(message: RequestMessage): string {
  const identity = message.id === undefined
    ? createHash('sha256').update(JSON.stringify(message.content)).digest('hex')
    : message.id
  return `${message.role}:${identity}`
}

/**
 * Derive the ledger identity of one logical request.
 *
 * The identity is the request's conversation position: its session, purpose,
 * route, model, and the messages it is about to send. Re-running the same step
 * reconstructs that position exactly, so a later attempt of it shares the base
 * identity. The value is UUID v4 shaped, the form a conversation-aware endpoint
 * accepts as a client request id.
 * @param provider - the route serving the request.
 * @param model - the resolved model on that route.
 * @param options - the assembled request.
 * @returns a stable UUID-shaped base identity for this logical request.
 */
function logicalRequestId(provider: string, model: string, options: GenerateOptions<string>): string {
  const digest = createHash('sha256').update(JSON.stringify([
    options.sessionId === undefined ? '' : String(options.sessionId),
    options.purpose ?? '',
    provider,
    model,
    options.messages.map(messageIdentity),
  ])).digest()
  return uuidV4(digest)
}

/**
 * Derive one attempt's wire ledger identity from its logical request.
 *
 * A deliberate retry opens a new attempt at the same conversation position, and
 * a shared-account pool records the attempt id it receives as a terminal ledger
 * entry. Resending the logical id would therefore be read as a replay and
 * refused once the first entry closed; the per-attempt nonce keeps each attempt
 * distinct while leaving repeated dispatches of one attempt stable.
 * @param logicalId - the logical request's base identity.
 * @param attemptNonce - the loop's nonce for this attempt, when it is a retry.
 * @returns the identity this attempt sends to the endpoint.
 */
function attemptRequestId(logicalId: string, attemptNonce: string | undefined): string {
  if (attemptNonce === undefined) return logicalId
  const digest = createHash('sha256').update(`${logicalId}\n${attemptNonce}`).digest()
  return uuidV4(digest)
}

/**
 * Render digest bytes as the RFC 9562 §5.4 UUID v4 shape a conversation-aware
 * endpoint parses.
 * @param digest - at least 16 digest bytes.
 * @returns the UUID-shaped identity.
 */
function uuidV4(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6)
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8)
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Whether a session id is printable ASCII 1..{@link MAX_SESSION_HEADER_LENGTH}
 * characters, the only form the member endpoint of a shared-account pool
 * accepts for the session header. It is a durable key and an echoed response
 * header there, so control characters and unbounded values are refused rather
 * than truncated.
 * @param value - the request's session id.
 * @returns true when the endpoint would accept the value.
 */
function isSessionHeaderValue(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SESSION_HEADER_LENGTH) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

/**
 * The Claude Code identity headers one opted-in route stamps on a request.
 *
 * The session header carries the request's own session id unchanged, so every
 * turn and tool continuation of one conversation presents the same identity and
 * the endpoint can keep one conversation key and prompt identity. The request id
 * is the attempt's ledger identity: each deliberate retry sends a new value, so
 * an endpoint that records the id as a terminal ledger entry does not read the
 * next attempt as a replay of the closed one; repeated dispatches of one attempt
 * keep the same value. The name header is the pool's display label: the name is
 * sanitized to the pool's accepted display set, encoded for the header field,
 * and omitted when no usable name remains.
 * @param provider - route the request targets, for diagnostics.
 * @param sessionId - the request's session id, when the caller supplied one.
 * @param clientRequestId - this attempt's ledger identity.
 * @param sessionName - the owning session's display name, when it has one.
 * @returns the headers to merge into the provider request.
 * @throws LlmError when the session id is not a value the endpoint accepts.
 */
function sessionIdentityHeaders(
  provider: string,
  sessionId: string | undefined,
  clientRequestId: string,
  sessionName: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { [CLIENT_REQUEST_ID_HEADER]: clientRequestId }
  const sanitized = sessionName === undefined ? undefined : sanitizeSessionName(sessionName)
  const name = sanitized === undefined ? undefined : encodeSessionNameHeader(sanitized)
  if (name !== undefined) headers[SESSION_NAME_HEADER] = name
  if (sessionId === undefined) return headers
  if (!isSessionHeaderValue(sessionId)) {
    throw new LlmError(
      `pi-ai provider "${provider}" cannot send its session id as ${CLAUDE_SESSION_HEADER}:`
      + ` expected printable ASCII, 1 to ${MAX_SESSION_HEADER_LENGTH} characters`,
      'INVALID_REQUEST',
    )
  }
  headers[CLAUDE_SESSION_HEADER] = sessionId
  return headers
}

/**
 * Identity every diagnostic record of one request attempt carries. None of it
 * is conversation content.
 */
export interface PiAiRequestIdentity {
  /** Route the request targets. */
  readonly provider: string
  /** Model id on that route. */
  readonly model: string
  /** Effective endpoint URL the route sends to. */
  readonly endpoint: string
  /** The request's session id, when the caller supplied one. */
  readonly sessionId?: string
  /**
   * This attempt's wire ledger identity; a deliberate retry of the same request
   * sends a new value. Absent on a route that derives no ledger identity.
   */
  readonly clientRequestId?: string
  /** Whether the response is streamed; this adapter only requests streams. */
  readonly stream: true
  /** 1-based attempt number within its logical request; present with {@link clientRequestId}. */
  readonly attempt?: number
}

/** One attempt's settled response, with non-content failure facts. */
export interface PiAiResponseDiagnostic extends PiAiRequestIdentity {
  /** HTTP status of the provider response, when one arrived. */
  readonly status?: number
  /** Pool-issued request id echoed by the response, when the pool issued one. */
  readonly poolRequestId?: string
  /**
   * Whether the pool answered with its `cc_wire_parity_unavailable` refusal, which
   * it marks on that response alone. Present only when the pool stated it, so a
   * reader never infers the refusal from the status.
   */
  readonly wireParityUnavailable?: boolean
  /** Stable harness failure code, when the attempt failed. */
  readonly code?: string
  /** Provider or transport failure message, when the attempt failed. */
  readonly message?: string
  /** Rendered cause chain of a thrown failure, when it carried one. */
  readonly cause?: string
}

/**
 * One diagnostic record of a provider request attempt: the request about to be
 * sent, or the response that settled it.
 */
export type PiAiRequestDiagnostic =
  | ({ readonly kind: 'request' } & PiAiRequestIdentity)
  | ({ readonly kind: 'response' } & PiAiResponseDiagnostic)

/** Constructor options for {@link PiAiAdapter}: the two resolution hooks the plugin owns. */
export interface PiAiAdapterOptions {
  /** Current validated profiles by provider route; called once per operation. */
  profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
  /**
   * Resolve the credential for one already-resolved profile; called once per
   * stream call and frozen for that call, and by `listModels`, which offers no
   * models while it throws `MISSING_CREDENTIAL`. `undefined` defers to the route's own
   * pi-ai auth, which for an installed catalog route is its provider-native
   * ambient discovery; the plugin allows that only for a profile naming no
   * credential at all, because a named reference that misses throws `LlmError`
   * `MISSING_CREDENTIAL` rather than falling back.
   */
  resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>
  /**
   * How every collection this adapter builds resolves auth the request-level
   * `apiKey` override does not cover. Required rather than optional: a
   * collection built without them gets pi-ai's in-memory default store, which
   * is empty at every boot and discarded on every configuration change, so a
   * route whose only method is a login would report itself unconfigured on
   * every request no matter how often the human signed in.
   */
  auth: PiAiAuthInjection
  /**
   * Synchronously prepare this call's headers before SDK dispatch. The input
   * contains a fresh copy of profile headers; attribution is enforced afterward.
   * Omission preserves profile headers. Throws fail the call with REQUEST_HEADERS
   * before inference I/O. Do not retain or mutate headers after returning.
   * Non-TypeError messages become public diagnostics and must exclude secrets;
   * TypeError details and non-Error values are replaced with safe guidance.
   * @param request - immutable routing metadata from the prepared call.
   * @param headers - request-owned headers initialized from the profile.
   * @returns headers to pass to pi-ai after applying Harness attribution.
   */
  prepareHeaders?: (request: PiAiRequestHeaderContext, headers: Headers) => Headers
  /** Resolve the optional durable attachment service at request time. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Bridge one attachment reference into the current model-tool execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  /**
   * Provider routes whose requests carry the Claude Code session identity
   * (`X-Claude-Code-Session-Id` from the request's session id plus the logical
   * request's ledger `x-client-request-id`). Empty or omitted leaves every route
   * untouched.
   */
  sessionHeaders?: ReadonlySet<string>
  /**
   * Routes whose diagnostics need the derived ledger identity (`clientRequestId`
   * and `attempt`) even though they carry no session headers: the routes a
   * durable request log persists, for example. Called once per stream call after
   * `sessionHeaders` is checked, and only while `onRequestDiagnostic` is set.
   * Every route outside both gates derives no identity, so its request path
   * performs no message hashing or copying.
   */
  ledgerRoutes?: (provider: string) => boolean
  /**
   * Observe every provider request attempt and its settled response: the
   * route, model, endpoint, session, ledger id, attempt number, HTTP status,
   * pool request id, and failure facts. The callback never receives messages,
   * request bodies, credentials, or token counts. Omitting it leaves the
   * adapter silent.
   */
  onRequestDiagnostic?: (event: PiAiRequestDiagnostic) => void
  /**
   * Observe one assistant history message degrading to provider-neutral
   * conversion because its stored replay state is unusable by this build.
   */
  onReplayDegrade?: (detail: { provider: string; model: string; reason: string }) => void
  /**
   * Observe one request that sent replayed assistant messages without their
   * signed Anthropic thinking because the request prefix changed or was never
   * recorded. Stale messages stay omitted, so later requests of the
   * conversation report them again.
   */
  onThinkingOmitted?: (detail: { provider: string; model: string; count: number }) => void
}

/** The two auth injectables a pi-ai collection is built with. */
export interface PiAiAuthInjection {
  /** Durable storage for credentials pi-ai itself writes: logins, and the refreshes it runs under its own lock. */
  credentials: CredentialStore
  /** Ambient lookups a provider performs while resolving its own auth. */
  authContext: AuthContext
}

/** Copy profile stream knobs into pi-ai's common option vocabulary. */
function profileOptions(
  profile: ResolvedPiAiProviderProfile,
  reasoning: ModelThinkingLevel | undefined,
  apiKey: string | undefined,
): SimpleStreamOptions {
  const enabledReasoning: ThinkingLevel | undefined = reasoning === 'off' ? undefined : reasoning
  return {
    ...apiKey === undefined ? {} : { apiKey },
    ...enabledReasoning === undefined ? {} : { reasoning: enabledReasoning },
    ...profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets },
    ...profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention },
    ...profile.transport === undefined ? {} : { transport: profile.transport },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs },
    // The agent recovery layer owns visible attempts; one adapter call is one SDK attempt.
    maxRetries: 0,
  }
}

/** Anthropic beta that permits a one-hour prompt-cache lifetime on the markers. */
const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11'

/**
 * The Claude Code 2.1.288 identity line, byte-exact.
 *
 * The pinned client emits it as a system block of its own, after its billing
 * block and before the caller's prompt. The `cc3` policy reproduces that
 * sequence for the route that opts in, and the wire-parity builder opens its
 * `[identity, static, dynamic]` system array with the same line. The text is
 * also what the client matches caller blocks against so an identity line never
 * appears twice.
 */
const CLAUDE_CODE_IDENTITY_TEXT = "You are Claude Code, Anthropic's official CLI for Claude."

/**
 * The pinned identity line as an exact paragraph. A `cc3` body prepends it, so a
 * caller paragraph equal to it is removed rather than sent twice.
 */
const CC3_IDENTITY_PARAGRAPHS: ReadonlySet<string> = new Set([CLAUDE_CODE_IDENTITY_TEXT])

/**
 * The marker lifetime the `cc3` policy writes on one request.
 *
 * The pinned client asks for the route's one-hour lifetime on an ordinary
 * conversation request and leaves a helper (`compaction`, `auxiliary`) at the
 * API's default five-minute lifetime.
 */
type Cc3MarkerLifetime = '1h' | '5m'

/**
 * The `cache_control` value the `cc3` policy writes on each slot.
 * @param lifetime - the lifetime this request's markers declare.
 * @returns `{type: "ephemeral", ttl: "1h"}` for the extended lifetime, and the
 *   API-default form with no `ttl` for five minutes.
 */
function cc3CacheControl(lifetime: Cc3MarkerLifetime): Record<string, string> {
  return lifetime === '5m' ? { type: 'ephemeral' } : { type: 'ephemeral', ttl: '1h' }
}

/**
 * Whether provider payload data can carry request fields.
 * @param value - any value pi-ai hands an `onPayload` hook.
 * @returns whether the value is a plain JSON object.
 */
function isRequestPayload(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Copy one request object without its `cache_control` field.
 * @param value - a system block, tool declaration, or message content block.
 * @returns the same fields without the marker.
 */
function withoutCacheControl(value: Record<string, unknown>): Record<string, unknown> {
  const { cache_control: _cacheControl, ...rest } = value
  return rest
}

/**
 * Read one array field of a request object.
 * @param value - any field pi-ai placed on the request.
 * @returns the array elements as unknown values, or undefined when the field is not an array.
 */
function arrayOf(value: unknown): unknown[] | undefined {
  // `Array.isArray` narrows `unknown` to `any[]`; the assertion restores the
  // element type this module actually handles without weakening the check.
  return Array.isArray(value) ? value as unknown[] : undefined
}

/**
 * Copy one block without its `cache_control` field.
 * @param value - a block pi-ai built for the request.
 * @returns the block without the marker.
 */
function stripBlock(value: unknown): unknown {
  /* v8 ignore next -- pi-ai builds every block as an object; the guard keeps a future value from a dereference */
  if (!isRequestPayload(value)) return value
  return withoutCacheControl(value)
}

/**
 * Copy one message without the markers its content blocks carried.
 * @param value - one message pi-ai built for the request.
 * @returns the message with unmarked content blocks, or the value when its content is not a block array.
 */
function stripMessage(value: unknown): unknown {
  /* v8 ignore next -- pi-ai builds every message as an object */
  if (!isRequestPayload(value)) return value
  const content = arrayOf(value['content'])
  if (content === undefined) return value
  return { ...value, content: content.map(stripBlock) }
}

/**
 * Copy one request object with the policy's `cache_control` value added.
 * @param value - a system block, message, or message content block.
 * @param lifetime - the lifetime this request's markers declare.
 * @returns the block carrying the marker for that lifetime.
 */
function withCc3Marker(value: Record<string, unknown>, lifetime: Cc3MarkerLifetime): Record<string, unknown> {
  return { ...value, cache_control: cc3CacheControl(lifetime) }
}

/**
 * Whether one request block is the pinned Claude Code identity line.
 * @param value - one system block from the request.
 * @returns whether its text is the identity line byte for byte.
 */
function isIdentityBlock(value: unknown): boolean {
  return isRequestPayload(value) && value['text'] === CLAUDE_CODE_IDENTITY_TEXT
}

/**
 * Mark the trailing content block of one message.
 *
 * A text-only message may be serialized as a bare string; placing the marker
 * expands it to the one-block array the transport already uses for marked
 * messages.
 * @param message - one message pi-ai built.
 * @param lifetime - the lifetime this request's markers declare.
 * @returns the marked message, or undefined when it has no content block.
 */
function markMessageTail(
  message: Record<string, unknown>,
  lifetime: Cc3MarkerLifetime,
): Record<string, unknown> | undefined {
  const content = message['content']
  /* v8 ignore next 2 -- pi-ai hands the final user turn as a block array to mark; earlier bare-string turns are not marked */
  if (typeof content === 'string') {
    return { ...message, content: [{ type: 'text', text: content, cache_control: cc3CacheControl(lifetime) }] }
  }
  const blocks = arrayOf(content)
  /* v8 ignore next 2 -- pi-ai emits message content as a string or a non-empty block array */
  if (blocks === undefined || blocks.length === 0) return undefined
  const last = blocks[blocks.length - 1]
  /* v8 ignore next -- pi-ai builds every content block as an object */
  if (!isRequestPayload(last)) return undefined
  return { ...message, content: [...blocks.slice(0, -1), withCc3Marker(last, lifetime)] }
}

/**
 * The top-level request-field order the pinned Claude Code 2.1.288 emits.
 *
 * A field outside this list keeps its relative order between the known fields
 * and `stream`, so a transport member the policy does not name is forwarded
 * rather than dropped. `stream` is always written last.
 */
const CLAUDE_CODE_FIELD_ORDER: readonly string[] = [
  'model',
  'messages',
  'system',
  'tools',
  'tool_choice',
  'metadata',
  'max_tokens',
  'thinking',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'context_management',
  'cache_control',
  'safeguards',
  'output_config',
  'service_tier',
  'output_format',
  'speed',
  'thread',
  'diagnostics',
  'context_hint',
]

/**
 * Reorder one request's top-level fields into the pinned client's order.
 *
 * The canonical order determines the prefix Anthropic caches, so a route with
 * the `cc3` policy or wire parity reproduces it instead of pi-ai's construction
 * order. A request without
 * `metadata` gains an empty object in the canonical slot: the shared-account
 * pool's forward-body editor splices `metadata.user_id` into an existing
 * metadata object in place and appends the member only when metadata is
 * absent, so the placeholder is what keeps the forwarded position canonical
 * without a duplicate member.
 * @param payload - the Anthropic Messages request fields the policy marked.
 * @returns the same fields in the pinned client's order, with `stream` last.
 */
function withClaudeCodeFieldOrder(payload: Record<string, unknown>): Record<string, unknown> {
  const ordered: Record<string, unknown> = {}
  for (const key of CLAUDE_CODE_FIELD_ORDER) {
    if (key === 'metadata') {
      // pi-ai writes metadata only from a caller's `user_id`, which this adapter
      // never passes, so the placeholder is the path every request takes.
      /* v8 ignore next -- the request carries no caller metadata */
      ordered[key] = Object.hasOwn(payload, key) ? payload[key] : {}
      continue
    }
    if (Object.hasOwn(payload, key)) ordered[key] = payload[key]
  }
  // Fields the policy does not name keep their relative order; assigning a key
  // the canonical pass already placed updates that entry in place.
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'stream') ordered[key] = value
  }
  ordered['stream'] = payload['stream']
  return ordered
}

/**
 * The caller's system blocks of one `cc3` request, without a caller identity line.
 *
 * The client emits the identity line at most once, so a caller block equal to
 * it is dropped before the policy's own block opens the array. The same line is
 * removed as a whole paragraph of a larger caller block, because the policy
 * prepends its own copy and must not send the pinned line twice. A `cc3` request
 * of any class that states no matching section assembly also drops the
 * DSH-owned harness paragraphs by exact text, because the wire never forwards
 * them; every other caller paragraph stays byte-for-byte.
 * @param systemValue - the request's system value: a block array, or text for a transport that sends one.
 * @param harnessTexts - the exact harness paragraphs to drop.
 * @returns the caller blocks in order, with the identity line and any named
 *   harness paragraph removed.
 */
function cc3CallerSystem(systemValue: unknown, harnessTexts: ReadonlySet<string>): unknown[] {
  /* v8 ignore next 3 -- pi-ai serializes `system` as a block array; the string form is handled for a transport that sends one */
  const systemBlocks = typeof systemValue === 'string'
    ? systemValue.length === 0 ? [] : [{ type: 'text', text: systemValue }]
    : arrayOf(systemValue)
  const caller = (systemBlocks ?? []).filter(block => !isIdentityBlock(block))
  const withoutDuplicateIdentity = withoutHarnessParagraphBlocks(caller, CC3_IDENTITY_PARAGRAPHS)
  return withoutHarnessParagraphBlocks(withoutDuplicateIdentity, harnessTexts)
}

/**
 * Place the Claude Code 2.1.288 system blocks and its three markers on one
 * Anthropic Messages request.
 *
 * The policy owns placement: every `cache_control` the transport or a caller
 * placed is removed from `system`, `tools`, and `messages` first, then exactly
 * the slots present are marked with {@link cc3CacheControl}'s value for the
 * request's lifetime. The identity block opens the system array this route
 * builds and the caller's prompt blocks follow, so a request that already
 * carries the mac pool's billing block forwards it as billing, identity,
 * harness. When the request states an assembly whose filtered sections carry
 * the caller's prompt, that text replaces the caller blocks: the harness
 * sections and a duplicate identity line are never forwarded. The three slots
 * are the identity block, the harness block, and the last user content block:
 * the two system blocks are the cached static prefix, a single-message request
 * carries the same three, and a request with no caller system prompt marks the
 * identity and last-user slots. No other message is marked — the previous-message
 * breakpoint belongs to a different prompt branch — and no tool declaration is
 * ever marked.
 *
 * The edits finish by restoring the pinned client's top-level field order; see
 * {@link withClaudeCodeFieldOrder}.
 * @param payload - the Anthropic Messages request fields pi-ai built.
 * @param lifetime - the marker lifetime this request's class declares.
 * @param harnessTexts - the exact DSH harness paragraphs a sectionless request
 *   drops; a request that states its filtered assembly passes the empty set.
 * @param systemText - the caller's filtered prompt sections, when the request
 *   states a matching assembly; absent keeps the caller system the transport
 *   built.
 * @returns the fields with the policy's identity block and markers in place.
 */
function withCc3Markers(
  payload: Record<string, unknown>,
  lifetime: Cc3MarkerLifetime,
  harnessTexts: ReadonlySet<string>,
  systemText?: string,
): Record<string, unknown> {
  const toolBlocks = arrayOf(payload['tools'])
  const messageBlocks = arrayOf(payload['messages'])
  const callerSystem = systemText === undefined
    ? cc3CallerSystem(payload['system'], harnessTexts)
    : systemText.length === 0 ? [] : [{ type: 'text', text: systemText }]
  const system: unknown[] = [
    withCc3Marker({ type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT }, lifetime),
    ...callerSystem,
  ]
  const harnessIndex = system.length - 1
  if (harnessIndex > 0) {
    const harness = system[harnessIndex]
    /* v8 ignore next -- a caller block pi-ai built is an object */
    if (isRequestPayload(harness)) system[harnessIndex] = withCc3Marker(harness, lifetime)
  }
  const stripped: Record<string, unknown> = {
    ...payload,
    system,
    ...toolBlocks === undefined ? {} : { tools: toolBlocks.map(stripBlock) },
    /* v8 ignore next -- every Anthropic Messages request carries its messages */
    ...messageBlocks === undefined ? {} : { messages: messageBlocks.map(stripMessage) },
  }
  const messages = arrayOf(stripped['messages'])
  /* v8 ignore next -- an Anthropic Messages request always carries its messages */
  if (messages === undefined) return withClaudeCodeFieldOrder(stripped)
  const marked: unknown[] = [...messages]
  const lastUser = messages.findLastIndex(message => isRequestPayload(message) && message['role'] === 'user')
  /* v8 ignore next -- every converted transcript carries a user turn */
  if (lastUser >= 0) {
    const message = messages[lastUser]
    /* v8 ignore next -- the index lookup only matches message objects */
    if (isRequestPayload(message)) {
      const userMarked = markMessageTail(message, lifetime)
      if (userMarked !== undefined) marked[lastUser] = userMarked
    }
  }
  stripped['messages'] = marked
  return withClaudeCodeFieldOrder(stripped)
}

/**
 * Add the extended prompt-cache TTL beta to one Anthropic Messages request.
 *
 * Appending to `betas` keeps every automatic beta pi-ai derived for the route,
 * and the Anthropic SDK turns the list into the `anthropic-beta` header. Only
 * the route option declares this beta — a `long` retention tier writes
 * `ttl: "1h"` on its markers and stays without it.
 * @param payload - the Anthropic Messages request fields.
 * @returns the fields with the beta appended, or the same object when it already declares it.
 */
function withExtendedCacheBeta(payload: Record<string, unknown>): Record<string, unknown> {
  const existing = payload['betas']
  const betas = Array.isArray(existing)
    ? existing.filter((beta): beta is string => typeof beta === 'string')
    : []
  if (betas.includes(EXTENDED_CACHE_TTL_BETA)) return payload
  return { ...payload, betas: [...betas, EXTENDED_CACHE_TTL_BETA] }
}

/** One member request class a wire-parity request declares; the same typed vocabulary a request states. */
type CcWireParityRequestClass = NonNullable<GenerateOptions['requestClass']>

/**
 * Prompt sections no CC wire forwards: they describe this harness process, not
 * the pinned client's prompt, so the shared cache prefix cannot hold them.
 */
const CC_WIRE_DROPPED_PROMPT_SECTIONS: ReadonlySet<string> = new Set(['harness:source', 'app:web-surface'])

/**
 * The prompt section the pinned identity line replaces. A CC wire emits one
 * identity line, so the section's own text is dropped rather than following it
 * as a second line.
 */
const CC_WIRE_IDENTITY_PROMPT_SECTION = 'harness:identity'

/**
 * The exact DSH prompt paragraphs a sectionless CC request can still replay —
 * the `system-prompt` built-in identity line and the current
 * `harness-dev-context` source and Web-surface paragraphs.
 *
 * These are the DSH-owned fallbacks for a request that carries no sections (a
 * composition without the prompt service, or a failed re-assembly, or a main
 * request replayed from history). Only a whole paragraph compares equal here; a
 * caller paragraph that merely contains one of these texts is left untouched. A
 * Session that admitted an older value-bearing paragraph is covered by its named
 * section text when the request still states sections; an old paragraph with no
 * section identity is not guessed at.
 */
const DSH_IDENTITY_PROMPT_TEXT = 'You are an AI agent powered by DeepSeek Harness.'

const DSH_HARNESS_SOURCE_PROMPT_TEXT = 'The runtime context names the DeepSeek Harness implementation checkout. '
  + 'The checkout location and current working directory are separate values and may differ; '
  + 'never infer the working directory from the checkout path. Use pwd to determine the current working directory. '
  + 'Use this checkout only to inspect or extend DSH itself.'

const DSH_WEB_SURFACE_PROMPT_TEXT = 'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names. '
  + 'When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. '
  + 'The browser provides no implicit DOM, route, or screenshot context. '
  + 'The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while '
  + '`pnpm run dev:web` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates. '
  + 'Every other change — the apps/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh. '
  + 'Starting another server does not update this GUI. '
  + 'The apps/web Vite entry builds the shell but is not a standalone application because only dsh web injects window.__DSH_BOOT__. '
  + 'Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.'

/** DSH-owned paragraphs a sectionless CC request drops when it has no matching section assembly. */
const DSH_HARNESS_PROMPT_TEXTS: readonly string[] = [
  DSH_IDENTITY_PROMPT_TEXT,
  DSH_HARNESS_SOURCE_PROMPT_TEXT,
  DSH_WEB_SURFACE_PROMPT_TEXT,
]

/** No paragraph is withheld; a request whose system is already the caller's own. */
const NO_HARNESS_TEXTS: ReadonlySet<string> = new Set()

/** One request's prompt sections after the CC-wire filter, in the forms each body needs. */
interface CcPromptSections {
  /** Kept section text in assembly order, joined as the render joined it. */
  readonly text: string
  /** Kept `stable` section text in assembly order. */
  readonly staticText: string
  /** Kept non-stable section text in assembly order. */
  readonly dynamicText: string
}

/**
 * Filter one request's assembled prompt sections for a CC wire.
 *
 * `harness:source` and `app:web-surface` describe this harness process, and
 * `harness:identity` carries the DeepSeek identity line; a CC wire forwards
 * none of them, because its prompt is the pinned client's. The filter drops
 * those sections, drops a section already equal to the pinned identity line,
 * and keeps every other section in assembly order, so the caller's own prompt
 * content is preserved. The leading system text must equal the joined sections:
 * a prompt committed in history no longer describes the current assembly, and
 * rewriting it from unrelated sections would drop caller text, so such a
 * request keeps its system unchanged.
 * @param options - the assembled request.
 * @returns the filtered sections, or undefined when the request states no
 *   assembly that matches its leading system text.
 */
function ccPromptSections(options: GenerateOptions): CcPromptSections | undefined {
  const sections = options.systemSections
  if (sections === undefined || sections.length === 0) return undefined
  if (sections.map(section => section.text).join('\n\n') !== leadingSystemText(options).text) return undefined
  const kept: string[] = []
  const stable: string[] = []
  const session: string[] = []
  for (const section of sections) {
    if (CC_WIRE_DROPPED_PROMPT_SECTIONS.has(section.name)) continue
    if (section.name === CC_WIRE_IDENTITY_PROMPT_SECTION) continue
    if (section.text === CLAUDE_CODE_IDENTITY_TEXT) continue
    kept.push(section.text)
    const region = section.stable ? stable : session
    region.push(section.text)
  }
  return {
    text: kept.join('\n\n'),
    staticText: stable.join('\n\n'),
    dynamicText: session.join('\n\n'),
  }
}

/**
 * The DSH-owned paragraphs a sectionless CC request may drop.
 *
 * The defaults cover a request that carries no section metadata at all. A
 * request that still states sections contributes the exact text of any section
 * named `harness:identity`, `harness:source`, or `app:web-surface`, which also
 * covers a Session whose admitted prompt holds an older paragraph for one of
 * those sections.
 * @param options - the assembled request.
 * @returns the exact paragraphs this sectionless request may remove.
 */
function ccHarnessSectionTexts(options: GenerateOptions): ReadonlySet<string> {
  const texts = new Set(DSH_HARNESS_PROMPT_TEXTS)
  for (const section of options.systemSections ?? []) {
    if (section.text.length === 0) continue
    if (CC_WIRE_DROPPED_PROMPT_SECTIONS.has(section.name) || section.name === CC_WIRE_IDENTITY_PROMPT_SECTION) {
      texts.add(section.text)
    }
  }
  return texts
}

/**
 * Remove DSH-owned harness paragraphs from one text, leaving every other
 * paragraph byte-for-byte.
 * @param text - one system text or block text.
 * @param texts - the exact paragraphs a CC wire never forwards.
 * @returns the remaining text, or undefined when no paragraph remains.
 */
function withoutHarnessParagraphText(text: string, texts: ReadonlySet<string>): string | undefined {
  const kept = text.split('\n\n').filter(paragraph => !texts.has(paragraph))
  return kept.length === 0 ? undefined : kept.join('\n\n')
}

/**
 * Remove DSH-owned harness paragraphs from one system block list.
 * @param blocks - the system blocks to filter.
 * @param texts - the exact paragraphs a CC wire never forwards.
 * @returns the remaining blocks, each other paragraph byte-for-byte.
 */
function withoutHarnessParagraphBlocks(blocks: readonly unknown[], texts: ReadonlySet<string>): unknown[] {
  return blocks.flatMap((block) => {
    /* v8 ignore next -- pi-ai builds every system block as an object */
    if (!isRequestPayload(block) || typeof block['text'] !== 'string') return [block]
    const text = withoutHarnessParagraphText(block['text'], texts)
    return text === undefined ? [] : [{ ...block, text }]
  })
}

/**
 * Remove DSH-owned harness paragraphs from one system value.
 *
 * Only a paragraph equal to a {@link ccHarnessSectionTexts} entry is removed;
 * a caller paragraph that merely contains one of those texts is untouched.
 * @param value - a system string, block array, or absent value.
 * @param texts - the exact paragraphs a CC wire never forwards.
 * @returns the filtered system value, or undefined when nothing remains.
 */
function withoutHarnessParagraphs(value: unknown, texts: ReadonlySet<string>): unknown {
  /* v8 ignore next -- pi-ai serializes a system prompt as a block array; the string form is for a transport that sends one */
  if (typeof value === 'string') return withoutHarnessParagraphText(value, texts)
  const blocks = arrayOf(value)
  if (blocks === undefined) return value
  const kept = withoutHarnessParagraphBlocks(blocks, texts)
  return kept.length === 0 ? undefined : kept
}

/**
 * One wire-parity request's member-side decisions.
 *
 * The per-request headers and the payload transformation both read this one
 * value, so a request never announces a class or layout its body does not send.
 */
interface CcWireParityRequest {
  /** Class the member headers declare. */
  readonly requestClass: CcWireParityRequestClass
  /**
   * Cache intent the member headers declare: the route's main or off choice for
   * a main or subagent request, and always `helper` for a helper.
   */
  readonly cacheIntent: PiAiCcWireParityCache | 'helper'
  /** `none` for a helper; otherwise `boundary:<static block count>`. */
  readonly systemLayout: string
  /**
   * The static and dynamic system text of a main or subagent boundary. Absent
   * for a helper, which forwards the caller's system without a split.
   */
  readonly boundary?: { readonly staticText: string; readonly dynamicText: string }
  /**
   * The caller's filtered system text of a helper. Absent when the request
   * states no section assembly, in which case the helper forwards the system it
   * carries; present even when empty, which states that every section was
   * harness-owned and the helper sends no system at all.
   */
  readonly systemText?: string
}

/**
 * The member request class one request states, or undefined when it states none.
 *
 * The class is read from the typed `requestClass` of {@link GenerateOptions} by a
 * switch over its closed union: no `in` probe and no scan over a literal list.
 * The caller's `purpose` then classifies the two helpers, because a compaction or
 * title request carries no agent-loop request to classify. A request that states
 * neither is wire-parity off — it never falls through to `main`, which would put
 * an unclassified one-shot on the conversation's own wire.
 * @param options - the assembled request.
 * @returns the declared class, or undefined when the request declares none.
 */
function ccWireParityRequestClass(options: GenerateOptions<string>): CcWireParityRequestClass | undefined {
  switch (options.requestClass) {
    case 'main':
    case 'compaction':
    case 'auxiliary':
    case 'subagent':
      return options.requestClass
    default:
      break
  }
  if (options.purpose === 'compaction') return 'compaction'
  if (options.purpose === 'session-title') return 'auxiliary'
  return undefined
}

/**
 * Whether one request is a helper call.
 *
 * The helper classes are `compaction` and `auxiliary`: the two call families the
 * loop sends alongside a conversation, and the two the pinned client keeps at
 * the API's default cache lifetime. The classification is
 * {@link ccWireParityRequestClass}'s, so an explicit `requestClass` outranks
 * `purpose` here too. Every other request — `main`, `subagent`, or one that
 * states no class — reads the route's configured lifetime.
 * A route consumer that must know which requests keep the API's default cache
 * lifetime instead of the route's configured one reads this same classification
 * rather than restating it.
 * @param options - the assembled request.
 * @returns whether the request is a helper.
 */
export function isHelperRequest(options: GenerateOptions): boolean {
  const requestClass = ccWireParityRequestClass(options)
  return requestClass === 'compaction' || requestClass === 'auxiliary'
}

/**
 * Resolve one request's wire-parity decisions.
 *
 * A main or subagent request needs a real boundary: the assembled sections,
 * rejoined, must equal the system text the request already carries, and their
 * partition into the stable prefix and the session-specific remainder must
 * leave both non-empty. That equality check runs before the harness-describing
 * sections are dropped and before the identity line replaces its section, so a
 * prompt committed in history — whose leading system text no longer describes
 * the current assembly — is wire-parity off rather than rewritten from
 * unrelated text. A helper (`compaction`, `auxiliary`) has no boundary: it
 * forwards the caller's non-harness system, with layout `none` and no markers.
 * When the helper states no matching section assembly there is nothing to
 * filter by name, so it forwards the system it carries unchanged. Only a main
 * or subagent request reads the route's cache intent; a helper always declares
 * `helper`, whose body carries no marker either way. Everything the contract
 * cannot state exactly is wire-parity off instead of a partial rewrite.
 * @param options - the assembled request.
 * @param mainCacheIntent - the cache intent this route's profile declares for a
 *   `main` or `subagent` request: `main` asks the worker for its cache plan, and
 *   `off` asks for none.
 * @returns the request's decisions, or undefined when the request is
 *   wire-parity off.
 */
function resolveCcWireParityRequest(
  options: GenerateOptions,
  mainCacheIntent: PiAiCcWireParityCache,
): CcWireParityRequest | undefined {
  const requestClass = ccWireParityRequestClass(options)
  if (requestClass === undefined) return undefined
  if (requestClass === 'compaction' || requestClass === 'auxiliary') {
    const sections = ccPromptSections(options)
    return {
      requestClass,
      cacheIntent: 'helper',
      systemLayout: 'none',
      ...sections === undefined ? {} : { systemText: sections.text },
    }
  }
  const sections = ccPromptSections(options)
  if (sections === undefined) return undefined
  const { staticText, dynamicText } = sections
  if (staticText.length === 0 || dynamicText.length === 0) return undefined
  return {
    requestClass,
    cacheIntent: mainCacheIntent,
    // One static block: the boundary is the partition between the stable
    // prefix and the session-specific remainder, not each section.
    systemLayout: 'boundary:1',
    boundary: { staticText, dynamicText },
  }
}

/**
 * The three member headers one wire-parity request declares.
 *
 * The cache intent is the route's main or off choice for a main or subagent
 * request and `helper` for a helper; a helper body is marker-free in both modes,
 * so it never carries the route's intent.
 * @param request - the request's resolved decisions.
 * @returns the headers, always all three.
 */
function ccWireParityHeaders(request: CcWireParityRequest): Record<string, string> {
  return {
    [CC_WIRE_PARITY_MEMBER_HEADERS.requestClass]: request.requestClass,
    [CC_WIRE_PARITY_MEMBER_HEADERS.systemLayout]: request.systemLayout,
    [CC_WIRE_PARITY_MEMBER_HEADERS.cacheIntent]: request.cacheIntent,
  }
}

/**
 * Copy one tool declaration without a caller cache marker.
 *
 * The marker set is the worker's, so a declaration carries no caller
 * `cache_control`. Tool streaming is unrelated to cache ownership and keeps the
 * transport's `eager_input_streaming` flag.
 * @param value - one tool declaration pi-ai built.
 * @returns the declaration without the caller cache marker.
 */
function withoutToolExtras(value: unknown): unknown {
  /* v8 ignore next -- pi-ai builds every tool declaration as an object */
  if (!isRequestPayload(value)) return value
  const { cache_control: _cacheControl, ...rest } = value
  return rest
}

/** Beta identifiers whose behaviour the pool's worker owns on a wire-parity request. */
const CACHE_BETA_PREFIXES = [
  'extended-cache-ttl-',
  'prompt-caching-scope-',
  'cache-diagnosis-',
  'context-hint-',
  'prompt-caching-evict-',
  'cache-keepalive-',
  'message-threads-',
] as const

/**
 * The beta pi-ai derives when a model withholds the per-tool
 * `eager_input_streaming` field. The pinned client sends neither the field nor
 * this beta, so a `cc3` or wire-parity request drops the automatic member:
 * announcing fine-grained streaming a request does not use is not that wire.
 */
const FINE_GRAINED_TOOL_STREAMING_BETA = 'fine-grained-tool-streaming-2025-05-14'

/**
 * Remove pi-ai's automatic fine-grained tool-streaming beta from one request.
 *
 * pi-ai adds the beta when a model sets `supportsEagerToolInputStreaming: false`
 * and the request carries tools, which is the route's statement that the
 * per-tool field is unavailable rather than the pinned client's beta plan.
 * @param payload - the request fields after the route's payload policy.
 * @returns the fields without that beta, or the same object when it is absent.
 */
function withoutToolStreamingBeta(payload: Record<string, unknown>): Record<string, unknown> {
  const betas = arrayOf(payload['betas'])
  if (betas === undefined) return payload
  const kept = betas.filter(beta => beta !== FINE_GRAINED_TOOL_STREAMING_BETA)
  if (kept.length === betas.length) return payload
  const next = { ...payload }
  if (kept.length === 0) delete next['betas']
  else next['betas'] = kept
  return next
}

/**
 * Whether one beta identifier names a cache behavior the pool's worker plans.
 * @param beta - one beta name from a payload list or header value.
 * @returns whether wire parity removes that beta.
 */
function isCacheBeta(beta: string): boolean {
  return CACHE_BETA_PREFIXES.some(prefix => beta.startsWith(prefix))
}

/**
 * Remove the cache betas the worker plans from a wire-parity request.
 *
 * Every other beta stays: context-window and tool-streaming betas are not cache
 * policy, and wire parity must not disable them.
 * @param value - the request's `betas` value.
 * @returns the remaining betas, or undefined when none remain.
 */
function withoutCacheBetas(value: unknown): unknown {
  const betas = arrayOf(value)
  if (betas === undefined) return value
  const kept = betas.filter(beta => typeof beta !== 'string' || !isCacheBeta(beta))
  /* v8 ignore next -- the header cleanup strips every deployment cache beta before pi-ai derives this list */
  return kept.length === 0 ? undefined : kept
}

/**
 * Copy one request's system value without marker fields.
 * @param system - the system value pi-ai built: a block array, or text for a transport that sends one.
 * @returns the same system without any `cache_control` on its blocks.
 */
function withoutSystemMarkers(system: unknown): unknown {
  /* v8 ignore next 2 -- pi-ai serializes an Anthropic system prompt as a block array; the string form is for a transport that sends one */
  if (typeof system === 'string') return system
  const blocks = arrayOf(system)
  /* v8 ignore next -- pi-ai serializes a system prompt as a block array */
  if (blocks === undefined) return system
  return blocks.map(stripBlock)
}

/**
 * Apply wire parity's thinking display to one request.
 *
 * The pinned client asks for `display: "updates"` on the thinking object it
 * enables; pi-ai builds that object with its own display default, so the
 * adapter rewrites only the display member and only when a thinking object is
 * present. A request that thinks not at all keeps no thinking field.
 * @param thinking - the request's thinking object, when it has one.
 * @returns the same object with the pinned display, or the value when it is not a thinking request.
 */
function withThinkingDisplay(thinking: unknown): unknown {
  /* v8 ignore next 2 -- pi-ai hands the hook a thinking object, never another value */
  if (!isRequestPayload(thinking)) return thinking
  const type = thinking['type']
  /* v8 ignore next 2 -- pi-ai emits a thinking object only for an adaptive or enabled request */
  if (type !== 'adaptive' && type !== 'enabled') return thinking
  return { ...thinking, display: 'updates' }
}

/**
 * The three system blocks a wire-parity boundary sends, in wire order.
 *
 * The identity line is first and unmarked; the stable prefix and the
 * session-specific remainder follow as one block each, which is the
 * static/dynamic boundary the worker marks and counts.
 * @param boundary - the request's static and dynamic text.
 * @returns the identity block followed by the static and dynamic blocks.
 */
function ccWireParitySystem(boundary: { readonly staticText: string; readonly dynamicText: string }): unknown[] {
  return [
    { type: 'text', text: CLAUDE_CODE_IDENTITY_TEXT },
    { type: 'text', text: boundary.staticText },
    { type: 'text', text: boundary.dynamicText },
  ]
}

/**
 * Copy one wire-parity message without markers, restoring the pinned client's text forms.
 *
 * The worker marks the trailing content block of the last user message, and the
 * transport serializes a text-only user message as a bare string — which has no
 * block to mark. The pinned client's own message converter wraps a string user
 * message in the one-block array only for the message that carries the cache
 * marker, so wire parity expands exactly the final user-role message and keeps
 * every earlier text-only turn as the bare string the client sends. Content that
 * carries any other block shape, or any other role, is only stripped of its markers.
 * @param value - one message pi-ai built for the request.
 * @param expandText - whether this is the final user message that receives the worker's marker.
 * @returns the message with markers stripped and its text-only content expanded when it is last, or collapsed to the bare string when it is earlier.
 */
function ccWireParityMessage(value: unknown, expandText: boolean): unknown {
  /* v8 ignore next -- pi-ai builds every message as an object */
  if (!isRequestPayload(value)) return value
  /* v8 ignore next -- stripping a message preserves its object form */
  if (value['role'] !== 'user') return stripMessage(value)
  const stripped = stripMessage(value)
  /* v8 ignore next -- stripping a message preserves its object form */
  if (!isRequestPayload(stripped)) return stripped
  const content = stripped['content']
  if (expandText) {
    return typeof content === 'string' && content.length > 0
      ? { ...stripped, content: [{ type: 'text', text: content }] }
      : stripped
  }
  // The transport builds every user turn as a block array, so the earlier
  // text-only turn the pinned client sends as a string collapses back to it.
  const bare = bareTextContent(content)
  return bare === undefined ? stripped : { ...stripped, content: bare }
}

/**
 * The bare string an earlier text-only user turn carries on the pinned wire.
 * @param content - one marker-stripped message's content.
 * @returns its text when the content is exactly one plain text block, otherwise undefined.
 */
function bareTextContent(content: unknown): string | undefined {
  /* v8 ignore next -- every user message the transport builds carries content */
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const [block] = content
  /* v8 ignore next -- an image, tool result, or signed text block keeps its array form */
  if (!isRequestPayload(block) || block['type'] !== 'text') return undefined
  const text = block['text']
  return typeof text === 'string' && Object.keys(block).length === 2 ? text : undefined
}

/**
 * Apply wire parity to one Anthropic Messages request.
 *
 * A main or subagent request replaces the system array with exactly the pinned
 * identity line and the two boundary regions, so the pool's worker can insert
 * its billing block ahead of them and own every marker. A helper keeps the
 * caller's system minus the harness-describing sections, which the wire never
 * forwards, and otherwise has no boundary and adds no identity or billing
 * block. Both strip every marker the transport or a caller placed — on system
 * blocks, tool declarations, and message content — and
 * remove only the cache betas the worker plans, leaving context-window and
 * tool-streaming betas intact. The final text-only user message travels as a
 * content block array rather than a bare string, because the worker's marker
 * writer can only mark a block; earlier text-only turns collapse back to the
 * bare-string form the pinned client sends. The edits finish by writing
 * the pinned client's top-level field order, whose `metadata` placeholder keeps
 * the pool's `user_id` splice in its canonical slot. A request whose decisions
 * declare cache intent `off` sends this same body: every marker and cache beta
 * is already stripped, so the off form only withholds the worker's plan.
 * @param payload - the Anthropic Messages request fields pi-ai built.
 * @param request - the request's resolved wire-parity decisions.
 * @param harnessTexts - the exact DSH harness paragraphs a helper drops when it
 *   states no matching assembly; an empty set keeps every caller paragraph.
 * @returns the replacement fields.
 */
function withCcWireParityBody(
  payload: Record<string, unknown>,
  request: CcWireParityRequest,
  harnessTexts: ReadonlySet<string>,
): Record<string, unknown> {
  const boundary = request.boundary
  const system = boundary !== undefined
    ? ccWireParitySystem(boundary)
    : request.systemText === undefined
      ? withoutHarnessParagraphs(withoutSystemMarkers(payload['system']), harnessTexts)
      // Every kept section was harness-owned when the filtered text is empty, so
      // the helper sends no system rather than an empty block array.
      : request.systemText.length === 0 ? undefined : [{ type: 'text', text: request.systemText }]
  const toolBlocks = arrayOf(payload['tools'])
  const messageBlocks = arrayOf(payload['messages'])
  /* v8 ignore next -- an Anthropic Messages payload always carries its message array */
  const lastUser = messageBlocks?.findLastIndex(message => isRequestPayload(message) && message['role'] === 'user') ?? -1
  const wireMessages = messageBlocks?.map(
    (message, index) => ccWireParityMessage(message, index === lastUser),
  )
  const stripped: Record<string, unknown> = {
    ...payload,
    ...toolBlocks === undefined ? {} : { tools: toolBlocks.map(withoutToolExtras) },
    /* v8 ignore next -- every Anthropic Messages request carries its messages */
    ...wireMessages === undefined ? {} : { messages: wireMessages },
  }
  // A helper whose kept sections are empty sends no `system` member at all, so
  // the field pi-ai built must be removed rather than left by the spread.
  if (system === undefined) delete stripped['system']
  else stripped['system'] = system
  const betas = withoutCacheBetas(stripped['betas'])
  if (betas === undefined) delete stripped['betas']
  else stripped['betas'] = betas
  delete stripped['cache_control']
  if (Object.hasOwn(stripped, 'thinking')) {
    stripped['thinking'] = withThinkingDisplay(stripped['thinking'])
  }
  return withClaudeCodeFieldOrder(stripped)
}

/**
 * Apply one route's Anthropic payload policy.
 *
 * One hook owns every transformation, so a route never installs two
 * `onPayload` assignments. A `ccWireParity` route uses the wire-parity branch
 * when the request resolved decisions for it, and otherwise keeps the
 * non-wire-parity policy the same profile declares — a wire-parity-off request
 * is the current non-wire-parity request, never half of each. Every other route
 * keeps the previous behavior: the beta alone preserves pi-ai's own markers,
 * while the `cc3` policy replaces them and adds the identity system block. A
 * request whose assembly filters to a caller prompt sends that text instead of
 * the harness-describing sections on either wire. On a `cc3` route a helper
 * request keeps the API's default five-minute lifetime, so its markers carry no
 * `ttl` and the route's extended beta is not declared; a main, subagent, or
 * unclassified request keeps the route's one-hour policy.
 * @param payload - the Anthropic Messages request fields pi-ai built.
 * @param profile - the resolved route whose payload policy applies.
 * @param ccWireParity - the request's wire-parity decisions, absent when the
 *   request is wire-parity off.
 * @param helper - whether the request is a helper call; see {@link isHelperRequest}.
 * @param cc3SystemText - the filtered caller prompt sections a `cc3` request
 *   sends, absent when it states no matching assembly.
 * @param harnessTexts - the exact DSH harness paragraphs a sectionless request
 *   drops; absent when the request states its filtered assembly.
 * @param withholdsEagerToolStreaming - whether this model sets
 *   `supportsEagerToolInputStreaming: false`, which makes pi-ai derive a beta
 *   the pinned wire does not declare; see {@link withoutToolStreamingBeta}.
 * @returns replacement fields, or undefined to leave them as built.
 */
function withAnthropicPayloadPolicy(
  payload: unknown,
  profile: ResolvedPiAiProviderProfile,
  ccWireParity: CcWireParityRequest | undefined,
  helper: boolean,
  cc3SystemText: string | undefined,
  harnessTexts: ReadonlySet<string> | undefined,
  withholdsEagerToolStreaming: boolean,
): Record<string, unknown> | undefined {
  /* v8 ignore next -- pi-ai hands the hook the request fields it built, always an object */
  if (!isRequestPayload(payload)) return undefined
  if (profile.ccWireParity === true && ccWireParity !== undefined) {
    let next = withCcWireParityBody(payload, ccWireParity, harnessTexts ?? NO_HARNESS_TEXTS)
    if (withholdsEagerToolStreaming) next = withoutToolStreamingBeta(next)
    return next
  }
  const cc3 = profile.cacheMarkerPolicy === 'cc3'
  // A matching assembly carries its filtered section text, so the fallback set is
  // unused; a sectionless request always supplies its owned harness texts.
  const harnessTextsForCc3 = harnessTexts ?? NO_HARNESS_TEXTS
  let next = cc3 ? withCc3Markers(payload, helper ? '5m' : '1h', harnessTextsForCc3, cc3SystemText) : payload
  // The extended beta permits the one-hour lifetime the `cc3` policy writes; a
  // helper keeps the API's default and declares no beta for it.
  if (profile.extendedCacheBeta === true && !(cc3 && helper)) next = withExtendedCacheBeta(next)
  if (withholdsEagerToolStreaming) next = withoutToolStreamingBeta(next)
  return next === payload ? undefined : next
}


/**
 * The profile default this exact model can actually take, for DESCRIBING it.
 * A configured level the model does not support yields none rather than
 * throwing: `resolveModel` builds the model catalog, and a catalog that fails
 * takes its whole provider out of every picker — so one mis-set profile field
 * would hide every model on the route, including the ones that support the
 * level. The request path still refuses, which is where a bad configuration
 * belongs: describing what a model can do must not fail because a deployment
 * asked it for something it cannot.
 * @param model - the resolved model descriptor.
 * @param effort - the default level configured for this model or its route, if any.
 * @returns the level when this model supports it, otherwise undefined.
 */
function describableReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel,
): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).some(level => level === effort)
    ? effort as ModelThinkingLevel
    : undefined
}

/**
 * The level a request that names no effort runs at, when the profile
 * configures none. pi-ai has no level for "the provider's own default": it
 * treats a request without an effort as `off`, and each protocol decides what
 * that sends, as the profile's `reasoningEfforts` field documents. A model
 * without `off` has no such level to report and so has no default.
 * @param model - the resolved model descriptor.
 * @returns `off` when this model supports it, otherwise undefined.
 */
function impliedReasoningLevel(model: Model<Api>): ModelThinkingLevel | undefined {
  return getSupportedThinkingLevels(model).find(level => level === 'off')
}

/** Validate an explicit Harness/profile effort without invoking pi-ai's clamp. */
function resolveReasoningLevel(
  model: Model<Api>,
  effort: ReasoningEffortIdType | ModelThinkingLevel | undefined,
): ModelThinkingLevel | undefined {
  if (effort === undefined) return undefined
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(
    `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`,
    'UNSUPPORTED_REASONING_EFFORT',
  )
}

/**
 * Selectable reasoning efforts for one model, or nothing at all.
 *
 * A model that carries no reasoning metadata — every hand-declared one, and
 * every catalog model pi-ai marks as non-reasoning — is reported by pi-ai as
 * supporting the single level `off`. Passing that through would offer a control
 * that cannot do what it says: `off` is translated to *omitting* the reasoning
 * option, which for such a model is byte-for-byte the same request as naming no
 * effort — so a provider whose own default is to think would keep thinking with
 * `off` selected. Omitting `reasoning` entirely is the seam's way of saying the
 * capability is unavailable, which leaves the surface offering only the
 * provider's default.
 * @param model - the resolved model descriptor.
 * @param defaultLevel - the profile's configured effort, or the level a request that names none runs at.
 * @returns the `reasoning` field, or an empty object when none can be offered.
 */
function reasoningInfo(
  model: Model<Api>,
  defaultLevel: ModelThinkingLevel | undefined,
): Pick<LlmResolvedModelInfo, 'reasoning'> | Record<string, never> {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map(level => ({
        id: brandString<ReasoningEffortIdType>(level),
        name: `${level.charAt(0).toUpperCase()}${level.slice(1)}`,
      })),
      ...defaultLevel === undefined ? {} : { defaultEffort: brandString<ReasoningEffortIdType>(defaultLevel) },
    },
  }
}

/**
 * Whether pi-ai's implementation for this protocol accepts a custom fetch.
 * Google's SDKs reject one outright, and a protocol that never reads it would
 * only add a wrapper without capturing anything.
 * @param api - the resolved model's wire protocol.
 * @returns true when a request-level fetch replacement is honored.
 */
function supportsFetchCapture(api: Api): boolean {
  return api === 'anthropic-messages' || api === 'openai-completions' || api === 'openai-responses'
}

/** Native header TypeErrors can echo credentials; other plugin errors own their public message. */
function requestHeaderDiagnostic(error: unknown): string {
  if (error instanceof TypeError) {
    return 'TypeError during header preparation; check the contributing plugin\'s header names, values, and configuration'
  }
  return error instanceof Error
    ? error.message
    : 'the contributing plugin threw a non-Error value; throw an Error with a safe diagnostic'
}

/** Prepare request-owned headers without allowing contributors to replace attribution. */
function requestHeaders(
  configured: Readonly<Record<string, string>> | undefined,
  options: GenerateOptions<string>,
  baseURL: string,
  prepare: PiAiAdapterOptions['prepareHeaders'],
): Record<string, string> {
  try {
    const initial = new Headers()
    // Profile aliases overwrite case-insensitively; the Headers constructor appends them.
    for (const [name, value] of Object.entries(configured ?? {})) initial.set(name, value)
    const request: PiAiRequestHeaderContext = Object.freeze({
      provider: options.provider,
      model: options.model,
      baseURL,
      ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
      ...options.purpose === undefined ? {} : { purpose: options.purpose },
    })
    const headers = prepare === undefined ? initial : prepare(request, initial)
    for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
    return Object.fromEntries(headers)
  } catch (error) {
    throw new LlmError(
      `pi-ai request header preparation failed for provider "${options.provider}": ${requestHeaderDiagnostic(error)}`,
      'REQUEST_HEADERS', { cause: error },
    )
  }
}

/** Header names this adapter owns on a sessionHeaders route; a profile may not set them. */
const ADAPTER_SESSION_HEADERS: ReadonlySet<string> = Object.freeze(new Set([
  CLAUDE_SESSION_HEADER,
  SESSION_NAME_HEADER,
  CLIENT_REQUEST_ID_HEADER,
].map(name => name.toLowerCase())))

/** Remove every header whose case-insensitive name is one of `owned`. */
function withoutHeaders(headers: Record<string, string>, owned: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !owned.has(name.toLowerCase())),
  )
}

/**
 * Remove adapter-owned session headers from deployment headers.
 *
 * Header names are case-insensitive, so a profile spelling
 * `x-claude-code-session-id` beside the adapter's `X-Claude-Code-Session-Id`
 * would leave two entries for one field; an HTTP client then sends one of them
 * or joins both, and the pool may bind the wrong session or read a stale ledger
 * id. The adapter's value therefore replaces the profile's under every casing.
 * @param headers - deployment headers after attribution collision removal.
 * @returns the headers without any adapter-owned session header.
 */
function withoutSessionHeaders(headers: Record<string, string>): Record<string, string> {
  return withoutHeaders(headers, ADAPTER_SESSION_HEADERS)
}

/** The request header whose value names the Anthropic betas a request declares. */
const ANTHROPIC_BETA_HEADER = 'anthropic-beta'

/**
 * Remove the worker-owned cache betas from a deployment `anthropic-beta` header.
 *
 * pi-ai derives a request's `betas` list from this header and the Anthropic SDK
 * also sends the header itself, so removing the cache betas from the payload
 * member alone leaves the profile's values on the wire whenever no non-cache
 * beta survives to replace the header. Every other beta keeps its relative
 * order; when none remain the header is removed rather than sent empty. Header
 * names are case-insensitive, so every spelling of the name is replaced by the
 * one remaining value.
 * @param headers - deployment headers after adapter-owned header removal.
 * @returns the headers without cache betas in the beta header.
 */
function withoutCacheBetaHeader(headers: Record<string, string>): Record<string, string> {
  const owned = new Set([ANTHROPIC_BETA_HEADER])
  const entries = Object.entries(headers).filter(([name]) => owned.has(name.toLowerCase()))
  const first = entries[0]
  if (first === undefined) return headers
  const betas = entries.flatMap(([, value]) => Array.from(value.matchAll(/[^,\s]+/gu), match => match[0]))
  const kept = betas.filter(beta => !isCacheBeta(beta))
  if (kept.length === betas.length) return headers
  const rest = withoutHeaders(headers, owned)
  const remaining = [...new Set(kept)]
  return remaining.length === 0 ? rest : { ...rest, [first[0]]: remaining.join(',') }
}

/**
 * pi-ai-backed multi-provider adapter. Each operation reads the current
 * profiles, so a configuration change reaches the next request without a
 * restart; model descriptors come from the collection those profiles built.
 */
export class PiAiAdapter extends LlmAdapter {
  private snapshot: PiAiSnapshot | undefined
  /** The logical request each session last attempted, for numbering attempts. */
  private readonly attempts = new Map<string, { readonly logicalId: string; readonly attempt: number }>()

  constructor(private readonly config: PiAiAdapterOptions) {
    super()
  }

  /**
   * Number one attempt within its logical request.
   *
   * A stream call that repeats the session's previous logical identity is
   * another attempt at that conversation position; anything else starts a new
   * logical request. The attempt's wire id may differ from the logical identity
   * (a deliberate retry adds its nonce), so counting stays keyed on the
   * position. The map is bounded, because it only serves diagnostics: eviction
   * restarts numbering, which is the only observable effect.
   * @param sessionId - the request's session id, when it has one.
   * @param logicalId - the request's base conversation-position identity.
   * @returns the 1-based attempt number.
   */
  private attemptOf(sessionId: string | undefined, logicalId: string): number {
    const key = sessionId ?? ''
    const previous = this.attempts.get(key)
    const attempt = previous?.logicalId === logicalId ? previous.attempt + 1 : 1
    // Re-insert so the longest-idle session is the first eviction candidate.
    this.attempts.delete(key)
    this.attempts.set(key, { logicalId, attempt })
    if (this.attempts.size > MAX_TRACKED_SESSIONS) {
      for (const oldest of this.attempts.keys()) {
        this.attempts.delete(oldest)
        break
      }
    }
    return attempt
  }

  /**
   * Derive one attempt's ledger identity.
   *
   * Only a route in `sessionHeaders` or `ledgerRoutes` calls this: derivation
   * hashes the request's conversation position, including every message without
   * a durable id, and no other route reads the result.
   * @param options - the assembled request.
   * @param model - the resolved model id.
   * @param sessionId - the request's session id, when it has one.
   * @returns the wire identity and attempt number for this attempt.
   */
  private ledgerOf(options: GenerateOptions, model: string, sessionId: string | undefined): AttemptLedger {
    const logicalId = logicalRequestId(options.provider, model, options)
    return {
      requestId: attemptRequestId(logicalId, options.attemptNonce),
      attempt: this.attemptOf(sessionId, logicalId),
    }
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    const snapshot = this.current()
    const selected = snapshot.models.getModel(provider, model)
    if (selected === undefined) return undefined
    if (!selected.input.includes('image')) {
      return { priceImages: images => images.map(({ attachment }) => ({ visualTokens: 0, text: textOnlyImageText(attachment) })) }
    }
    const budget = resolveImageRequestBudget(selected, this.profileOf(snapshot, provider))
    // pi-ai counts image occurrences independently of their encoded bytes.
    const visualTokens = estimateTextAndImageContentTokens([{ type: 'image', mimeType: 'image/png', data: '' }])
    return {
      priceImages: (images) => {
        const attachments = this.config.resolveAttachments?.()
        return images.map(({ attachment, offloaded }) => {
          const access = attachments === undefined ? undefined : this.config.resolveImageAccess?.(attachments, attachment)
          if (offloaded) return { visualTokens: 0, text: offloadedImageText(attachment, access) }
          const target = requestImageTarget(attachment, budget)
          return { visualTokens, text: requestImageHandleText(attachment, target, access) }
        })
      },
    }
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef) {
    const snapshot = this.current()
    const selected = this.modelOf(snapshot, provider, model)
    const profile = this.profileOf(snapshot, provider)
    return requestImageTarget(image, resolveImageRequestBudget(selected, profile))
  }

  /**
   * The snapshot for the current profiles. Resolution memoizes its result, so
   * an unchanged configuration is recognized by identity; a changed one gets a
   * brand-new collection, leaving any snapshot an operation already captured
   * untouched for as long as that operation holds it.
   */
  private current(): PiAiSnapshot {
    const profiles = this.config.profiles()
    if (this.snapshot?.profiles === profiles) return this.snapshot
    const models: MutableModels = createModels(this.config.auth)
    for (const profile of profiles.values()) {
      if (profile.piProvider !== undefined) models.setProvider(profile.piProvider)
    }
    this.snapshot = { profiles, models }
    return this.snapshot
  }

  /** The profile for one route within one snapshot, or the not-owned failure. */
  private profileOf(snapshot: PiAiSnapshot, provider: string): ResolvedPiAiProviderProfile {
    const profile = snapshot.profiles.get(provider)
    if (profile === undefined) {
      throw new LlmError(`pi-ai adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
    return profile
  }

  /** The configured descriptor for one exact route/model pair within one snapshot. */
  private modelOf(snapshot: PiAiSnapshot, provider: string, model: string): Model<Api> {
    const profile = this.profileOf(snapshot, provider)
    const failure = profile.modelErrors.get(model)
      ?? (profile.piProvider === undefined ? profile.catalogError : undefined)
    if (failure !== undefined) throw new LlmError(failure, 'INVALID_CONFIG')
    const resolved = snapshot.models.getModel(provider, model)
    if (resolved === undefined) {
      throw new LlmError(`pi-ai provider "${provider}" has no configured model "${model}"`, 'UNKNOWN_MODEL')
    }
    return resolved
  }

  override providerInfo(provider: string): LlmProviderInfo {
    // The configured name, not the route key: `displayName` exists so a
    // deployment can label a route, and a label only the configuration surface
    // reads would leave every selector showing the raw key.
    return { id: provider, name: this.current().profiles.get(provider)?.displayName ?? provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.current().profiles.get(provider)?.retryPolicy
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve().then(async () => {
      const snapshot = this.current()
      const profile = this.profileOf(snapshot, provider)
      try { await this.config.resolveApiKey(provider, profile) }
      catch (error) {
        // A route whose named key does not resolve cannot serve a request, so it offers no models until the key is stored.
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
        throw error
      }
      return snapshot.models.getModels(provider).map(model => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: [...model.input],
      }))
    })
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve().then(() => {
      const snapshot = this.current()
      return this.modelInfo(snapshot, provider, model)
    })
  }

  private modelInfo(snapshot: PiAiSnapshot, provider: string, model: string): LlmResolvedModelInfo {
    const profile = this.profileOf(snapshot, provider)
    const resolvedModel = this.modelOf(snapshot, provider, model)
    // The model's own default wins: it picks among the levels this model
    // offers, while the route-level level is the fallback for models that name
    // none. The seam materializes the described effort into requests that name
    // none. A configured level this model cannot take describes as no default,
    // so the request path still refuses it instead of running at `off`; with
    // nothing configured, pi-ai's own `off` is the level a request runs at.
    const configuredLevel = profile.defaultReasoning.get(model) ?? profile.reasoning
    const defaultLevel = configuredLevel === undefined
      ? impliedReasoningLevel(resolvedModel)
      : describableReasoningLevel(resolvedModel, configuredLevel)
    // Only a cap the deployment configured is a request default; the
    // catalog's `maxTokens` sizes the model and stops there.
    const configuredMaxTokens = profile.configuredMaxTokens.get(model)
    return {
      provider,
      id: model,
      name: resolvedModel.name,
      inputModalities: [...resolvedModel.input],
      context: { contextWindow: resolvedModel.contextWindow },
      ...configuredMaxTokens === undefined ? {} : { defaultMaxTokens: configuredMaxTokens },
      ...reasoningInfo(resolvedModel, defaultLevel),
      ...conversationUpdates(resolvedModel),
    }
  }

  override prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const snapshot = this.current()
    return Promise.resolve({
      model: this.modelInfo(snapshot, provider, model),
      stream: options => this.streamWithSnapshot(options, snapshot),
    })
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithSnapshot(options, this.current())
  }

  private async * streamWithSnapshot(
    options: GenerateOptions,
    snapshot: PiAiSnapshot,
  ): AsyncIterable<StreamChunk> {
    if (options.stop !== undefined) {
      throw new LlmError('llm-pi-ai does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    // One capture per stream call, taken before any await: the profile, the
    // model descriptor, and the collection all come from the same immutable
    // snapshot, and the credential freezes with them. A configuration change
    // mid-request builds a separate snapshot, so this request finishes under
    // the one it started with and the next call picks up the new one.
    const profile = this.profileOf(snapshot, options.provider)
    const model = this.modelOf(snapshot, options.provider, options.model)
    const diagnose = this.config.onRequestDiagnostic
    // pi-ai flattens the SDK error to its message and discards response
    // headers, so the request's single response is recorded here for the pool
    // classifier to read `Retry-After` from and for the response diagnostic.
    const providerError = new ProviderErrorCapture()
    /** The attempt's identity, absent while the request identity is still unresolved. */
    let identity: PiAiRequestIdentity | undefined
    /** Report the response that settled this attempt, with its identity fields. */
    const reportResponse = (failure?: LlmFailure, thrownCause?: string): void => {
      if (diagnose === undefined || identity === undefined) return
      const observed = providerError.readResponse()
      const status = failure?.status ?? observed?.status
      // pi-ai flattens a transport failure to its message text; the fetch
      // capture retains the original Error, so the diagnostic can still report
      // the cause chain of a request that never got a response.
      const transportError = providerError.readTransportError()
      const cause = thrownCause
        ?? (transportError === undefined ? undefined : errorChain(transportError))
      diagnose({
        kind: 'response',
        ...identity,
        ...status === undefined ? {} : { status },
        ...observed?.poolRequestId === undefined ? {} : { poolRequestId: observed.poolRequestId },
        ...observed?.wireParityUnavailable === undefined ? {} : { wireParityUnavailable: observed.wireParityUnavailable },
        ...failure === undefined ? {} : { code: failure.code, message: failure.message },
        ...cause === undefined ? {} : { cause },
      })
    }

    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    const streamIdleTimeoutMs = profile.streamIdleTimeoutMs
    using watchdog = idleWatchdog(upstream, streamIdleTimeoutMs, 'LLM_STREAM_IDLE_TIMEOUT')

    try {
      const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
      // The ledger identity is derived only where something reads it: a
      // session-header route sends it on the wire, and a route the durable log
      // covers records it. Deriving it hashes every message, so a route outside
      // both gates must not pay that cost.
      const sessionRoute = this.config.sessionHeaders?.has(options.provider) === true
      const ledger = sessionRoute || (diagnose !== undefined && this.config.ledgerRoutes?.(options.provider) === true)
        ? this.ledgerOf(options, model.id, sessionId)
        : undefined
      // The attempt number counts attempts of one conversation position, while
      // the wire id adds the loop's nonce so a deliberate retry is a distinct
      // ledger entry. Both come before any await, so a refused session id still
      // fails without resolving a credential or opening a request.
      if (diagnose !== undefined) {
        identity = Object.freeze({
          provider: options.provider,
          model: model.id,
          endpoint: model.baseUrl,
          ...sessionId === undefined ? {} : { sessionId },
          ...ledger === undefined ? {} : { clientRequestId: ledger.requestId, attempt: ledger.attempt },
          stream: true,
        })
        diagnose({ kind: 'request', ...identity })
      }
      // The session identity is adapter-owned: a refused session id fails here,
      // before the request opens, and outranks a static profile header of the
      // same name lower down.
      const sessionHeaders = sessionRoute && ledger !== undefined
        ? sessionIdentityHeaders(options.provider, sessionId, ledger.requestId, options.sessionName)
        : undefined
      const updates = conversationUpdates(model)
      // pi-ai collapses Anthropic tool updates without an initially active declaration.
      const tools = options.tools ?? []
      const needsPlaceholder = model.api === 'anthropic-messages' && updates.toolUpdate === 'in-history'
        && tools.every(tool => tool.deferLoading === true)
        && options.messages.some(message => message.role === 'developer'
          && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal'))
      const request = needsPlaceholder
        ? { ...options, tools: [ANTHROPIC_TOOL_UPDATE_PLACEHOLDER, ...tools] }
        : options
      // Wire parity is one decision for the whole request: the headers and the
      // body both read this value, so a request never declares a class, layout,
      // or boundary its payload does not send. A route that opted in but cannot
      // state this request's boundary keeps the profile's non-wire-parity body.
      // The route's cache intent decides only what the worker writes, so a
      // caching-disabled route still declares its class and layout.
      const ccWireParity = profile.ccWireParity === true && model.api === 'anthropic-messages'
        ? resolveCcWireParityRequest(request, profile.ccWireParityCache)
        : undefined
      // A cc3 request that falls back from wire parity still filters its
      // harness-describing sections, because no CC wire forwards them. The
      // parity branch reads the same filter through its own decisions.
      const cc3SystemText = ccWireParity === undefined
        && profile.cacheMarkerPolicy === 'cc3'
        && model.api === 'anthropic-messages'
        ? ccPromptSections(request)?.text
        : undefined
      // pi-ai derives a fine-grained tool-streaming beta from a model that
      // withholds the per-tool eager field; the pinned wire declares neither.
      const withholdsEagerToolStreaming = model.api === 'anthropic-messages'
        && model.compat !== undefined
        && 'supportsEagerToolInputStreaming' in model.compat
        && !model.compat.supportsEagerToolInputStreaming
      // The helper class is the one other request-level decision the payload
      // policy reads: it selects the `cc3` marker lifetime.
      const helper = isHelperRequest(request)
      // A cc3 request of any class that could not state a matching assembly, or
      // a parity helper with no matching assembly, drops the DSH-owned harness
      // paragraphs by exact text: a sectionless main/subagent body or a
      // compaction replay cannot leak them, and the cc3 body still prepends the
      // pinned identity line. Named section texts cover a versioned prompt whose
      // current assembly no longer joins to the replayed system.
      const sectionless = cc3SystemText === undefined
        && (ccWireParity === undefined
          ? profile.cacheMarkerPolicy === 'cc3'
          : helper && ccWireParity.systemText === undefined)
      const harnessTexts = sectionless ? ccHarnessSectionTexts(request) : undefined
      const reasoning = resolveReasoningLevel(
        model,
        options.reasoningEffort ?? profile.reasoning,
      )
      const apiKey = await this.config.resolveApiKey(options.provider, profile)
      const containsImage = options.messages.some(message => contentHasImage(message.content))
      if (containsImage && !model.input.includes('image')) {
        throw new LlmError(`pi-ai model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
      }
      const attachments = containsImage ? this.config.resolveAttachments?.() : undefined
      if (containsImage && attachments === undefined) {
        throw new LlmError('pi-ai image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const onReplayDegrade = (reason: string): void => {
        this.config.onReplayDegrade?.({ provider: options.provider, model: options.model, reason })
      }
      const prefixDigests: PrefixDigests = new Map()
      const converted = attachments === undefined
        ? toPiContext(request, undefined, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
        : await toPiContext({ ...request, signal: watchdog.signal }, {
          attachments,
          resolveImageAccess: ref => this.config.resolveImageAccess?.(attachments, ref),
          maxRequestImageBytes: profile.maxRequestImageBytes,
          maxRequestImages: profile.maxRequestImages,
          imageOffloadCountQuantum: profile.imageOffloadCountQuantum,
          requestImagePolicy: {
            ...resolveImageRequestBudget(model, profile),
            // The count-aware long-edge cap replaces the catalog's flat limit
            // for this route's unset dimension; an explicit
            // `requestImageMaxDimension` is the deployment's own bound and
            // wins, so coordinates and the wire request resolve one target.
            ...model.api === 'anthropic-messages' && profile.requestImageMaxDimension === undefined
              ? { maxDimension: (count: number) => count > 20 ? 2000 : 8000 }
              : {},
          },
        }, onReplayDegrade, updates.systemPromptUpdate === 'in-history', prefixDigests)
      // Profile headers are deployment-owned; attribution names are
      // Harness-owned and therefore win collisions. The session identity and the
      // wire-parity member headers are adapter-owned and replace a profile header
      // of the same name in any casing on every route, so one field never carries
      // two conflicting values, a non-wire-parity route cannot inject a partial
      // wire-parity header set, and wire parity never sends one either. A
      // wire-parity request also removes the worker-owned cache betas from a
      // deployment `anthropic-beta` header: pi-ai derives the payload's betas
      // list from that header and the Anthropic SDK sends the header itself, so
      // the payload-only removal would leave the profile's cache betas on the
      // wire whenever no non-cache beta remains to replace the header.
      const profileHeaders = requestHeaders(profile.headers, options, model.baseUrl, this.config.prepareHeaders)
      const ownedHeaders = withoutHeaders(profileHeaders, CC_WIRE_PARITY_OWNED_HEADERS)
      const deploymentHeaders = ccWireParity === undefined
        ? ownedHeaders
        : withoutCacheBetaHeader(ownedHeaders)
      const headers = {
        ...sessionHeaders === undefined ? deploymentHeaders : withoutSessionHeaders(deploymentHeaders),
        ...sessionHeaders,
        ...ccWireParity === undefined ? {} : ccWireParityHeaders(ccWireParity),
      }
      const declaresPayloadPolicy = profile.ccWireParity === true
        || profile.extendedCacheBeta === true
        || profile.cacheMarkerPolicy === 'cc3'
      const payloadPolicy = model.api === 'anthropic-messages' && declaresPayloadPolicy
      const payloadOptions = payloadPolicy
        ? {
          onPayload: (payload: unknown) => withAnthropicPayloadPolicy(
            payload, profile, ccWireParity, helper, cc3SystemText, harnessTexts, withholdsEagerToolStreaming,
          ),
        }
        : {}
      const manualThinking = model.reasoning && reasoning !== undefined && reasoning !== 'off'
        && (model as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking !== true
      const { context, digest } = bindThinkingToPrefix(converted, model.api, prefixDigests, manualThinking, (count) => {
        this.config.onThinkingOmitted?.({ provider: options.provider, model: options.model, count })
      })
      // The last response decides: pi-ai reports each one, and a call it
      // resends ends on the response to the request it sent last.
      let lastResponse: ProviderResponse | undefined
      const events = snapshot.models.streamSimple(model, context, {
        ...profileOptions(profile, reasoning, apiKey),
        ...payloadOptions,
        ...supportsFetchCapture(model.api) ? { fetch: providerError.fetch } : {},
        onResponse: (response) => { lastResponse = response },
        ...options.temperature === undefined ? {} : { temperature: options.temperature },
        ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
        signal: watchdog.signal,
        headers,
      })
      const iterator = toStreamChunks(
        events, model.contextWindow, options.signal, model.id, digest, () => lastResponse, providerError,
      )[Symbol.asyncIterator]()
      let exhausted = false
      try {
        while (true) {
          const result = await watchdog.next(iterator)
          if (result.done) {
            exhausted = true
            return
          }
          const chunk = result.value
          if (chunk.type === 'finish') {
            reportResponse(chunk.reason.kind === 'error' ? chunk.reason.failure : undefined)
          }
          yield chunk
        }
      } finally {
        if (!exhausted) {
          consumer.abort('pi-ai stream consumer stopped')
          // A demand the deadline abandoned can stay pending forever, and this
          // generator queues its return behind it; the abort above owns SDK termination.
          /* v8 ignore next -- the detached drain only rejects while unwinding an abandoned stream. */
          void iterator.return(undefined).catch(() => {})
        }
      }
    } catch (error: unknown) {
      if (timeoutOf(watchdog.signal, 'LLM_STREAM_IDLE_TIMEOUT') !== undefined) {
        const failure: LlmFailure = {
          message: `pi-ai stream idle timeout after ${streamIdleTimeoutMs}ms`,
          code: 'TIMEOUT',
        }
        reportResponse(failure, errorChain(error))
        throw LlmError.fromFailure(failure, { cause: error })
      }
      if (options.signal?.aborted) {
        throw new LlmError('pi-ai request aborted by caller', 'ABORTED', { cause: error })
      }
      reportResponse(
        error instanceof LlmError ? error.failure : undefined,
        errorChain(error),
      )
      throw error
    } finally {
      consumer.abort('pi-ai stream consumer stopped')
    }
  }
}
