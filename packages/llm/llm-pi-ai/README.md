---
description: "The pi-ai-backed multi-provider adapter for users and maintainers routing the harness LLM service through pi-ai catalogs and hand-declared gateways."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-pi-ai

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-llm-pi-ai` routes model requests to multiple pi-ai providers, OpenAI-compatible gateways, or self-hosted servers from one configuration. Installed pi-ai providers supply endpoint, protocol, and model-catalog defaults; custom routes can declare those values without code changes. Profiles and credentials are resolved for each request, so settings changes take effect on the next request without a restart. Supported providers can use stored OAuth or interactive-key sign-in with cross-process refresh locking. The package may start with no routes and activate when user settings add them.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when a composition routes model requests through pi-ai's provider catalogs or through gateways that pi-ai's installed catalog does not describe. The `providers` dictionary configures the routes of the row itself: each key is the provider route name a request selects with `GenerateOptions.provider`. A composition layer that adds a route without restating that dictionary writes a [provider row](#add-a-route-from-another-composition-layer) instead.

The adapter accepts the LLM service's [request-only user inputs](../llm/README.md#use-this-package) alongside durable history. User identity and attribution do not enter pi-ai content; assistant replay metadata and tool-call correlation remain attached to durable messages.

### When to choose it

Choose this adapter when the same composition serves several providers, when a route needs pi-ai's catalog defaults with a few fields corrected, or when a hand-declared gateway must be reached through its own endpoint and protocol. Choose `dsh-llm-deepseek` for the direct DeepSeek route when the deployment needs no other provider. Both adapters can be mounted together because their route names do not collide; registering a route another adapter already owns fails plugin loading.

### Configure provider routes

Each profile may set a `retryPolicy`; omission uses normal mode with five retries over the harness transient codes plus the pool codes this adapter classifies. A configured `retryableCodes` list is used exactly as written. `apiKeyEnv` is a credential reference resolved per request through the harness credential seam, so no secret enters the configuration file; a reference that resolves to nothing fails the request with `MISSING_CREDENTIAL`. Omitting it leaves the route configured-but-keyless, which for an installed catalog route defers to pi-ai's provider-native ambient discovery.

```yaml
- name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      openai:
        apiKeyEnv: OPENAI_API_KEY
        baseURL: https://proxy.example.com:8443
        reasoning: high
        requestImagePixelBudget: 4194304 # total pixels; 2048 by 2048 default
        requestImageMaxDimension: 3000  # override catalog width and height limits
        requestImageMaxBytes: 1048576   # hard per-image cap before allocation
        requestImageBudgetCount: 20     # fixed number of equal budget shares
        maxRequestImageBytes: 20971520   # accumulated base64 payload
        maxRequestImages: 50             # retained image occurrences
        imageOffloadCountQuantum: 10     # oldest images offloaded per count overflow
        retryPolicy:
          mode: normal
          maxRetries: 3
      anthropic:
        apiKeyEnv: ANTHROPIC_API_KEY
        models:
          - id: claude-sonnet-4-5
            contextWindow: 200000
      acme-gateway:
        displayName: Acme Gateway
        apiKeyEnv: ACME_GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.acme.example/v1
        compat:
          thinkingFormat: deepseek
        models:
          - id: acme-think
            name: Acme Think
            contextWindow: 262144
            reasoningEfforts:
              off:
              medium: medium
              high: high
            reasoning: medium
