# dsh-plugin-simflow-relay fork maintenance

This subtree is a fork-maintained DSH plugin, not an upstream import. It provides one loopback HTTP ingress through which the external SimFlow tool wakes a bound DSH Session.

## Host baseline

Version `0.1.0-dsh030rc1.1` targets DSH `0.3.0-rc.1` (`engines.dsh`). The `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-host-webserver` peers are pinned to that exact Harness version, and the plugin's Cordis and schemastery peers must equal this checkout's vendored ones — `4.2.0` (`vendor/cordis/package.json`) and `3.20.0` (`vendor/schemastery/package.json`) — because a second Cordis copy declares a second `Context` interface that does not merge. The plugin is plain ESM JavaScript with a hand-written `src/index.d.ts`; no build step produces the shipped files.

`test/resolve-hooks.mjs` is test wiring only: it maps the Host-provided peers onto this checkout's built `lib/` entries so `npm test` runs without an installed profile. It is not part of the plugin.

## Behavior

The plugin registers two exact `webServer` routes, `config.path` and its read-only `<path>/status` sibling, both with `auth: 'anonymous'`. Each route authenticates itself: the peer address must be loopback, and `x-simflow-token` must equal the first line of `config.tokenFile`, compared in constant time. The token file is re-read on every request so a rotated token needs no reload.

Behaviors that must survive any refactor:

- **Delivery path.** A delivery is exactly `Agent.send(message, 'next-step', true)`, the `session` tool's `send` action: a running target receives the message at its next model step, and an idle or stored target is resumed through `SessionController.resolveAgent` first. The relay refuses a target that is not the live Agent after resolution.
- **Message attribution.** The model-visible lead is SimFlow's own (`SimFlow 发来「<slot>」的消息：`) and the source kind is `simflow` with `form: 'relay'`. It is never stacked with the `Message from another Session (...)` lead of session send. `src/index.d.ts` declares that `MessageSourceMap` member, so a `@deepseek-ai/dsh-llm` source-map change updates both together.
- **Refused targets.** An archived Session is refused with 410 before any resume, because an archived Session still accepts `send` while the controller's gate rejects every model step. A missing Session is 404, a subagent-owned one is 409, and an unavailable one is 503.
- **Retry identity.** One `(sessionId, mailId)` pair wakes the target once; a repeated request answers 200 with the already-delivered message id, and a fresh delivery is 202. The ledger is in-process with a fixed bound, so a Host restart forgets it.
- **Configuration.** `path`, `tokenFile`, and `maxBodyBytes` are validated `Config` fields; `tokenFile` must be absolute and the path must be an absolute non-root pathname without a trailing slash, query, or fragment.

## Preservation rules

- Keep the body bound enforced while streaming (`maxBodyBytes`), not after buffering: the route reads a bounded request body and never trusts a declared length.
- Keep the loopback check and the per-request token comparison as this route's only authentication. A `required` policy would ask the Host's credential providers for a browser session or API credential that SimFlow does not carry.
- Keep `sessionStatus` read-only: it never resumes, wakes, or writes.
- The plugin's source, tests, and `Config` defaults carry no deployment value. `cordis.patch.yml` is the installed profile patch and names the operator's own token file.

## Verification

Run from `fork-plugins/dsh-plugin-simflow-relay`:

```powershell
npm test
```

`test/relay.test.mjs` covers the message attribution, both delivery outcomes, every refusal code, the token and body checks, retry dedupe, the status classification, and the anonymous carrier admission through the real `dsh-host-webserver`.
