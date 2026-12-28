// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from "vitest";

import {
  BETA_REGISTRY_2_1_358,
  buildClaudeCodeRequest,
  checkBetaVintage,
  checkProfileCoherence,
  CLAUDE_CODE_2_1_358_PROFILE,
  normalizeModelId,
  supportsMidConversationSystem,
} from "../../src/index.js";

describe("CLAUDE_CODE_2_1_358_PROFILE (standalone CLI)", () => {
  it("declares coherent 2.1.358 CLI identity and 26 catalogued models", () => {
    expect(checkProfileCoherence(CLAUDE_CODE_2_1_358_PROFILE)).toEqual([]);
    expect(CLAUDE_CODE_2_1_358_PROFILE.id).toBe("claude-code-2.1.358-sdk-0.128.0");
    expect(CLAUDE_CODE_2_1_358_PROFILE.entrypoint).toBe("cli");
    expect(CLAUDE_CODE_2_1_358_PROFILE.userAgent).toBe("claude-cli/2.1.358 (external, cli)");
    expect(Object.keys(CLAUDE_CODE_2_1_358_PROFILE.supportedModels)).toHaveLength(26);
    expect(Object.keys(BETA_REGISTRY_2_1_358)).toHaveLength(59);
  });

  it("normalizes all 5 new 2.1.358 model ids ahead of shorter prefixes", () => {
    expect(normalizeModelId("claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(normalizeModelId("claude-sonnet-5-6")).toBe("claude-sonnet-5-6");
    expect(normalizeModelId("claude-opus-5-6[1m]")).toBe("claude-opus-5-6");
    expect(normalizeModelId("claude-fable-5-2-20261201")).toBe("claude-fable-5-2");
    expect(normalizeModelId("claude-mythos-5-2")).toBe("claude-mythos-5-2");
  });

  it("treats mid-conversation system as GA (headerless) while keeping capability and downstream betas", async () => {
    expect(supportsMidConversationSystem("claude-sonnet-5-6", CLAUDE_CODE_2_1_358_PROFILE)).toBe(true);
    expect(supportsMidConversationSystem("claude-opus-5-6", CLAUDE_CODE_2_1_358_PROFILE)).toBe(true);
    expect(supportsMidConversationSystem("claude-haiku-5-5", CLAUDE_CODE_2_1_358_PROFILE)).toBe(true);
    expect(supportsMidConversationSystem("claude-sonnet-4-6", CLAUDE_CODE_2_1_358_PROFILE)).toBe(false);
    expect(supportsMidConversationSystem("claude-haiku-4-5", CLAUDE_CODE_2_1_358_PROFILE)).toBe(false);

    const built = await buildClaudeCodeRequest(
      {
        accessToken: "sentinel-token-358",
        model: "claude-opus-5-6",
        maxTokens: 1024,
        messages: [{ role: "user", content: "hello 2.1.358 cli" }],
        system: ["system prompt"],
        runtime: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          deviceId: "0000000000000000000000000000000000000000000000000000000000000002",
          accountUuid: "00000000-0000-4000-8000-000000000000",
          runtime: "node",
          runtimeVersion: "v26.12.1",
          os: "Windows",
          arch: "x64",
        },
        stainlessTimeoutSeconds: 600,
        clientRequestId: "00000000-0000-4000-8000-000000000002",
      },
      CLAUDE_CODE_2_1_358_PROFILE,
    );

    const betaHeader = built.headers.find(([k]) => k.toLowerCase() === "anthropic-beta")?.[1] ?? "";
    const betas = betaHeader.split(",").filter(Boolean);
    expect(checkBetaVintage("2.1.358", betas)).toEqual([]);
    expect(betas).not.toContain("mid-conversation-system-2026-04-07");
    expect(betas).not.toContain("cache-keepalive-2026-09-03");
    expect(betas).toContain("mid-conversation-tool-changes-2026-07-01");
    expect(betas).toContain("mid-conversation-system-clear-at-2026-08-21");
    expect(betas).toContain("per-turn-control-2026-07-01");

    const ua = built.headers.find(([k]) => k.toLowerCase() === "user-agent")?.[1] ?? "";
    expect(ua).toBe("claude-cli/2.1.358 (external, cli)");
    const parsed = JSON.parse(built.body) as { system: Array<{ text: string }> };
    expect(parsed.system[0]?.text).toContain("cc_version=2.1.358.");
    expect(parsed.system[0]?.text).toContain("cc_entrypoint=cli;");
  });

  it("emits 2.1.358 billing segments in canonical fn_19436 order and drops malformed values", async () => {
    const built = await buildClaudeCodeRequest(
      {
        accessToken: "sentinel-token-358",
        model: "claude-opus-5-6",
        maxTokens: 1024,
        messages: [{ role: "user", content: "hello 2.1.358 billing segments" }],
        system: ["system prompt"],
        runtime: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          deviceId: "0000000000000000000000000000000000000000000000000000000000000002",
          accountUuid: "00000000-0000-4000-8000-000000000000",
          runtime: "node",
          runtimeVersion: "v26.12.1",
          os: "Windows",
          arch: "x64",
        },
        stainlessTimeoutSeconds: 600,
        clientRequestId: "00000000-0000-4000-8000-000000000002",
        isSubagent: true,
        previousRequestId: "req_01ABC",
        promptId: "11111111-2222-4333-8444-555555555555",
        turnOrigin: "human",
        turnPosition: { promptIndex: 2, turnIndex: 3 },
        previousMessageId: "msg_01PreCompact99",
        previousTurnPosition: { promptIndex: 1, turnIndex: 2 },
        scheduledRun: true,
        exactInput: true,
        sidecar: "worker-1",
        expectCached: 4096,
      },
      CLAUDE_CODE_2_1_358_PROFILE,
    );
    const parsed = JSON.parse(built.body) as { system: Array<{ text: string }> };
    const line = parsed.system[0]?.text ?? "";
    expect(line).toMatch(
      /^x-anthropic-billing-header: cc_version=2\.1\.358\.[0-9a-f]{3}; cc_entrypoint=cli; cch=00000; cc_is_subagent=true; cc_prev_req=req_01ABC; cc_prompt_id=11111111-2222-4333-8444-555555555555; cc_turn_origin=human; cc_prompt_index=2; cc_turn_index=3; cc_prev_msg=msg_01PreCompact99; cc_prev_prompt_index=1; cc_prev_turn_index=2; cc_scheduled_run=true; cc_exact_input=true; cc_sidecar=worker-1; cc_expect_cached=4096;$/,
    );

    // Malformed values are silently dropped (never interpolated)
    const bad = await buildClaudeCodeRequest(
      {
        accessToken: "sentinel-token-358",
        model: "claude-opus-5-6",
        maxTokens: 1024,
        messages: [{ role: "user", content: "hello 2.1.358 billing segments" }],
        system: ["system prompt"],
        runtime: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          deviceId: "0000000000000000000000000000000000000000000000000000000000000002",
          accountUuid: "00000000-0000-4000-8000-000000000000",
          runtime: "node",
          runtimeVersion: "v26.12.1",
          os: "Windows",
          arch: "x64",
        },
        stainlessTimeoutSeconds: 600,
        clientRequestId: "00000000-0000-4000-8000-000000000002",
        previousMessageId: "not_a_msg_id;injected=1",
        sidecar: "bad;injected",
        expectCached: -5,
      },
      CLAUDE_CODE_2_1_358_PROFILE,
    );
    const badLine = (JSON.parse(bad.body) as { system: Array<{ text: string }> }).system[0]?.text ?? "";
    expect(badLine).not.toContain("cc_prev_msg");
    expect(badLine).not.toContain("cc_sidecar");
    expect(badLine).not.toContain("cc_expect_cached");
    expect(badLine).not.toContain("injected");
  });
});