```

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | absent | Credential reference resolved per request; omission defers to pi-ai ambient discovery |
| `displayName` | provider name | Label shown by selector surfaces |
| `api` | catalog protocol | Wire protocol; only needed for routes the catalog does not supply |
| `baseURL` | catalog endpoint | Endpoint of every model on the route |
| `models` | installed catalog | Replaces the route's catalog wholesale; each entry defaults from the installed model |
| `modelOverrides` | none | Reshapes individual installed-catalog models without replacing the rest |
| `compat` | catalog detection | Wire-compatibility switches for unrecognized endpoints |
| `defaultContextWindow` | `1,000,000` | Capacity fallback for undescribed models |
| `defaultMaxTokens` | `128,000` | Output-cap fallback for undescribed models |
| `requestImagePixelBudget` | `4,194,304` | Total-pixel budget for each deterministic request image |
| `requestImageMaxDimension` | catalog width/height limits | Maximum width and height for each request image; an explicit value overrides both catalog limits |
| `requestImageMaxBytes` | catalog base64 cap converted to raw bytes; otherwise `1 MiB` | Hard per-image cap before allocation; an explicit value overrides the catalog cap |
| `requestImageBudgetCount` | `20` | Fixed divisor of the aggregate image budget; independent of retained image count |
| `maxRequestImageBytes` | `20 MiB` | Aggregate base64 image-payload bound; a request whose retained images exceed it fails with `IMAGE_OFFLOAD_REQUIRED` |
| `maxRequestImages` | `50` | Retained request-image count bound; a request whose retained images exceed it fails with `IMAGE_OFFLOAD_REQUIRED`. The default follows Azure OpenAI's 50-image limit; raise it on routes whose provider accepts more images |
| `imageOffloadCountQuantum` | `10`, capped at `maxRequestImages` | Oldest images offloaded per count overflow |
| `retryPolicy` | normal, 5 retries | Provider-owned retry policy executed by `dsh-llm-retry`; the default set adds the pool codes this adapter classifies |

Request images inherit the selected pi-ai model's `inputLimits.images.resize` width, height, and base64-byte cap. `requestImageMaxDimension` overrides both dimensions with one value; it cannot express unequal width and height overrides. `requestImageMaxBytes` overrides the per-image cap in raw encoded bytes. The effective hard limit is `min(3 × floor(maxRequestImageBytes / (4 × requestImageBudgetCount)), requestImageMaxBytes or catalog cap or 1 MiB)`, with the catalog cap converted using `3 × floor(catalogBytes / 4)`. Configuration must allow at least four aggregate base64 bytes per budget share. Defaults allocate 0.75 MiB per image, so 20 images at that limit use at most 20 MiB of base64 payload. Budget shares stay fixed as history grows; `maxRequestImages` separately controls retained occurrences. Missing catalog dimensions leave that axis uncapped, while total pixels remain governed by `requestImagePixelBudget`.

pi exposes no separate soft-byte target: the shared encoder's `imageTargetBytes` equals its effective `maxImageBytes`. After the quality ladder, images that still exceed the limit are resized and re-encoded until they fit; an impossible limit fails explicitly. Stored attachments stay unchanged. Image descriptors and screenshot coordinates use the final encoded dimensions. Increase `requestImageBudgetCount` for smaller per-image allocations, or decrease it for larger ones; the aggregate cap still applies to actual payloads.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-llm-pi-ai) is the exhaustive source for every accepted field and its JSDoc.

`sessionHeaders` names the provider routes whose requests must carry the Claude Code session identity a conversation-aware endpoint reads: `X-Claude-Code-Session-Id` from the request's own `sessionId`, unchanged; `x-cc-session-name` from the owning session's display name, percent-encoded into the field and omitted when the name is empty, too long, or carries nothing sendable; and one `x-client-request-id` per deliberate attempt, so a retry presents a fresh ledger id instead of the id the endpoint already closed, while repeated dispatches of one attempt keep theirs. On such a route those three names are adapter-owned: a profile `headers` entry spelled the same way in any casing is removed rather than sent beside the adapter value. The display name is sanitized to the pool's accepted display set before encoding: C0/DEL/C1 controls and U+2028/U+2029 are dropped, as are the bidi and zero-width formatting scalars (U+061C, U+200B–U+200F, U+202A–U+202E, U+2060–U+2064, U+2066–U+2069, U+FEFF); a name left blank by that removal, or whose trimmed form is the reserved placeholder `空闲` or `未知`, is not sent at all. The encoder then only percent-encodes the sanitized name — RFC 3986 unreserved characters stay literal — so none of the three refusal classes reaches the pool. Write one route name or a list of them; a route outside it sends none of these headers. The session id must be printable ASCII of 1 to 256 characters, the form such an endpoint accepts, so a request carrying any other value fails with `INVALID_REQUEST` before any network I/O. A name matching no configured route has no effect, because the route set may arrive from settings after this composition layer. This switch exists for shared-account pools that bind a conversation and its prompt identity by that header; it changes no other part of the provider request.

`requestLog` adds a durable NDJSON file for the same request diagnostics the logger records. With no configuration, routes named by `sessionHeaders` persist their records to `$DSH_HOME/logs/llm-pi-ai-requests.jsonl`; `enabled: true` persists every route, and `enabled: false` turns the file off entirely. Each line carries the timestamp, record kind, route, model, endpoint, session id, ledger id, attempt number, stream flag, and the response's status, pool request id, and failure code — never messages, request bodies, credentials, token counts, session titles, or provider failure text. The endpoint is reduced to its origin and path, so userinfo and query secrets never reach the file; the process logger remains the place to read a failure's message and cause chain except on the routes this sink retains, whose process lines are reduced the same way. `path` moves the file, `maxFileBytes` (default 16 MiB) sets the rotation point, and `maxFiles` (default 8) the number of retained files; rotation deletes the oldest file first and the retained set stays within 128 MiB. On POSIX, files and the directories this writer creates are owner-private (`0600` and `0700`), and an existing active file whose group or other bits are set is repaired to `0600` before the next append; a repair the process cannot perform refuses the write and is reported once. Windows exposes no POSIX mode bits, so there the writer inherits the file's ACL and cannot narrow an existing file. A failed write is reported once through the plugin logger and never delays or fails a request. Loader configuration is read when the plugin mounts, so a change takes effect at the next start.

Anthropic Messages routes additionally cap each image’s long edge at 8,000 pixels, or 2,000 when the complete request retains more than 20 image occurrences. User images, tool results, and repeated attachments all count; logged offloads do not. The route's `maxRequestImages` bounds the retained occurrences on that same request-wide basis. These protocol limits also constrain custom pixel budgets. Other protocols retain their own configured budgets, and switching routes derives fresh targets from the saved normalized attachments.

<a id="add-a-route-from-another-composition-layer"></a>
### Add a route from another composition layer

A patch that sets `providers` replaces the whole dictionary of the layers before it, so a layer that only adds a route writes a row of the provider plugin, `@deepseek-ai/dsh-llm-pi-ai/provider`. The row's config is the route key in `provider` and the profile fields of the table above beside it. A deployment's home patch adds its providers this way and leaves the dictionary in the profile patch, which the Models page writes, as it is.

```yaml
- insert:
    - id: llm-pi-ai-team-gateway
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: team-gateway
        displayName: Team Gateway
        apiKeyEnv: TEAM_GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.team.example/v1
        models:
          - id: team-large
