import { test } from "node:test"
import assert from "node:assert/strict"
import {
  CLAUDE_CONTROL_ACCEPT,
  CLAUDE_PROTOCOL_PROFILE,
  CLAUDE_TOKEN_USER_AGENT,
  claudeRoleHeaders,
} from "../src/providers/claude-protocol.js"
import { CLAUDE_POLICY_USER_AGENT } from "../src/providers/claude-route-runtime.js"
import {
  CLAUDE_ACCOUNT_CLIENT_PROFILE,
  CLAUDE_ACCOUNT_SCOPES,
  CLAUDE_CLI_USER_AGENT,
} from "../src/claude-account-client/protocol.js"
import { exchangeAuthorizationCode } from "../src/claude-account-client/token.js"
import { readClaudeStrictProfile } from "../src/claude-account-client/profile.js"
import { readClaudeManagedSettings } from "../src/claude-account-client/settings.js"
import { readPolicyLimits } from "../src/claude-core/policy-limits-client.js"
import { validateOrgPin } from "../src/claude-core/org-pin.js"
import {
  CLAUDE_SIDE_QUERY_BETA,
  buildClaudeWireRequest,
  claude1pRequestClass,
  formatPrevToolDurations,
} from "../src/providers/claude-wire.js"
import {
  CLAUDE_SCOPE,
  CLAUDE_SUCCESS_REDIRECT_URL,
  claudeFlow,
  fetchClaudeCatalogue,
  fetchClaudeGrove,
  fetchClaudeUsage,
  refreshClaude,
} from "../src/providers/claude.js"
import { OAuthFlowManager } from "../src/auth/oauth-flow.js"
import type { ClaudeSession } from "../src/auth/store.js"
import { stampClaudeCchBody } from "../src/transport/claude-cch.js"
import { streamAnthropic } from "../src/translate/anthropic.js"
import type { GenerateOptions } from "@deepseek-ai/dsh-llm"

const SESSION: ClaudeSession = {
  accessToken: "at-358-fidelity-sentinel",
  refreshToken: "rt-358-fidelity-sentinel",
  expiresAt: Date.now() + 3_600_000,
  accountUuid: "00000000-0000-4000-8000-000000000001",
  deviceId: "0000000000000000000000000000000000000000000000000000000000000002",
  emailAddress: "user@example.com",
  subscriptionType: "max",
  scopes: "user:inference user:profile",
}

const WIRE_SESSION = "00000000-0000-4000-8000-0000000000aa"

function baseOptions(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: "claude",
    model: "claude-opus-5-6",
    messages: [{ role: "user", content: [{ type: "text", text: "Hello Claude 2.1.358!" }] }],
    ...overrides,
  }
}

function headerMap(headers: readonly (readonly [string, string])[]): Map<string, string> {
  return new Map(headers.map(([k, v]) => [k.toLowerCase(), v]))
}

