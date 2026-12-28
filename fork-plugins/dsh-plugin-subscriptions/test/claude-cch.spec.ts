import assert from "node:assert/strict"
import { test } from "node:test"
import {
  CLAUDE_CCH_SEED,
  Xxh64Hasher,
  computeClaudeCch,
  stampClaudeCchBody,
  stampClaudeCchBytes,
} from "../src/transport/claude-cch.js"
import { CLAUDE_PROTOCOL_PROFILE } from "../src/providers/claude-protocol.js"
import { buildClaudeWireRequest } from "../src/providers/claude-wire.js"
import { claudeBuiltInCatalogue } from "../src/providers/claude-catalogue.js"
import type { ClaudeSession } from "../src/auth/store.js"

function xxh64(text: string, seed = 0n): bigint {
  const h = new Xxh64Hasher(seed)
  h.update(Buffer.from(text, "utf8"))
  return h.digest()
}

test("Xxh64Hasher matches canonical XXH64 reference vectors (empty, short, and multi-stripe streaming)", () => {
  // Official xxHash XXH64 reference vectors (cross-verified against Bun.hash.xxHash64):
  assert.equal(xxh64("", 0n), 0xef46db3751d8e999n)
  assert.equal(xxh64("abc", 0n), 0x44bc2cf5ad770999n)
  const longText = "The quick brown fox jumps over the lazy dog -- 0123456789abcdef"
  assert.equal(xxh64(longText, 0n), 0x28beb674a8dc7eb3n)
  assert.equal(xxh64(longText, CLAUDE_CCH_SEED), 0x1aac8a5d0d8796f8n)

  // Streaming in arbitrary chunk sizes must match single-buffer hashing identically.
  const payload = Buffer.from("The quick brown fox jumps over the lazy dog -- 0123456789abcdef".repeat(3), "utf8")
  const single = new Xxh64Hasher(CLAUDE_CCH_SEED)
  single.update(payload)
  const chunked = new Xxh64Hasher(CLAUDE_CCH_SEED)
  for (let i = 0; i < payload.length; i += 7) {
    chunked.update(payload.subarray(i, Math.min(payload.length, i + 7)))
  }
  assert.equal(chunked.digest(), single.digest())
})

test("computeClaudeCch excludes model value, max_tokens, fallbacks, and fallback_credit_token", () => {
  const base = JSON.stringify({
    model: "claude-opus-5-6",
    max_tokens: 16384,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "hello" }],
  })
  const diffModel = JSON.stringify({
    model: "claude-sonnet-5-6",
    max_tokens: 16384,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "hello" }],
  })
  const diffMaxTokens = JSON.stringify({
    model: "claude-opus-5-6",
    max_tokens: 1024,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "hello" }],
  })
  const withFallbacksAndCredit = JSON.stringify({
    model: "claude-opus-5-6",
    max_tokens: 8192,
    fallbacks: ["claude-sonnet-5-6", ["nested", "quote\"inside"]],
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "hello" }],
    fallback_credit_token: "fct_test_token_123",
  })
  const diffMessage = JSON.stringify({
    model: "claude-opus-5-6",
    max_tokens: 16384,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "different message" }],
  })

  const cchBase = computeClaudeCch(Buffer.from(base, "utf8"))
  assert.match(cchBase, /^[0-9a-f]{5}$/)
  assert.equal(computeClaudeCch(Buffer.from(diffModel, "utf8")), cchBase)
  assert.equal(computeClaudeCch(Buffer.from(diffMaxTokens, "utf8")), cchBase)
  assert.equal(computeClaudeCch(Buffer.from(withFallbacksAndCredit, "utf8")), cchBase)
  assert.notEqual(computeClaudeCch(Buffer.from(diffMessage, "utf8")), cchBase)
})