```

The adapter row serves the routes of the provider rows together with its dictionary's. When several declarations name one route, the one that comes last in the composed entry list is in effect, and the dictionary takes the position of the adapter's row: a row that a home patch or a `--patch` overlay adds replaces the dictionary entry of the same route, and that entry serves again once the row is gone. A route key selects one profile, so a deployment whose provider must be offered beside a person's own provider of the same vendor gives its row a route key of its own and a `displayName`. Only a route key that names an installed pi-ai provider inherits that provider's endpoint, protocol, and models; a row under any other key declares `api`, `baseURL`, and `models`.

Settings gives each provider row a form of its own under the row's id, and the configuration editor refuses a write to a row that a home patch or an overlay adds. The Models page recognizes that form as a pi-ai profile: it lists the row's route beside the dictionary's routes, offers no deletion for it, and opens it as a pi-ai card with the config the row runs with. A key typed there is stored under the credential reference the row names.

### Sign in to a provider

A provider pi-ai ships a login for can be signed into through the harness authorization seam: the flow offers OAuth or an interactive key prompt (a key is typed into pi-ai's own login prompt, not into the settings form), and the resulting credential is stored in the harness credential store at `llm-pi-ai/<provider id>`. The stored sign-in authenticates its route beneath any `apiKeyEnv` override and refreshes itself under the store's cross-process lock; signing out deletes the stored record. A hand-declared route key outside the record grammar — a lowercase hyphenated identifier — cannot be signed into, because a record write for it refuses with `LlmError('UNSTORABLE_PROVIDER_ID')`; such a route authenticates through `apiKeyEnv` or ambient provider settings instead.

### Resolve the model catalog

A profile's `models` list replaces the route's installed catalog rather than extending it; each entry defaults its unset fields from the installed model of the same id, so narrowing a route to two models, correcting one capacity, or adding a model newer than the installed catalog are one-line edits. `modelOverrides` reshapes individual installed-catalog models without that cost — correct one model, keep the other thirty-seven — and is refused when set beside a `models` list, on a hand-declared route, or naming a model the catalog does not describe, because a silently unchanged model would be a typo someone hunts for later.

### Run with reasoning and wire compatibility

`reasoningEfforts` declares a model's selectable thinking levels: each key is a level selectors offer, its value the spelling dispatch sends on the wire, so `max: ultra` renames a level for a gateway with its own vocabulary. Omitting the field keeps the installed catalog entry's capability; `false` declares a non-reasoning model. `compat` switches reshape the request for endpoints pi-ai cannot recognize — which role carries the system prompt, which field caps output, how a thinking level travels — configurable per route and per model. A model neither the entry nor the installed catalog sizes takes the route's `defaultContextWindow` and `defaultMaxTokens` fallbacks.

Exact-model metadata lists `reasoning.efforts` from least to greatest selectable effort and reports a `defaultEffort` the seam materializes into a request that names none. A model entry's own `reasoning` supplies that default; it must be a level the model offers — one declared in `reasoningEfforts`, or, when that field is absent, one the installed catalog entry declares — and a non-reasoning model may not set it, so an impossible default is refused where it is written. A model naming none takes the route-level `reasoning` as its fallback. A configuration function can select from `reasoning.efforts` before `prepareCall()` validates the concrete effort. The adapter receives only the resolved controls. Selecting `off` does not guarantee disabled reasoning: a protocol that expresses it by omitting the reasoning field leaves the gateway's default in effect. Reasoning tokens at any selected level count toward the request's output cap.

For self-hosted Chat Completions endpoints, `thinkingTokenBudgetField` selects the reasoning-budget parameter, and `vllmPriority` sets an integer scheduler priority when the server enables priority scheduling. Template arguments accept `$var: thinking.budget`. `openai-responses` gateways can set `supportsMaxOutputTokens: false` to omit `max_output_tokens`; Azure and Codex transports ignore this shared compatibility field. These controls are opt-in; catalog-owned Anthropic effort and fallback capabilities are not configurable switches.

`cacheRetention` selects the prompt-cache markers a route's pi-ai provider places — `none`, `short`, or `long` with `ttl: "1h"` on each marker — and an unset value follows pi-ai's `PI_CACHE_RETENTION` default. `extendedCacheBeta: true` additionally appends `extended-cache-ttl-2025-04-11` to an Anthropic Messages request's `betas` list before the SDK serializes the header; it is never inferred from long retention, a `cc3` helper request never carries it, and a route whose models speak no Anthropic Messages protocol refuses the option. `cacheMarkerPolicy: cc3` instead takes over marker placement and the system prefix: the adapter removes every `cache_control` on `system`, `tools`, and `messages`, adds the pinned Claude Code 2.1.288 identity system block — `You are Claude Code, Anthropic's official CLI for Claude.` — and places exactly three markers: the identity block, the caller's filtered prompt block, and the last cacheable user content block. The harness-describing sections (`harness:source`, `app:web-surface`) are never forwarded, and `harness:identity` is replaced by the pinned line, on every request that states a matching section assembly; the caller's other sections are kept in assembly order. A request that states no matching assembly drops the exact DSH identity, source, and Web-surface paragraphs and removes a caller paragraph equal to the pinned line before prepending its own copy; arbitrary caller paragraphs stay untouched. A main or subagent request writes `{type: "ephemeral", ttl: "1h"}` on each slot; a helper request (`compaction`, `auxiliary`) keeps the API's default five-minute lifetime with `{type: "ephemeral"}`, carries no `ttl`, and declares no extended beta. No message before the last user turn is marked, no tool declaration is ever marked, and a request with no caller system prompt marks the identity and last-user slots. The policy also writes the pinned client's top-level field order — `model`, `messages`, `system`, `tools`, `tool_choice`, `metadata`, `max_tokens`, `thinking`, the remaining fields, then `stream` last — and an absent `metadata` gains an empty object in its canonical slot, so a pool's `metadata.user_id` splice keeps that position. `cc3` wins over the placement `cacheRetention` and `compat.supportsCacheControlOnTools` select, is refused on a route whose models speak no Anthropic Messages protocol, and does not declare the extended beta by itself. The adapter adds no `scope` field or scope beta. All of these settings are route-scoped, so a composition with several Anthropic routes states each route's retention, beta, and placement.

`ccWireParity` asks an Anthropic Messages route for the CC wire parity body and headers an endpoint accepts once the capability is proved, and `ccWireParityCache` (`main|off`, default `main`) selects the cache intent its `main` and `subagent` requests declare; resolution refuses the cache intent without `ccWireParity`, and refuses `ccWireParity` itself unless the plugin that probed the route supplies a capability proof whose endpoint shares the route's origin, so loader configuration can request the wire but never enable it. The adapter builds the system from `GenerateOptions.systemSections` — the pinned identity line, the reordered `stable` sections, and the session-specific remainder — and applies the pinned top-level field order plus the thinking-display and cache-beta rewrites — the cache-prefixed betas are removed from the request's `betas` list and from a deployment `anthropic-beta` header, whose non-cache betas stay and which is dropped when none remain — keeps the transport's `eager_input_streaming` flag when a model enables it (the pool route withholds it), removes pi-ai's derived fine-grained tool-streaming beta when the model withholds that field, and places no `cache_control` of its own. A request that states no class, or a main/subagent request without a real boundary, is sent on the route's ordinary wire; a helper (`compaction`, `auxiliary`) keeps the caller's non-harness system with layout `none` and no markers, which under-emits the billing, identity, and three five-minute markers a subscription helper sends because the worker's helper frame carries none of them. A helper whose request states no matching section assembly — and a `cc3` main or subagent request with none — drops the exact DSH identity, source, and Web-surface paragraphs by their owned texts, leaving every other caller paragraph untouched; the `cc3` body then prepends the pinned identity line once. The final text-only user message is expanded to a content-block array so the worker can place its marker; earlier text turns keep the bare-string form the pinned client sends. The class comes from `GenerateOptions.requestClass` (`main|compaction|auxiliary|subagent`), then `purpose`; the field is model-hidden and never reaches a provider body or log. The `x-cc-request-class`, `x-cc-system-layout`, and `x-cc-cache-intent` headers are adapter-owned on every route: a profile that spells one is refused at resolution, and the request construction also strips it. Both flags are refused on a route whose models speak no Anthropic Messages protocol. A `503` response carrying `x-cc-wire-parity-unavailable: 1` is recorded in the response diagnostic so a pool route can drop the capability and re-probe after its cooldown, and the marker alone forbids the automatic resend even when the body states no pool code, `origin`, or retry fact, so a refused wire-parity request is never retried on the default wire.