function headersRecord(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  new Headers(init?.headers).forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

test("P0: control-plane role headers and constants match Claude Code 2.1.358 macpool-auth4", () => {
  assert.equal(CLAUDE_TOKEN_USER_AGENT, "axios/1.15.2")
  assert.equal(CLAUDE_CONTROL_ACCEPT, "application/json, text/plain, */*")
  assert.equal(CLAUDE_CLI_USER_AGENT, "claude-cli/2.1.358 (external, cli)")
  assert.equal(CLAUDE_ACCOUNT_CLIENT_PROFILE.userAgent, "claude-cli/2.1.358 (external, cli)")
  assert.equal(CLAUDE_POLICY_USER_AGENT, "claude-cli/2.1.358 (external, cli)")

  for (const role of ["profile", "settings", "usage", "grove"] as const) {
    const h = claudeRoleHeaders(role)
    assert.equal(h["user-agent"], "claude-cli/2.1.358 (external, cli)", `role ${role} UA`)
    assert.equal(h["accept"], "application/json, text/plain, */*", `role ${role} Accept`)
  }
  assert.equal(claudeRoleHeaders("files")["user-agent"], "claude-cli/2.1.358 (external, cli)")

  // Only bootstrap uses plain claude-code/2.1.358
  const boot = claudeRoleHeaders("bootstrap")
  assert.equal(boot["user-agent"], "claude-code/2.1.358")
  assert.equal(boot["accept"], "application/json, text/plain, */*")
  assert.equal(boot["anthropic-beta"], "oauth-2025-04-20")
})

test("P0: tokenPost, bootstrap, usage, grove, account-client, policy_limits, and org-pin send exact 2.1.358 headers", async () => {
  // 1. refreshClaude (tokenPost in providers/claude.ts)
  let tokenHeaders: Record<string, string> = {}
  await refreshClaude(SESSION, {
    fetchFn: async (_url, init) => {
      tokenHeaders = headersRecord(init)
      return new Response(JSON.stringify({
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
      }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  assert.equal(tokenHeaders["user-agent"], "axios/1.15.2")
  assert.equal(tokenHeaders["accept"], "application/json, text/plain, */*")
  assert.equal(tokenHeaders["content-type"], "application/json")

  // 2. claude-account-client token, profile, settings
  let accTokenHeaders: Record<string, string> = {}
  await exchangeAuthorizationCode({
    profile: CLAUDE_ACCOUNT_CLIENT_PROFILE,
    code: "code-1",
    state: "state-1",
    redirectUri: "http://localhost:1234/cb",
    codeVerifier: "verifier-1",
    transport: async req => {
      accTokenHeaders = { ...req.headers }
      return {
        status: 200,
        headers: { get: () => null },
        body: new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 })).body,
      }
    },
  })
  assert.equal(accTokenHeaders["user-agent"], "axios/1.15.2")
  assert.equal(accTokenHeaders["accept"], "application/json, text/plain, */*")

  let accProfileHeaders: Record<string, string> = {}
  await readClaudeStrictProfile({
    profile: CLAUDE_ACCOUNT_CLIENT_PROFILE,
    accessToken: "at",
    transport: async req => {
      accProfileHeaders = { ...req.headers }
      return {
        status: 200,
        headers: { get: () => null },
        body: new Response(JSON.stringify({
          account: { uuid: "u1", email: "a@b.c" },
          organization: { uuid: "o1", organization_type: "claude_max" },
        })).body,
      }
    },
  })
  assert.equal(accProfileHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(accProfileHeaders["accept"], "application/json, text/plain, */*")

  let accSettingsHeaders: Record<string, string> = {}
  await readClaudeManagedSettings({
    profile: CLAUDE_ACCOUNT_CLIENT_PROFILE,
    accessToken: "at",
    transport: async req => {
      accSettingsHeaders = { ...req.headers }
      return { status: 204, headers: { get: () => null }, body: null }
    },
  })
  assert.equal(accSettingsHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(accSettingsHeaders["accept"], "application/json, text/plain, */*")

  // 3. fetchClaudeCatalogue (bootstrap) sends program_badges=1 + plain UA + Axios Accept
  let bootUrl = ""
  let bootHeaders: Record<string, string> = {}
  await fetchClaudeCatalogue(SESSION, [], async (url, init) => {
    bootUrl = String(url)
    bootHeaders = headersRecord(init)
    return new Response(JSON.stringify({ client_data: {} }), { status: 200 })
  })
  const parsedBoot = new URL(bootUrl)
  assert.equal(parsedBoot.searchParams.get("entrypoint"), "cli")
  assert.equal(parsedBoot.searchParams.get("model"), "claude-sonnet-5-6")
  assert.equal(parsedBoot.searchParams.get("program_badges"), "1")
  assert.equal(bootHeaders["user-agent"], "claude-code/2.1.358")
  assert.equal(bootHeaders["accept"], "application/json, text/plain, */*")

  // 4. fetchClaudeUsage sends CLI UA + Axios Accept
  let usageHeaders: Record<string, string> = {}
  await fetchClaudeUsage(SESSION, async (_url, init) => {
    usageHeaders = headersRecord(init)
    return new Response(JSON.stringify({ five_hour: { utilization: 10, resets_at: null } }), { status: 200 })
  })
  assert.equal(usageHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(usageHeaders["accept"], "application/json, text/plain, */*")

  // 5. fetchClaudeGrove hits /api/claude_code_grove with CLI UA + oauth beta + Axios Accept
  let groveUrl = ""
  let groveHeaders: Record<string, string> = {}
  const grove = await fetchClaudeGrove("at-1", async (url, init) => {
    groveUrl = String(url)
    groveHeaders = headersRecord(init)
    return new Response(JSON.stringify({ grove_enabled: false, notice_is_grace_period: true }), { status: 200 })
  })
  assert.equal(groveUrl, CLAUDE_PROTOCOL_PROFILE.endpoints.grove)
  assert.equal(groveHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(groveHeaders["accept"], "application/json, text/plain, */*")
  assert.equal(groveHeaders["anthropic-beta"], "oauth-2025-04-20")
  assert.deepEqual(grove, { groveEnabled: false, noticeIsGracePeriod: true })

  // 6. policy_limits & org-pin carry Accept
  let plHeaders: Record<string, string> = {}
  await readPolicyLimits({
    url: "https://api.anthropic.com/api/claude_code/policy_limits",
    accessToken: "at",
    userAgent: CLAUDE_POLICY_USER_AGENT,
    clock: { now: () => Date.now() },
    sleep: async () => {},
    transport: async req => {
      plHeaders = { ...req.headers }
      return { status: 404, headers: { get: () => null }, body: null }
    },
  })
  assert.equal(plHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(plHeaders["accept"], "application/json, text/plain, */*")

  let pinHeaders: Record<string, string> = {}
  await validateOrgPin({
    url: "https://api.anthropic.com/api/oauth/validate",
    accessToken: "at",
    userAgent: CLAUDE_POLICY_USER_AGENT,
    pin: ["org-1"],
    transport: async req => {
      pinHeaders = { ...req.headers }
      return {
        status: 200,
        headers: { get: () => null },
        body: new Response(JSON.stringify({ organization_uuid: "org-1" })).body,
      }
    },
  })
  assert.equal(pinHeaders["user-agent"], "claude-cli/2.1.358 (external, cli)")
  assert.equal(pinHeaders["accept"], "application/json, text/plain, */*")
})

test("P1: auxiliary, subagent, compaction, post-compaction, and prev-tool-durations wire headers & billing segments", async () => {
  // 1. Auxiliary (session-title): side-query beta + summary-extraction 1p class
  const aux = await buildClaudeWireRequest(
    baseOptions({ purpose: "session-title" }),
    SESSION,
    [{ role: "user", content: [{ type: "text", text: "Title this session" }] }],
    256,
    undefined,
    undefined,
    { sessionId: WIRE_SESSION, atisPin: undefined, previousRequestId: undefined },
    "acct-1",
  )
  const auxH = headerMap(aux.headers)
  assert.equal(auxH.get("x-claude-code-request-class"), "auxiliary")
  assert.equal(auxH.get("x-claude-1p-request-class"), "summary-extraction")
  assert.ok((auxH.get("anthropic-beta") ?? "").split(",").includes(CLAUDE_SIDE_QUERY_BETA))

  // 2. Subagent: cc_is_subagent=true; + blocking-subagent + x-claude-code-agent-id
  const sub = await buildClaudeWireRequest(
    baseOptions({ requestClass: "subagent" }),
    SESSION,
    [{ role: "user", content: [{ type: "text", text: "Subagent task" }] }],
    1024,
    undefined,
    undefined,
    {
      sessionId: WIRE_SESSION,
      atisPin: undefined,
      previousRequestId: undefined,
      agentId: "agent/child 1%",
      parentAgentId: "agent/parent",
    },
    "acct-1",
  )
  const subH = headerMap(sub.headers)
  assert.equal(subH.get("x-claude-code-request-class"), "subagent")
  assert.equal(subH.get("x-claude-1p-request-class"), "blocking-subagent")
  assert.equal(subH.get("x-claude-code-agent-id"), "agent/child 1%25")
  assert.equal(subH.get("x-claude-code-parent-agent-id"), "agent/parent")
  const subBody = JSON.parse(sub.body) as { system: Array<{ text: string }> }
  assert.ok(subBody.system[0]?.text.includes("cc_is_subagent=true;"))

  // 3. Compaction request: x-cc-compaction-request + x-claude-code-compaction
  const comp = await buildClaudeWireRequest(
    baseOptions({ purpose: "compaction" }),
    SESSION,
    [{ role: "user", content: [{ type: "text", text: "Compact history" }] }],
    4096,
    undefined,
    undefined,
    {
      sessionId: WIRE_SESSION,
      atisPin: undefined,
      previousRequestId: undefined,
      compaction: { compactionRequestKind: "auto" },
    },
    "acct-1",
  )
  const compH = headerMap(comp.headers)
  assert.equal(compH.get("x-claude-code-request-class"), "compaction")
  assert.equal(compH.get("x-claude-1p-request-class"), "main")
  assert.equal(compH.get("x-cc-compaction-request"), "auto")
  assert.equal(compH.get("x-claude-code-compaction"), "auto")

  // 4. First main turn after compaction + prevToolDurations + cch stamping
  const post = await buildClaudeWireRequest(
    baseOptions(),
    SESSION,
    [{ role: "user", content: [{ type: "text", text: "Continue after compaction" }] }],
    4096,
    undefined,
    undefined,
    {
      sessionId: WIRE_SESSION,
      atisPin: undefined,
      previousRequestId: "req_01PrevReq",
      compaction: {
        contextCompactedKind: "auto",
        responseBeforeCompaction: { messageId: "msg_01PreCompact", promptIndex: 4, turnIndex: 4 },
      },
      prevToolDurations: [
        { toolName: "Bash", durationMs: 123.6 },
        { toolName: "mcp;read=file", durationMs: 42 },
      ],
    },
    "acct-1",
  )
  const postH = headerMap(post.headers)
  assert.equal(postH.get("x-claude-1p-request-class"), claude1pRequestClass("main"))
  assert.equal(postH.get("x-cc-context-compacted"), "auto")
  assert.equal(postH.get("x-claude-code-context-compacted"), "auto")
  assert.equal(postH.get("x-claude-code-prev-tool-durations"), "Bash=124;mcp%3Bread%3Dfile=42")
  assert.equal(postH.get("x-cc-compaction-request"), undefined)
  const stamped = stampClaudeCchBody(post.url, post.headers.map(([k, v]) => [k, v] as [string, string]), post.body)
  assert.equal(typeof stamped, "string")
  const postBody = JSON.parse(String(stamped)) as { system: Array<{ text: string }> }
  const billing = postBody.system[0]?.text ?? ""
  assert.match(billing, /cch=[0-9a-f]{5};/)
  assert.equal(billing.includes("cch=00000;"), false)
  assert.ok(billing.includes("cc_prev_msg=msg_01PreCompact;"))
  assert.ok(billing.includes("cc_prev_prompt_index=4; cc_prev_turn_index=4;"))
})

test("P1: formatPrevToolDurations caps at 32 entries / 4096 chars and streamAnthropic captures message_start id", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ toolName: `tool_${i}`, durationMs: i * 10 }))
  const formatted = formatPrevToolDurations(many) ?? ""
  assert.equal(formatted.split(";").length, 32)
  assert.equal(formatPrevToolDurations([{ toolName: "x", durationMs: Number.NaN }]), undefined)

  const sse = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_01Captured42", usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("")
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(sse))
      ctrl.close()
    },
  })
  let capturedId: string | undefined
  for await (const _chunk of streamAnthropic(stream, undefined, "req_1", undefined, undefined, undefined, id => {
    capturedId = id
  })) {
    // consume stream
  }
  assert.equal(capturedId, "msg_01Captured42")
})

test("Login fidelity: 2.1.358 8-scope string and 302 loopback redirect to hosted success page", async () => {
  const expectedScopes = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins user:privacy_consents:write"
  assert.equal(CLAUDE_SCOPE, expectedScopes)
  assert.equal(CLAUDE_ACCOUNT_SCOPES, expectedScopes)
  assert.equal(CLAUDE_SUCCESS_REDIRECT_URL, "https://platform.claude.com/oauth/code/success?app=claude-code")

  const flows = new OAuthFlowManager()
  const attempt = await flows.start("claude", claudeFlow)
  try {
    const authUrl = new URL(attempt.authorizeUrl)
    assert.equal(authUrl.searchParams.get("scope"), expectedScopes)
    const cbUrl = new URL(attempt.redirectUri)
    cbUrl.searchParams.set("code", "auth-code-358")
    cbUrl.searchParams.set("state", attempt.state)
    const response = await fetch(cbUrl.toString(), { redirect: "manual" })
    assert.equal(response.status, 302)
    assert.equal(response.headers.get("location"), CLAUDE_SUCCESS_REDIRECT_URL)
    assert.equal(await attempt.waitCode(), "auth-code-358")
  } finally {
    attempt.cancel()
  }
})
