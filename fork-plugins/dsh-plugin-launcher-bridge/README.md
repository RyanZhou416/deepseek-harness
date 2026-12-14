# dsh-plugin-launcher-bridge

Loopback bridge connecting DSH shell sessions with the external Launcher queue worker:

1. Registers a `ctx.shellEnv` contributor that injects `DSH_LAUNCHER_CALLBACK_URL` and an HMAC-signed `DSH_LAUNCHER_SESSION_TICKET` bound to the executing Agent's `session.header.id`. Agents cannot forge or supply another session id.
2. Exposes loopback-only routes on `ctx.webServer`:
   - `POST <path>/start`: verifies the ticket, resolves/resumes the owning Agent without waking it, and registers a live `launcher` background job on `ctx.jobs` with log tailing and optional cancel forwarding.
   - `POST <path>/finish`: verifies the ticket and settles the `ctx.jobs` job so `tool-jobs` wakes or injects the owning Agent exactly like any normal background job (including recovery across Host restarts).
   - `GET <path>/health`: loopback health check.

## Tests

Run from `fork-plugins/dsh-plugin-launcher-bridge`:

```sh
node --import ./test/register.mjs --test test/bridge.test.mjs
```
