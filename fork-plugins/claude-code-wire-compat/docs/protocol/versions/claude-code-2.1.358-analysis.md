<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

> **Provenance**
>
> - First-party analysis authored in this repository
> - License: `GPL-3.0-or-later`
> - Method: static extraction from the official 2.1.358 win32-x64 release artifact

# Claude Code 2.1.358 Analysis

- **Date**: 2026-12-24
- **Target**: standalone CLI release artifact `2.1.358/win32-x64/claude.exe.zst`
- **Compared against**: `2.1.288`
- **Identity**: standalone CLI (`entrypoint=cli`, `userAgent=claude-cli/2.1.358 (external, cli)`, runtime `node` `v26.12.1`, default stainless timeout `600`s)

## 1. Artefact hashes

| Artefact | Value |
| --- | --- |
| Compressed binary (`claude.exe.zst`) | `sha256:30b9c0b19dc4a4854024b87e50fe206ac40378034c7a3ad314ca9ecabd76183b`, `133,278,016` bytes |
| Uncompressed binary (`claude.exe`) | `sha256:3aa9da6362ba934b2fd096415918aab8281aa8c9d0fd03341477de9fbfaf5454`, `328,540,832` bytes |
| Bun AOT layout | format `6`, `326,579` functions, `186,380` string-table entries |

## 2. Version and identity fields

| Field | Value |
| --- | --- |
| `cliVersion` | `2.1.358` |
| `sdkVersion` | `0.128.0` |
| `buildTime` | `2026-12-24T01:13:09Z` |
| `gitSha` | `f6d7097ae9a8616c0119112997c410bb12a086dc` |
| `entrypoint` | `cli` |
| `userAgent` | `claude-cli/2.1.358 (external, cli)` |
| `plainUserAgent` | `claude-code/2.1.358` |
| `runtimeVersion` | `v26.12.1` |
| Billing fingerprint salt | `59cf53e54c78` (unchanged) |

## 3. Model catalogue delta (21 -> 26 entries)

Five models are added in `fn_1828`, all with 1M native context and 128K output limit:

- `claude-haiku-5-5`
- `claude-sonnet-5-6`
- `claude-opus-5-6`
- `claude-fable-5-2`
- `claude-mythos-5-2`

`mid_conv_system` is no longer listed as a catalogue capability string because mid-conversation system support promoted to GA (evaluated by `fn_8026` / `Xy(model)` with a headerless gate).

## 4. Beta registry delta (`fn_2014`, 59 entries)

- **Promoted to GA (headerless)**: `MID_CONVERSATION_SYSTEM` (`header: null`; `mid-conversation-system-2026-04-07` is explicitly skipped as GA in `f0()`).
- **Removed**: `PROMPT_CACHING_EVICT` (`prompt-caching-evict-2026-05-12`), `CACHE_KEEPALIVE` (`cache-keepalive-2026-09-03`).
- **Added**: `WEB_SEARCH_RESULTS_ONLY`, `RESUMPTION`, `CCR_TOOL_PROVENANCE`, `TOOL_PROVENANCE_SERVER_URL_LATCH`, `OPTIONAL_TOOL_FIELDS`, `EAGER_HARP`, `PROGRAM_USE_CASE_IDS`, `REQUEST_TAGS`, `MID_CONV_CACHE_PROMOTION`, `MID_CONV_CACHE_PROMOTION_OK`, `CLAUDE_CODE_SIDE_QUERY`, `DANGEROUS_TOOL_USE_20261015`, `DANGEROUS_TOOL_USE_CLASSIFIER_TOOL_CALLS`, `SUBAGENT_REVIEW`, `EVALUATE_SAFEGUARDS`, `EVALUATE_SAFEGUARDS_TOOL_HOST`, `THINKING_DISPLAY`, `CYBER_VERIFICATION_STATUS`, `MESSAGE_THREAD_URLS`, `TOOL_CALL_TOKEN`.

## 5. Native HTTP serializer `cch` checksum

In the custom Bun v1.5.0 native HTTP serializer (`RVA 0x64a7fe0..0x64a9182`), uncompressed `/v1/messages` requests carrying an `anthropic-version` header and `"system":[` with `cch=00000` within 300 bytes have the five zeroes overwritten in-place with `(xxh64 & 0xfffff).toString(16).padStart(5, "0")` using seed `0x4d659218e32a3268`, skipping `"model":"..."`, `"fallbacks":[...]`, `"fallback_credit_token":"..."`, and `"max_tokens":<digits>`.