test("stampClaudeCchBody enforces URL, anthropic-version, gzip, and 300-byte window guards", () => {
  const url = "https://api.anthropic.com/v1/messages?beta=true"
  const headers = { "anthropic-version": "2023-06-01", "content-type": "application/json" }
  const body = JSON.stringify({
    model: "claude-opus-5-6",
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.358.abc; cc_entrypoint=cli; cch=00000;" }],
    messages: [{ role: "user", content: "ping" }],
  })

  // Happy path: stamps 5 lowercase hex chars in-place preserving exact byte length.
  const stamped = stampClaudeCchBody(url, headers, body)
  assert.equal(typeof stamped, "string")
  assert.equal(Buffer.byteLength(stamped as string, "utf8"), Buffer.byteLength(body, "utf8"))
  const expectedHex = computeClaudeCch(Buffer.from(body, "utf8"))
  assert.ok((stamped as string).includes(`cch=${expectedHex};`), "stamped body must carry computed cch")
  assert.equal((stamped as string).includes("cch=00000;"), false)

  // Non-/v1/messages URL -> untouched
  assert.equal(stampClaudeCchBody("https://api.anthropic.com/api/oauth/usage", headers, body), body)

  // Missing anthropic-version -> untouched
  assert.equal(stampClaudeCchBody(url, { "content-type": "application/json" }, body), body)

  // Gzipped request -> untouched
  assert.equal(stampClaudeCchBody(url, { ...headers, "content-encoding": "gzip" }, body), body)

  // cch=00000 beyond 300 bytes after "system":[ -> untouched
  const farBody = JSON.stringify({
    model: "claude-opus-5-6",
    system: [{ type: "text", text: "a".repeat(310) + " cch=00000;" }],
    messages: [{ role: "user", content: "ping" }],
  })
  assert.equal(Buffer.from(stampClaudeCchBytes(url, headers, Buffer.from(farBody, "utf8"))).toString("utf8"), farBody)
})

test("pure CLI 2.1.358 profile omits desktop headers, uses timeout 600 & v26.12.1, exposes 26 models, and stamps cch", async () => {
  assert.equal(CLAUDE_PROTOCOL_PROFILE.id, "claude-code-2.1.358-sdk-0.128.0")
  assert.equal(CLAUDE_PROTOCOL_PROFILE.cliVersion, "2.1.358")
  assert.equal(CLAUDE_PROTOCOL_PROFILE.entrypoint, "cli")
  assert.equal(CLAUDE_PROTOCOL_PROFILE.desktopAppVersion, "0")
  assert.equal(CLAUDE_PROTOCOL_PROFILE.userAgent, "claude-cli/2.1.358 (external, cli)")
  assert.equal(CLAUDE_PROTOCOL_PROFILE.plainUserAgent, "claude-code/2.1.358")
  const catalogue = claudeBuiltInCatalogue()
  assert.equal(catalogue.length, 26)
  for (const newId of ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2", "claude-mythos-5-2"]) {
    assert.ok(catalogue.some(m => m.id === newId), `static catalogue must include ${newId}`)
  }

  const session: ClaudeSession = {
    accessToken: "sk-ant-oat01-test",
    refreshToken: "rt-test",
    expiresAt: Date.now() + 3_600_000,
    scopes: "user:profile user:inference",
    deviceId: "0000000000000000000000000000000000000000000000000000000000000002",
    accountUuid: "00000000-0000-4000-8000-000000000000",
  }
  const built = await buildClaudeWireRequest(
    {
      provider: "claude",
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: [{ type: "text", text: "hello standalone cli 2.1.358" }] }],
      system: "system guidance",
    },
    session,
    [{ role: "user", content: [{ type: "text", text: "hello standalone cli 2.1.358" }] }],
    16384,
    undefined,
    undefined,
    { sessionId: "00000000-0000-4000-8000-000000000001", atisPin: undefined, previousRequestId: undefined },
    "acct",
  )

  const headerMap = new Map(built.headers.map(([k, v]) => [k.toLowerCase(), v]))
  assert.equal(headerMap.get("user-agent"), "claude-cli/2.1.358 (external, cli)")
  assert.equal(headerMap.get("x-stainless-timeout"), "600")
  assert.equal(headerMap.get("x-stainless-runtime-version"), "v26.12.1")
  assert.equal(headerMap.has("anthropic-client-platform"), false, "pure CLI must not emit desktop platform header")
  assert.equal(headerMap.has("anthropic-client-version"), false, "pure CLI must not emit desktop version header")

  const betas = (headerMap.get("anthropic-beta") ?? "").split(",")
  assert.equal(betas.includes("mid-conversation-system-2026-04-07"), false, "GA beta must not be emitted")
  assert.equal(betas.includes("cache-keepalive-2026-09-03"), false, "removed beta must not be emitted")
  assert.ok(betas.includes("mid-conversation-tool-changes-2026-07-01"))
  assert.ok(betas.includes("per-turn-control-2026-07-01"))

  assert.ok(built.body.includes("cc_version=2.1.358."))
  assert.ok(built.body.includes("cc_entrypoint=cli;"))
  assert.ok(built.body.includes("cch=00000;"))

  const stamped = stampClaudeCchBody(built.url, built.headers.map(([k, v]): [string, string] => [k, v]), built.body) as string
  const expected = computeClaudeCch(Buffer.from(built.body, "utf8"))
  assert.ok(stamped.includes(`cch=${expected};`), "stamped wire body must replace cch=00000 with computed checksum")
})
