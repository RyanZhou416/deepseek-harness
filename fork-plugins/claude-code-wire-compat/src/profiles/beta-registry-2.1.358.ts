// SPDX-License-Identifier: GPL-3.0-or-later

/*
 * Genuine-client beta registry as of 2.1.358, extracted from `fn_2014`
 * (RVA `0x2fea94..0x30026a`) of the official win32-x64 Bun AOT binary.
 *
 * Key order matches `fn_2014` verbatim (59 entries: 53 dated beta headers,
 * 3 headerless gates with `header: null` including GA `mid_conversation_system`,
 * and 3 internal latch markers). `PROMPT_CACHING_EVICT` and `CACHE_KEEPALIVE`
 * were removed in 2.1.358.
 */

interface BetaRegistryEntry {
  readonly featureKey: string;
  readonly header: string | null;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze(Reflect.get(value, key));
    }
    Object.freeze(value);
  }
  return value;
}

export const BETA_REGISTRY_2_1_358 = deepFreeze({
  CLAUDE_CODE: { featureKey: "claude_code", header: "claude-code-20250219" },
  OAUTH_AUTH: { featureKey: "oauth_auth", header: "oauth-2025-04-20" },
  INTERLEAVED_THINKING: { featureKey: "interleaved_thinking", header: "interleaved-thinking-2025-05-14" },
  LONG_CONTEXT: { featureKey: "long_context", header: "context-1m-2025-08-07" },
  CONTEXT_MANAGEMENT: { featureKey: "context_management", header: "context-management-2025-06-27" },
  STRUCTURED_OUTPUTS: { featureKey: "structured_outputs", header: "structured-outputs-2025-12-15" },
  WEB_SEARCH: { featureKey: "web_search", header: "web-search-2025-03-05" },
  WEB_SEARCH_RESULTS_ONLY: { featureKey: "web_search_results_only", header: "web-search-results-only-2026-11-15" },
  ADVANCED_TOOL_USE: { featureKey: "tool_search", header: "advanced-tool-use-2025-11-20" },
  TOOL_SEARCH: { featureKey: "tool_search", header: "tool-search-tool-2025-10-19" },
  EFFORT: { featureKey: "effort", header: "effort-2025-11-24" },
  TASK_BUDGETS: { featureKey: "task_budgets", header: "task-budgets-2026-03-13" },
  PROMPT_CACHING_SCOPE: { featureKey: "prompt_caching_scope", header: "prompt-caching-scope-2026-01-05" },
  EXTENDED_CACHE_TTL: { featureKey: "extended_cache_ttl", header: "extended-cache-ttl-2025-04-11" },
  SPEED: { featureKey: "speed", header: "fast-mode-2026-02-01" },
  REDACT_THINKING: { featureKey: "redact_thinking", header: "redact-thinking-2026-02-12" },
  THINKING_RESUMPTION: { featureKey: "thinking_resumption", header: "thinking-resumption-2026-07-17" },
  RESUMPTION: { featureKey: "resumption", header: "resumption-2026-10-08" },
  THINKING_TOKEN_COUNT: { featureKey: "thinking_token_count", header: "thinking-token-count-2026-05-13" },
  AFK_MODE: { featureKey: "afk_mode", header: "afk-mode-2026-01-31" },
  ADVISOR_TOOL: { featureKey: "advisor_tool", header: "advisor-tool-2026-03-01" },
  CACHE_DIAGNOSIS: { featureKey: "cache_diagnosis", header: "cache-diagnosis-2026-04-07" },
  CONTEXT_HINT: { featureKey: "context_hint", header: "context-hint-2026-04-09" },
  MCP_SERVERS: { featureKey: "mcp_servers", header: "mcp-servers-2025-12-04" },
  FILES_API: { featureKey: "files_api", header: "files-api-2025-04-14" },
  ENVIRONMENTS: { featureKey: "environments", header: "environments-2025-11-01" },
  CCR_BYOC: { featureKey: "ccr_byoc", header: "ccr-byoc-2025-07-29" },
  CCR_TOOL_PROVENANCE: { featureKey: "ccr_tool_provenance", header: "tool-provenance-2026-10-26" },
  TOOL_PROVENANCE_SERVER_URL_LATCH: { featureKey: "tool_provenance_server_url_latch", header: "x-cc-internal-tool-provenance-server-url" },
  MID_CONVERSATION_SYSTEM: { featureKey: "mid_conversation_system", header: null },
  OPTIONAL_TOOL_FIELDS: { featureKey: "optional_tool_fields", header: null },
  PER_MESSAGE_EFFORT: { featureKey: "per_message_effort", header: "per-turn-control-2026-07-01" },
  PER_TURN_TIMING: { featureKey: "per_turn_timing", header: "timing-2026-09-09" },
  EAGER_HARP: { featureKey: "eager_harp", header: "eager-harp-2026-12-17" },
  MID_CONV_TOOL_CHANGE: { featureKey: "mid_conv_tool_change", header: "mid-conversation-tool-changes-2026-07-01" },
  INLINE_TOOLS: { featureKey: "inline_tools", header: "inline-tools-2026-09-15" },
  SERVER_SIDE_FALLBACK: { featureKey: "server_side_fallback", header: "server-side-fallback-2026-06-01" },
  PROGRAM_USE_CASE_IDS: { featureKey: "program_use_case_ids", header: "program-use-case-ids-2026-09-17" },
  REQUEST_TAGS: { featureKey: "request_tags", header: "request-tags-2026-08-21" },
  SERVER_SIDE_FALLBACK_CATEGORY: { featureKey: "server_side_fallback_category", header: "server-side-fallback-2026-07-01" },
  FALLBACK_CREDIT: { featureKey: "fallback_credit", header: "fallback-credit-2026-06-01" },
  MID_CONV_CACHE_PROMOTION: { featureKey: "mid_conv_cache_promotion_latch", header: "x-cc-internal-mid-conv-cache-promotion" },
  MID_CONV_CACHE_PROMOTION_OK: { featureKey: "mid_conv_cache_promotion_ok_latch", header: "x-cc-internal-mid-conv-cache-promotion-ok" },
  AUTO_MODE_CLASSIFIER: { featureKey: "auto_mode_classifier", header: "auto-mode-classifier-2026-07-16" },
  CLAUDE_CODE_SIDE_QUERY: { featureKey: "claude_code_side_query", header: "claude-code-side-query-2026-09-29" },
  DANGEROUS_TOOL_USE: { featureKey: "dangerous_tool_use", header: "dangerous-tool-use-2026-09-03" },
  DANGEROUS_TOOL_USE_20261015: { featureKey: "dangerous_tool_use_20261015", header: "dangerous-tool-use-2026-10-15" },
  DANGEROUS_TOOL_USE_CLASSIFIER_TOOL_CALLS: { featureKey: "dangerous_tool_use_classifier_tool_calls", header: "dangerous-tool-use-classifier-tool-calls-2026-11-23" },
  SUBAGENT_REVIEW: { featureKey: "subagent_review", header: "subagent-review-2026-11-17" },
  EVALUATE_SAFEGUARDS: { featureKey: "evaluate_safeguards", header: "evaluate-safeguards-2026-11-21-grffcm" },
  EVALUATE_SAFEGUARDS_TOOL_HOST: { featureKey: "evaluate_safeguards_tool_host", header: "evaluate-safeguards-tool-host-2026-12-17" },
  THINKING_DISPLAY_UPDATES: { featureKey: "thinking_display_updates", header: "thinking-display-updates-2026-08-18" },
  THINKING_DISPLAY: { featureKey: "thinking_display", header: null },
  THINKING_BINDING_CONTROLS: { featureKey: "thinking_binding_controls", header: "thinking-binding-controls-2026-08-01" },
  CYBER_VERIFICATION_STATUS: { featureKey: "cyber_verification_status", header: "cyber-verification-status-2026-10-26" },
  MESSAGE_THREADS: { featureKey: "message_threads", header: "message-threads-2026-08-12" },
  MESSAGE_THREAD_URLS: { featureKey: "message_thread_urls", header: "message-threads-2026-12-01" },
  MID_CONVERSATION_SYSTEM_CLEAR_AT: { featureKey: "mid_conversation_system_clear_at", header: "mid-conversation-system-clear-at-2026-08-21" },
  TOOL_CALL_TOKEN: { featureKey: "tool_call_token", header: "tool-call-token-2026-12-09" },
} satisfies Record<string, BetaRegistryEntry>);