### Change configuration at runtime

Each operation captures the current `providers` Config reference. New or changed provider profiles are validated before form persistence; unchanged catalog failures remain editable. Route-set or retry-policy changes update registration atomically, preserving previous routes if another adapter owns a requested route. A provider row applies a changed profile field in place and validates the changed row before it is stored; a row whose route another adapter owns fails alone. After a configuration reload moves rows, the adapter re-evaluates which declaration of each route is in effect.

### Discover models from endpoints

The plugin answers "which models can this provider serve?" for a route a configuration surface is editing or drafting. A route the installed catalog ships is answered from that catalog with no network call, preserving its `input` array as discovery `inputModalities`; only a route the catalog does not describe is interrogated over the wire. `openai-completions` and `openai-responses` use `GET {baseURL}/models` with bearer auth, while `anthropic-messages` uses native `GET /v1/models?limit=1000` semantics with `x-api-key` and `anthropic-version`; its listing URL accepts the API root with or without a trailing `/v1` because gateway documentation publishes both spellings, and only that listing URL normalizes the segment, so model requests receive the configured `baseURL` unchanged. `google-generative-ai` uses `GET {baseURL}/models?pageSize=1000` with `x-goog-api-key`, because its `baseURL` already carries the API version, such as `/v1beta`. A named configured route supplies its stored credential and profile `headers` inside the Host, so deployment headers configured through `cordis.patch.yml` or Cordis config reach model discovery without becoming discovery-request or Models-page fields; a key typed into the form still wins over the stored credential. The parser accepts either the standard `data` array or an enriched `models` map, normalizing each candidate's id, display name, context window, and output-token cap; Anthropic's `max_input_tokens` and `max_tokens` feed the same capacity fields, a map key remains the request id even when its entry names a different canonical id, primitive-valued map properties are ignored, and a missing display name falls back to that request id. A Gemini reply is a `models` array instead: each `name` without its `models/` prefix becomes the request id, `displayName`, `inputTokenLimit`, and `outputTokenLimit` fill the same fields, and an entry whose `supportedGenerationMethods` omits `generateContent` is skipped. The reply is candidate metadata a surface may offer for adoption — nothing is stored, and `cordis.patch.yml` remains the only thing that decides what a route serves.

### Failures and recovery

A route pi-ai does not ship needs `api`, `baseURL`, and a non-empty `models` list; an unserviceable profile is refused where it is written, naming the route and model. Failures carry stable codes: a credential that cannot be used fails with `INVALID_CREDENTIAL` naming the route and reference, a route whose `apiKeyEnv` reference resolves to nothing fails with `MISSING_CREDENTIAL`, an unconfigured model fails with `UNKNOWN_MODEL`, and terminal provider failures distinguish `QUOTA` from transient `RATE_LIMIT`. `GenerateOptions.stop` is rejected with `UNSUPPORTED_OPTION` because pi-ai's common streaming UI cannot guarantee it across providers.

A shared-account pool that fronts several accounts answers inside the same Anthropic-style envelope with its own `cc_pool_*` code, `origin`, and retry facts. The adapter reads those fields instead of the HTTP status, so a pool refusal never becomes a Claude `RATE_LIMIT`: `POOL_CAPACITY`, `POOL_RATE_LIMITED`, and `POOL_NO_ACCOUNT` are retryable within the finite budget and honor the provider's `Retry-After`; `POOL_SESSION_BUSY` forbids an automatic resend because another turn holds the session; `POOL_REQUEST_CLOSED` asks for another attempt because the adapter stamps a fresh ledger id on it, so the resend is a new entry instead of a replay of the closed one. The pool's `terminal` marker refuses a replay of the same request id, not that fresh entry, so it does not veto the catalog's `retry_same` action while the envelope still calls the code retryable; a `retryable: false` answer forbids it whether or not `terminal` appears, and the marker remains authoritative for every other known or unrecognized failure. An unrecognized retryable pool code becomes `POOL_TRANSIENT`, and an unrecognized non-retryable one becomes `POOL_ERROR` with a forbidden resend. `error.status` supplies the HTTP status when neither the captured response nor the message prefix does. A readiness refusal carries neither pool field: the pool writes a body `pool_request_id` beside `retryable: false` and its lease's unverified egress path (`capability_not_ready`). Because the pool now echoes `pool_request_id` on every error body, including a native provider failure, that id alone does not identify the refusal; the lease detail does. The same pool markers carry a decision only on a native 5xx: a body naming its `pool_request_id` (or `origin: pool`) that states `retryable: false` forbids the resend instead of letting the text classifier retry it. A native 400/413 context-overflow body keeps the text classifier so compaction runs; a body without either marker keeps its original wording. The failure row displays the pool's own `error.message` after reducing it to one line bounded to 1,024 characters and rejecting markup, entities, and credential-like text, while keeping the pool's own `[redacted]` placeholders (`api_key=[redacted]`, `?token=[redacted]`) displayable; a missing or unsafe message uses a generic pool refusal naming the failure code. The generated catalog supplies machine semantics only, never display wording. A `claude` origin keeps the original classification and wording unless the pool itself withdrew the retry. Account selection, cooldown, and session binding remain the pool's responsibility.

Each request attempt is reported through the plugin logger as one structured record when it starts and one when it settles: route, model, endpoint URL, session id, this attempt's ledger id, the attempt number within its logical request, and response status, plus the pool's request id when the response echoes one and a failure's code. A deliberate retry advances the attempt number and sends a new ledger id. The ledger identity is derived only for a route that sends it as a session header or persists it; every other route's request path performs no message hashing, copying, or attempt bookkeeping, and its records carry no ledger id or attempt number. Routes named by `sessionHeaders` log at INFO, where a deployment's default sink retains them, and persist the same records to the request log; those lines reuse the durable record's endpoint reduction (origin and path only) and omit a failure's provider message and cause chain, because either can echo a credential or request content. Other routes stay at DEBUG, and a failure there still warns with the live provider message and the original error's cause chain, which pi-ai itself reduces to message text; the log can be explicitly enabled for them too. No record contains messages, request bodies, credentials, or token counts.

