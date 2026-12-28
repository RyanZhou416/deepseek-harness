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
});