export const THIRD_PARTY_ALLOWED_BETAS_2_1_358: ReadonlySet<string> =
  Object.freeze(
    new Set([
      BETA_REGISTRY_2_1_358.CLAUDE_CODE.header,
      BETA_REGISTRY_2_1_358.INTERLEAVED_THINKING.header,
      BETA_REGISTRY_2_1_358.LONG_CONTEXT.header,
      BETA_REGISTRY_2_1_358.CONTEXT_MANAGEMENT.header,
      BETA_REGISTRY_2_1_358.STRUCTURED_OUTPUTS.header,
      BETA_REGISTRY_2_1_358.WEB_SEARCH.header,
      BETA_REGISTRY_2_1_358.EFFORT.header,
      BETA_REGISTRY_2_1_358.AFK_MODE.header,
      BETA_REGISTRY_2_1_358.DANGEROUS_TOOL_USE.header,
      BETA_REGISTRY_2_1_358.FALLBACK_CREDIT.header,
      BETA_REGISTRY_2_1_358.THINKING_TOKEN_COUNT.header,
      BETA_REGISTRY_2_1_358.THINKING_BINDING_CONTROLS.header,
      BETA_REGISTRY_2_1_358.THINKING_DISPLAY_UPDATES.header,
    ]),
  );


export const COUNT_TOKENS_BETAS_2_1_358: ReadonlySet<string> = Object.freeze(
  new Set([
    BETA_REGISTRY_2_1_358.CLAUDE_CODE.header,
    BETA_REGISTRY_2_1_358.INTERLEAVED_THINKING.header,
    BETA_REGISTRY_2_1_358.CONTEXT_MANAGEMENT.header,
    BETA_REGISTRY_2_1_358.OAUTH_AUTH.header,
  ]),
);