Config updates strictly validate changed providers. Initial loading retains stored catalog failures as editable provider diagnostics; unchanged failed providers do not block edits elsewhere. Serviceable models remain selectable, and unresolved models fail before network I/O. Repairing or deleting the offending configuration clears its diagnostic.

Changing `displayName`, `apiKeyEnv`, or `baseURL` without resolving the provider's model errors still rejects the save. For example, renaming an OpenRouter route whose model `111` needs an `api` cannot be saved on its own: repair or remove that model in the same editor draft, then save the complete provider configuration. Intermediate repairs remain in the draft until the whole provider validates; other providers can be saved independently.

Model discovery resolves each route’s credential configuration. A missing required credential yields an empty catalog; other resolution errors propagate. Routes with native authentication or no required key retain their configured catalog. This check does not probe the inference endpoint.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the adapter; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The adapter is built on immutable snapshots and per-operation resolution. Each operation captures a whole snapshot — the profiles plus a `createModels()` collection holding the `Provider` each route built — before its first `await`, and a configuration change builds a new collection rather than mutating the one in use, so a request that started under one configuration never finishes under another. A route's own credential reference resolves through the harness seam and rides as the request's `apiKey` option, which pi-ai treats as the highest-priority auth override — that is what keeps the fail-loud reference semantics. Everything that override does not cover reaches pi-ai through the collection's own auth: the credential store holds the records a login wrote and a refresh rotates (addressed as `llm-pi-ai/<provider id>`), and the auth context answers the ambient questions a provider asks while resolving. Both are stable across snapshots, so a configuration change rebuilds the collection without forgetting who is signed in. Runtime imports use pi-ai's provider, API, and utility entry points; `src/models.ts` supplies the small model-helper subset this adapter needs without evaluating pi-ai's aggregate entry point.

Initial prompt text and active tools use pi-ai's `Context.systemPrompt` and `Context.tools`; later system and tool updates remain in `Context.messages`. pi-ai normalizes these fields and applies the selected protocol's serialization rules. User and tool text blocks remain separate for pi-ai to serialize. System text, including developer updates, is joined with blank lines before delegation because pi-ai otherwise joins separate system blocks with single newlines. The initial prompt and system-reminder fallback use the same separator. Empty text blocks are omitted. System text blocks are trimmed first, so whitespace-only blocks are omitted too; user and tool text keeps its whitespace.

<a id="request-headers"></a>
### Request headers

Plugins can contribute model-hidden transport metadata through the synchronous `llm-pi-ai/request-headers` waterfall. Each inference call supplies immutable routing metadata (`PiAiRequestHeaderContext`) and a fresh `Headers` copy of its profile headers; when configured names differ only in capitalization, the last entry wins. The endpoint belongs to the prepared model, so concurrent calls and configuration changes cannot exchange header state. Listeners edit that copy, call `next()`, and release their references on return; `ctx.on()` removes their registration when the owning plugin unloads. Harness attribution is applied after all contributors, and pi-ai receives a detached header record.

This event covers inference calls with or without a Session id, including auxiliary calls, but excludes model discovery. A contributor exception or invalid HTTP header fails the call with `REQUEST_HEADERS` before inference dispatch; no partially prepared request is sent. The failure identifies the provider and includes the contributor's top-level error message, which must exclude credentials and header values. Native header validation can echo values in a `TypeError`, so TypeError details and non-Error throws receive safe guidance instead; nested causes remain attached to the thrown error but are not copied into the public failure. Contributions do not change messages, tool schemas, or the Session log. Direct `PiAiAdapter` consumers can supply the equivalent `prepareHeaders` callback.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Config snapshots, directory and route registration |
| [`src/auth.ts`](src/auth.ts) | The credential store and ambient auth context over the harness credential plane |
| [`src/login.ts`](src/login.ts) | Authorization flows for the installed providers that ship a login |
| [`src/registry.ts`](src/registry.ts) | `ctx.piAiProviders`: the routes that provider rows add, ordered by the composed entry list |
| [`src/provider-row.ts`](src/provider-row.ts) | The provider row plugin, exported as `@deepseek-ai/dsh-llm-pi-ai/provider` |
| [`src/config.ts`](src/config.ts) | Profile schema, resolution, and serviceability checks |
| [`src/catalog.ts`](src/catalog.ts) | Installed-catalog integration and drift gates |
| [`src/provider-data.ts`](src/provider-data.ts) | Generated authentication and endpoint metadata for configuration surfaces |
| [`src/models.ts`](src/models.ts) | Model collections, static providers, and reasoning levels over narrow pi-ai entry points |
| [`src/provider.ts`](src/provider.ts) | The supported-protocol table and provider construction |
| [`src/context.ts`](src/context.ts) | Harness-to-pi-ai context conversion, image handling, replay restore |
| [`src/stream.ts`](src/stream.ts) | pi-ai event conversion into harness `StreamChunk` values |
| [`src/replay.ts`](src/replay.ts) | Versioned `ReplayEnvelope` storage and validation |
| [`src/request-log.ts`](src/request-log.ts) | Durable NDJSON request diagnostics with size rotation |
| [`src/prefix-binding.ts`](src/prefix-binding.ts) | Anthropic thinking omission after a request-prefix change |
| [`src/image-policy.ts`](src/image-policy.ts) | Per-model image resize limits resolved against the route overrides |
| [`src/discovery.ts`](src/discovery.ts) | Endpoint interrogation for configuration surfaces |
| [`src/reuse.ts`](src/reuse.ts) | Fixed-route reuse surface for another provider plugin: strict profile resolution, auth injection, request-log sink, and diagnostic callbacks |

### Reuse surface

`src/reuse.ts` exports the generic pieces another provider plugin needs to mount a fixed route set over this transport: `resolvePiAiProfiles` for strict one-shot resolution, `piAiAuthFrom` for the credential-store and ambient-auth pair a `Models` collection requires, `createPiAiRequestLog` for the durable sink, and `piAiDiagnosticHooks` for the request/response log records. None of them reads a settings namespace, registers a route, or offers discovery; the mounting plugin owns those decisions. The mac-pool plugin is the first consumer.

### Registration and directory

