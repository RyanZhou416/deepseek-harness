// SPDX-License-Identifier: GPL-3.0-or-later

import type { ClaudeCodeProtocolProfile } from "../contracts.js";
import { COUNT_TOKENS_ENDPOINT } from "../count-tokens.js";

/*
 * Protocol profile for standalone Claude Code CLI 2.1.358 (win32-x64 Bun AOT).
 *
 * Extracted from the official 2.1.358 win32-x64 binary (format 6 Bun AOT,
 * 326,579 functions; see `docs/protocol/versions/claude-code-2.1.358-analysis.md`).
 * Uses pure CLI entrypoint (`cli`) with no desktop-shell identity headers.
 */

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze(Reflect.get(value, key));
    }
    Object.freeze(value);
  }
  return value;
}

export const CLAUDE_CODE_2_1_358_PROFILE: ClaudeCodeProtocolProfile =
  deepFreeze({
    id: "claude-code-2.1.358-sdk-0.128.0",
    cliVersion: "2.1.358",
    sdkVersion: "0.128.0",
    endpoint: "https://api.anthropic.com/v1/messages?beta=true",
    countTokensEndpoint: COUNT_TOKENS_ENDPOINT,
    entrypoint: "cli",
    userAgent: "claude-cli/2.1.358 (external, cli)",
    buildTime: "2026-12-24T01:13:09Z",
    gitSha: "f6d7097ae9a8616c0119112997c410bb12a086dc",
    attributionHeaderEnabled: true,
    provider: "anthropic",
    anthropicVersion: "2023-06-01",
    contextHintEnabled: false,
    betaPolicy: {
      oauthAuthenticated: true,
      experimentalBetasEnabled: true,
      oneMillionContextEnabled: true,
      interleavedThinkingEnabled: true,
      interactive: true,
      thinkingSummariesShown: false,
      thinkingTokenCountEnabled: true,
      narrationSummariesEnabled: false,
      structuredOutputsEnabled: false,
      afkModeEnabled: false,
      cacheDiagnosisEnabled: true,
    },
    supportedModels: {
      "claude-3-5-haiku": {
        "family": "haiku",
        "maxOutputTokens": {
          "default": 8192,
          "upper": 8192
        },
        "capabilities": [
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-haiku-4-5": {
        "family": "haiku",
        "maxOutputTokens": {
          "default": 32000,
          "upper": 64000
        },
        "capabilities": [
          "context_management",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-haiku-5-5": {
        "family": "haiku",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "mid_conv_tool_change",
          "context_management",
          "rejects_disabled_thinking",
          "per_turn_effort",
          "lean_prompt",
          "org_locked_thinking",
          "haiku_5_5_early_stopping_guidance",
          "total_tokens_reminder",
          "tool_loaded_text",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-3-5-sonnet": {
        "family": "sonnet",
        "maxOutputTokens": {
          "default": 8192,
          "upper": 8192
        },
        "capabilities": [
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-3-7-sonnet": {
        "family": "sonnet",
        "maxOutputTokens": {
          "default": 32000,
          "upper": 64000
        },
        "capabilities": [
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-sonnet-4-0": {
        "family": "sonnet",
        "context": {
          "window": 200000,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 32000,
          "upper": 64000
        },
        "capabilities": [
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-sonnet-4-5": {
        "family": "sonnet",
        "context": {
          "window": 200000,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 32000,
          "upper": 64000
        },
        "capabilities": [
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-sonnet-4-6": {
        "family": "sonnet",
        "context": {
          "window": 200000,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 32000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "adaptive_thinking",
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-sonnet-5": {
        "family": "sonnet",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text",
          "attached_pdf_by_path",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-sonnet-5-5": {
        "family": "sonnet",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "mid_conv_tool_change",
          "context_management",
          "rejects_disabled_thinking",
          "per_turn_effort",
          "per_turn_timing",
          "lean_prompt",
          "confirm_first",
          "refusal_fallback",
          "silent_turn_reminder",
          "org_locked_thinking",
          "tool_loaded_text",
          "pdf_marks_guidance",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-sonnet-5-6": {
        "family": "sonnet",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "mid_conv_tool_change",
          "context_management",
          "rejects_disabled_thinking",
          "per_turn_effort",
          "per_turn_timing",
          "refusal_fallback",
          "silent_turn_reminder",
          "org_locked_thinking",
          "image_edit_guidance",
          "tool_loaded_text",
          "original_works_guidance",
          "legitimate_work_guidance",
          "research_limit_text",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-opus-4-0": {
        "family": "opus",
        "maxOutputTokens": {
          "default": 32000,
          "upper": 32000
        },
        "capabilities": [
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-opus-4-1": {
        "family": "opus",
        "maxOutputTokens": {
          "default": 32000,
          "upper": 32000
        },
        "capabilities": [
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-opus-4-5": {
        "family": "opus",
        "maxOutputTokens": {
          "default": 32000,
          "upper": 64000
        },
        "capabilities": [
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-opus-4-6": {
        "family": "opus",
        "context": {
          "window": 200000,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "adaptive_thinking",
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ]
      },
      "claude-opus-4-7": {
        "family": "opus",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "context_management",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text"
        ],
        "defaultEffort": "xhigh"
      },
      "claude-opus-4-8": {
        "family": "opus",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "mid_conv_tool_change",
          "context_management",
          "fast_mode",
          "lean_prompt",
          "confirm_first",
          "total_tokens_reminder",
          "tool_loaded_text",
          "send_user_file_input_whole",
          "attached_pdf_by_path",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-opus-5": {
        "family": "opus",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "mid_conv_tool_change",
          "context_management",
          "thinking_disabled_effort_cap",
          "fast_mode",
          "lean_prompt",
          "confirm_first",
          "refusal_fallback",
          "opus_5_prompt_bundle",
          "total_tokens_reminder",
          "tool_loaded_text",
          "send_user_file_input_whole",
          "changed_instruction_lines",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-opus-5-5": {
        "family": "opus",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_effort",
          "per_turn_timing",
          "context_management",
          "fast_mode",
          "lean_prompt",
          "confirm_first",
          "refusal_fallback",
          "opus_5_5_prompt_bundle",
          "tool_loaded_text",
          "artifact_design_cards",
          "changed_instruction_lines",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-opus-5-6": {
        "family": "opus",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_effort",
          "per_turn_timing",
          "context_management",
          "refusal_fallback",
          "slow_command_note",
          "org_locked_thinking",
          "opus_5_6_prompt_bundle",
          "image_edit_guidance",
          "tool_loaded_text",
          "artifact_design_cards",
          "changed_instruction_lines",
          "research_limit_text",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-fable-5": {
        "family": "fable",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "context_management",
          "lean_prompt",
          "fable_5_mitigations",
          "refusal_fallback",
          "total_tokens_reminder",
          "tool_loaded_text",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-fable-5-1": {
        "family": "fable",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_effort",
          "per_turn_timing",
          "context_management",
          "lean_prompt",
          "confirm_first",
          "fable_5_mitigations",
          "refusal_fallback",
          "fable_5_1_prompt_bundle",
          "total_tokens_reminder",
          "tool_loaded_text",
          "changed_instruction_lines",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-fable-5-2": {
        "family": "fable",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_effort",
          "per_turn_timing",
          "context_management",
          "fast_mode",
          "lean_prompt",
          "confirm_first",
          "script_output_cost",
          "refusal_fallback",
          "org_locked_thinking",
          "fable_5_2_prompt_bundle",
          "changed_instruction_lines",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
      "claude-mythos-5": {
        "family": "mythos",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "total_tokens_reminder",
          "tool_loaded_text",
          "mid_conv_system"
        ]
      },
      "claude-mythos-5-1": {
        "family": "mythos",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 64000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_timing",
          "context_management",
          "lean_prompt",
          "fable_5_mitigations",
          "fable_5_1_prompt_bundle",
          "total_tokens_reminder",
          "tool_loaded_text",
          "mid_conv_system"
        ],
        "defaultEffort": "high"
      },
      "claude-mythos-5-2": {
        "family": "mythos",
        "context": {
          "window": 1000000,
          "native1m": true,
          "supports1mBeta": true
        },
        "maxOutputTokens": {
          "default": 128000,
          "upper": 128000
        },
        "capabilities": [
          "effort",
          "max_effort",
          "xhigh_effort",
          "adaptive_thinking",
          "rejects_disabled_thinking",
          "mid_conv_tool_change",
          "per_turn_effort",
          "per_turn_timing",
          "context_management",
          "fast_mode",
          "lean_prompt",
          "confirm_first",
          "org_locked_thinking",
          "fable_5_2_prompt_bundle",
          "mid_conv_system"
        ],
        "defaultEffort": "medium"
      },
    },
  });