The plugin declares every installed catalog provider it can authenticate in the configurable-provider directory, joined with every route the current profiles declare, so configuration surfaces can offer the full catalog before any route exists. A catalog provider whose catalog lists models but no chat model, such as one of classifier models alone, is left out and gets no sign-in flow, because this adapter dispatches chat requests only. Each entry carries `declared` — whether pi-ai ships nothing under that key — because only the adapter can distinguish a hand-declared route from a narrowed catalog route. A catalog entry carries `defaultBaseURL` for a fixed provider endpoint or a fixed endpoint shared by all its models, `baseURLEnv` for endpoint configuration variables, and `nativeAuth` for authentication variables and OAuth availability. Different model endpoints and unresolved URL templates are not presented as one fixed default. Route registration is atomic: a candidate set that collides with another adapter leaves the previous routes serving. A bare mount with zero routes is the dormant posture: nothing registers until the Config or a provider row supplies a profile, and routes drop when both are empty. The directory addresses a route that a provider row serves by that row, whose whole config section is the profile, and every other route by its entry of the `providers` dictionary.

<a id="generated-provider-metadata"></a>
### Generated provider metadata

[`scripts/gen-provider-data.ts`](scripts/gen-provider-data.ts) owns [`src/provider-data.generated.ts`](src/provider-data.generated.ts). It uses public resolvers with synthetic `AuthContext` answers to discover environment reads across empty, individual and suffix configurations. Resolver failures use `findEnvKeys` through the temporary compatibility entry. All current authentication variables come from resolvers; no authentication supplement is needed. The generator reports fallback use and fails if fallback metadata is missing. It does not read real credentials, start a login flow, or send a model request. Probing covers the installed resolvers; it does not prove all possible value-dependent branches.

Endpoint data comes from the public provider/model catalog and uppercase URL placeholders. Azure, Vertex and Bedrock need small supplements for variables read outside the auth context. Runtime directory reads execute no probes. The dependency range remains unchanged. A provider added by a newer consumer installation has no generated authentication hints until regeneration. For an existing provider, changed environment names and endpoints also remain at the generated snapshot until regeneration. Environment hints check only the listed credential references; they do not inspect provider-managed files such as AWS profiles or Google application-default credentials.

After updating pi-ai or changing the generator, install the updated locked dependencies, then run these commands from the repository root:

```sh
pnpm run gen-provider-data
pnpm run verify-provider-data
git add packages/llm/llm-pi-ai/src/provider-data.generated.ts
```

Review the generated diff and stage the dependency or generator changes with it. Do not edit the generated file by hand. Generation errors must be resolved before committing.

The `pre-commit` hook runs `node_modules/.bin/tsx packages/llm/llm-pi-ai/scripts/gen-provider-data.ts --check --cached` when `pnpm-lock.yaml`, this package's `package.json`, the generator, or the generated file is staged. It compares the staged generated file with expected data computed from the installed dependency and current generator. It does not rewrite files or stage them. Updating only the working file is insufficient; stage the generated file too. If the check reports stale metadata, rerun the commands above before retrying the commit. CI runs `pnpm run verify-provider-data` against the checkout and installed lockfile dependencies even when the local hook was not triggered.

### Replay and vocabulary

Successful assistant responses store a versioned, lossless-JSON replay state beside the provider and model that produced them — response-level facts plus one per-block entry per streamed block. At request time, `LlmRuntime` passes replay state only when the same adapter instance owns both routes; the adapter validates it and restores native response ids, provider signatures, and optional `providerThinkingLevel` effort metadata, keeping absent effort metadata absent. Replay validates the requested model identity against the assistant source and uses it to retain same-model signatures; provider-reported response models remain diagnostic metadata. Absent or unusable replay state degrades to provider-neutral content while preserving the assistant source’s required provider and model. pi-ai tool-call arguments are parsed objects, so the adapter parses input and re-stringifies output to the harness raw-JSON convention; pi-ai in-stream error events map to terminal `finish` chunks. Protocol conversion operates on request-local copies. Switching from A to B and back to A preserves the stored content, including empty text blocks, tool ids, original block order, and native replay metadata; requests to a different provider, API, or model omit unsupported signatures and reasoning blocks. Degraded replay without native metadata also omits reasoning. Valid native replay retains the stored reasoning when the original model resumes.

Anthropic can bind each signed thinking block to the request prefix it was generated under: system prompt, tools, and earlier messages. Accounts and requests that enforce this check reject a request that replays a stale block. Anthropic Messages responses therefore record a SHA-256 digest of their request context as `prefixDigest`. A later Anthropic Messages request recomputes the digest of the reconstructed prefix before each replayed response and omits that response's signed and redacted thinking when the digests differ, as after compaction, tool-result pruning, image offload, or a system-prompt or tool change. Replay state without `prefixDigest`, written before this check existed, is treated the same way, which repairs conversations that already fail. Text, tool calls, and unsigned thinking remain; a response that held only signed thinking is no longer sent. Omitted thinking stays omitted on later requests. Manual thinking requires the final assistant turn of a tool round to start with a thinking block, so when a request enables thinking and the model's compat does not set `forceAdaptiveThinking`, the assistant message whose tool round the request continues with tool results keeps its thinking.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the service contract to the twin adapter and the shared types.

- [dsh-llm service](../llm/README.md) — the provider-neutral service this adapter registers on.
- [llm-deepseek adapter](../llm-deepseek/README.md) — the direct DeepSeek twin for the `deepseek-official` route.
- [LLM streaming subsystem](../../../docs/subsystems/llm-streaming.md) — the `StreamChunk` protocol and adapter contract.
- [llm-retry](../llm-retry/README.md) — the retry executor that applies each profile's `retryPolicy`.
- [Twin LLM adapters](../../../.agents/notes/implemented/architecture/2026-06-13-twin-llm-adapters.md) — why the DeepSeek route ships two structurally different adapters.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-llm-pi-ai) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Provider request through pi-ai

#### What the model sees

The selected catalog model receives system-message text, conversation history, tools, and supported sampling fields. The adapter preserves later system messages in history order when the catalog model declares `supportsMidConvoSystemMessages`. Otherwise, it converts each non-empty later system message to a user message wrapped in `<system-reminder>` before passing it to pi-ai. The wrapper does not grant system-role priority. One-shot `GenerateOptions.system` precedes the initial history prompt. Repeated system messages remain repeated; empty system messages are skipped without discarding earlier text. Tool-update capabilities select the shared historical declaration projection; pi-ai receives initially active tools and grouped developer updates carrying additions and supported removals. When every projected declaration of an Anthropic request with tool updates is deferred, the initially active tools are one placeholder, `DeferredToolPlaceholder`, whose description tells the model never to call it; a call reaches the ordinary unknown-tool result. Anthropic receives later tool definitions inline in the update message. Replay preserves tool-call namespaces for dynamically loaded Responses tools. Each retained image is preceded by text naming its complete attachment id and actual request dimensions. When the current execution filesystem maps the attachment provider's host object, the text also carries a read-only normalized-object path and warns that normalization or request projection may have resized or re-encoded the upload. Each occurrence selected by a logged image-offload decision keeps its own identity and currently resolved access in replacement text, and its normalized attachment is not read or transformed. When the retained occurrences still exceed the route's `maxRequestImages`, or their exact base64 payload exceeds its `maxRequestImageBytes`, the call fails with `IMAGE_OFFLOAD_REQUIRED` so `dsh-compaction-image-offload` records the selected occurrences in an `image/offload` event and retries the step. The default allocation limits each encoded image to 0.75 MiB, allowing 20 such images within the 20 MiB aggregate base64 budget. Smaller images can retain more occurrences, subject to the count limit. Provider-native replay metadata is restored only when the adapter validates it for the historical content. On Anthropic Messages routes, a replayed response whose request prefix changed since generation, for example through compaction, loses its thinking blocks; its text and tool calls remain. `imageRequestTarget(provider, model, image)` exposes the maximum dimensions and byte limits to screenshot consumers; `readImageRequest` returns the actual encoded dimensions after enforcing the byte limit.

#### Token effect

Provider tokenization governs exact input. Retained images add the stable attachment and coordinate descriptor; the offload placeholder replaces an omitted image's visual tokens. Replay metadata may let a native API reuse provider-side state.

#### KV Cache effect

Later system messages supplied to the adapter stay out of the initial prompt, preserving the preceding request prefix. This does not change the agent loop’s prompt admission, which consolidates updates on routes without native system-update support. Conversion preserves logical request order, while image handles and offload placeholders add model-visible text. A changed execution-world path rewrites a historical handle and can prevent reuse from that image even when attachment identity and request bytes stay stable. Changing adapter instance, provider, model, or another upstream token has the same suffix effect. Omitting stale Anthropic thinking follows a prefix change that already ended reuse at the changed message. The first request that omits thinking recorded without a digest ends reuse at the first such message once. An offload decision turns an earlier image into placeholder text, so reuse ends at that message; the omission never reverts, so the prefix stays stable until the next decision. Changing configured byte budgets can resize historical request images and end prefix reuse; merely adding an image does not change the per-image allocation. A count overflow offloads `imageOffloadCountQuantum` images at once, so a saturated route ends reuse at the oldest retained image once per that many new images.

### Provider response

#### What the model sees

pi-ai events become harness reasoning, text, tool-call, usage, and finish chunks. The adapter passes parsed tool arguments to the harness as raw JSON strings. If pi-ai reports invalid completed arguments, the attempt fails with `INVALID_TOOL_ARGUMENTS` before tool dispatch and publishes no successful replay state. The default normal retry policy retries this code; an explicit `retryableCodes` list still controls recovery.

#### Token effect

Generated content affects later inputs only after the loop records it. pi-ai folds reasoning tokens into output usage when the provider does not report them separately, and preserves its exact `totalTokens` value unchanged.

#### KV Cache effect

Recorded response content appends to the next request and does not invalidate its earlier reusable prefix. Unrecorded transport metadata and usage accounting do not affect cache identity.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define where the adapter stops and future work begins. They are current package constraints, not a general pi-ai comparison or a task backlog.

- **`maxRequestImageBytes` counts base64 image payload only** — text, tools, descriptors, and JSON structure ride outside the bound, so it must sit below the gateway's request-body cap with headroom.
- **The byte bound has no removal quantum** — at `maxRequestImageBytes`, every new image offloads the minimum oldest prefix, so prompt-cache reuse restarts from that point on each image-adding request.
- **A sign-in lives only in the process that started it** — an authorization attempt is not durable, so reloading the page mid-login abandons it and the human starts over. Signing out is `deleteRecord` on the stored record, which forgets it locally without telling the issuer.
- **OpenAI offers no ChatGPT sign-in** — pi-ai's Sign in with ChatGPT identifies the installation to OpenAI with a stable UUID the app supplies, and the harness keeps no installation ID meant for a third-party account sign-in; the `openai` route signs in with an API key.
- **Provider-native discovery answers through this plugin's ambient context** — a route naming no credential defers to the catalog provider's own resolution, which asks for environment values (`AZURE_OPENAI_API_KEY`, `AWS_PROFILE`, and each provider's own set) and for local credential files. Both questions are answered here: the credential seam is consulted before the process environment, and file existence is checked against the host process's filesystem with `~` expanded. What it cannot do is *read* a credential file's contents — a provider that parses `~/.aws/credentials` itself does so directly, outside the seam.
- **Reset restores inherited configuration** — resetting a route supplied by a lower profile layer restores that route.
- **The request log is best-effort durability** — records are queued and appended without an `fsync`, so a crash can lose lines the process had accepted. Two processes writing one path do not coordinate rotation, and the log protects confidentiality (owner-private, content-free records) rather than exactly-once delivery.
- **Complete Config replacement can remove inherited dictionary entries** — a field reset instead restores its inherited value.
- **A `providers` dictionary that cannot start stops provider rows too** — the adapter row provides the registry that provider rows register with, so when an entry of the dictionary fails resolution the adapter row fails, every provider row waits for it, and no pi-ai route serves until the dictionary is repaired. A provider row that cannot start fails alone.
- **A provider row under its own route key inherits no installed catalog** — only a route key that names an installed pi-ai provider takes that provider's endpoint, protocol, and models. A row under another key declares `api`, `baseURL`, and `models`, and a model it lists by id alone gets the route's default capacities and text input.
- **One route key serves one profile** — when the dictionary and a provider row name one route, the declaration placed last serves it and the other serves nothing while that one runs; nothing reports the overlap.
- **Rows that move without restarting are re-evaluated only after a profile reconciliation** — the adapter re-reads the places of the provider rows on `app-boot/config-reload`. A composition that reorders running rows by another means keeps serving the previous choice for a shared route until a provider row registers, changes, or is withdrawn.
- **The Models page does not tell a deployment's provider row from a person's own provider** — apart from the missing delete control the two cards look alike, and a changed field of a row that a home patch or an overlay adds is refused by the configuration editor only when it is saved. A typed key is stored, because it is a credential and not a field of the row.
- **`headers` can carry a credential the redactor never sees** — profile resolution rejects names and values Fetch cannot represent, but the dict remains plain strings; store credentials as `apiKeyEnv` references.
- **Discovery does not change configured models** — adopt discovery results explicitly into the route configuration.
- **Anthropic and Gemini discovery read at most 1,000 models** — the request uses the API's maximum page size but does not traverse `has_more` or `nextPageToken`; entries beyond the first page must be added by hand.
- **Uncataloged models need an unambiguous protocol** — catalog routes preserve each model's protocol, including both Azure APIs under `azure`. A model absent from a mixed-protocol catalog needs an explicit route-level `api`, which overrides every model on the route and must be one of the supported custom protocols. For Azure deployment names, keep the catalog model ID and set `AZURE_OPENAI_DEPLOYMENT_NAME_MAP`.
- **A modality declaration is not verified** — a model declaring `image` its gateway does not serve is refused by the provider after prompt admission. The durable image remains in history and the same misdeclared model can fail again; switching to a text-only model remains possible because the shared LLM runtime projects image references into stable text for that request.
- **An unauthenticated route depends on its protocol** — a route naming no credential resolves as configured-but-keyless, but pi-ai's OpenAI-compatible implementation still requires an API key or an `Authorization` header, so a keyless local server needs a placeholder credential referenced by `apiKeyEnv` or an `Authorization` entry in `headers`. pi-ai's Gemini implementation refuses a request without an API key, so a `google-generative-ai` route always needs `apiKeyEnv`, whose value it sends as `x-goog-api-key`.
- **Gemini accepts four reasoning levels** — on `google-generative-ai`, pi-ai's Gemini implementation sends only `minimal`, `low`, `medium`, or `high`, compared without case, and fails a request whose `reasoningEfforts` value names anything else; the [Models page](../../client/ui-settings-models/README.md) offers only these levels for a route whose `api` names this protocol. A request without a level, including `off`, sends pi-ai's disabled-thinking configuration, which models that cannot disable thinking, such as Gemini 2.5 Pro, may reject.
- **`GenerateOptions.stop` is unsupported** — pi-ai's common stream options cannot guarantee stop-sequence behavior across providers.
- **Conversation update support comes only from the installed pi-ai catalog** — native system and tool updates require the catalog model’s mid-conversation compat flags, which profiles cannot set. Hand-declared routes and unflagged models receive later system text as user-role reminders and the complete current tool list at the start of each request.
- **Images are accepted only in user and tool-result messages** — images in system, developer, or assistant history fail with `UNSUPPORTED_CONTENT` on both conversion paths.
- **Provider HTTP status is not exposed by pi-ai** — an error event carries only text. The adapter captures the failed response's status and `Retry-After` through the request-level fetch replacement on `anthropic-messages`, `openai-completions`, and `openai-responses`; other protocols (Google rejects a custom fetch outright) keep the text classification from the message. When a message leads with a 4xx or 5xx status, as Anthropic and OpenAI SDK errors do, the status rules read only that status; other formats, such as `Mistral API error (<status>): <body>`, still match a status quoted anywhere in the message, and the quota, rate-limit, and invalid-request wording rules read the whole message, so a gateway 5xx that relays an upstream `insufficient_quota` or `invalid_request_error` becomes a non-retryable `QUOTA` or `INVALID_REQUEST` failure.
- **Retry policy is provider-owned, not an SDK retry** — pi-ai SDK retries stay disabled so durable agent steps and `llm/retry` events own every visible attempt, and direct `ctx.llm.stream()` calls remain single-attempt.
- **Streamed JSON tool-call arguments avoid per-delta reparsing** — the installed pi-ai carries [`patches/@earendil-works__pi-ai@1.3.0.patch`](../../../patches/@earendil-works__pi-ai@1.3.0.patch), which removes the per-delta re-parse of the whole accumulated argument JSON in every stream adapter (upstream [earendil-works/pi#9265](https://github.com/earendil-works/pi/issues/9265)); unpatched, a multi-megabyte argument stream costs O(n²) CPU on the event loop and stalls every session in the process. Completion events supply parsed arguments; Responses may parse at both argument completion and output-item completion. This adapter reads only delta strings and finalized arguments. Re-apply or retire the patch on every pi-ai upgrade.
- **Stale Anthropic thinking is omitted even where the endpoint would accept it** — prefix checks depend on the model, the account, and the request, which the adapter cannot observe, so every prefix change and every replay state without `prefixDigest` costs the model that reasoning, and Anthropic regenerates it as output tokens. The digest covers the pi-ai context objects, not the wire body: switching authentication or wire-changing compat settings mid-conversation is not detected, a pi-ai upgrade that changes Anthropic message serialization requires a new `DIGEST_SEED` in [`src/prefix-binding.ts`](src/prefix-binding.ts), and any change to how this package builds those objects drops recorded thinking once.
- **A manual-thinking tool round that spans a prefix change can still be rejected** — its open assistant message must keep its stale thinking to satisfy manual thinking, so an endpoint that enforces the prefix check rejects each request until a user message ends the round. Models that enforce the check use adaptive thinking in the installed catalog.
- **Gemini tool-call thought signatures are patched into Chat Completions** — the same patch reads `tool_calls[].extra_content.google.thought_signature` from a streamed OpenAI-compatible response into the tool call's replay signature and sends it back as `extra_content` when the same model resumes (upstream [earendil-works/pi#10157](https://github.com/earendil-works/pi/issues/10157)); unpatched, Gemini rejects the next step of a tool-calling turn with HTTP 400. Encrypted OpenRouter reasoning details keep their `reasoning_details` replay.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: undecided directions and notes for maintainers. Shipped behavior and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

- The offered protocol set is deliberately narrower than pi-ai's full API set: Bedrock, Vertex, Azure, and Codex authenticate through flows a profile cannot completely describe with a key, an endpoint, and headers; catalog routes still reach them through their own provider, and only an explicit override is refused. Codex is sign-in-able through the authorization flow's OAuth grant.
- The `compat` switch set is pinned to pi-ai's compat types by drift gates; an upstream upgrade that adds a field, gives a further protocol a compat type, or widens a value union fails the build until someone classifies it.

</details>
