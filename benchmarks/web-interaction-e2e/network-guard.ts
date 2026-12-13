/** Hard loopback-only network isolation guard for both Node Host and Chromium browser layers. */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { BrowserContext, Route } from 'playwright'

/** One blocked non-loopback network attempt captured during an offline E2E run. */
export interface BlockedNetworkAttempt {
  readonly layer: 'host' | 'browser'
  readonly api: string
  readonly target: string
}

/** Active Host network isolation guard. */
export interface HostNetworkGuard {
  readonly blocked: readonly BlockedNetworkAttempt[]
  dispose(): void
}

/** Active browser network isolation guard. */
export interface BrowserNetworkGuard {
  readonly blocked: readonly BlockedNetworkAttempt[]
  dispose(): Promise<void>
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost', '0.0.0.0', '::'])

/**
 * Determine whether a hostname is strictly local loopback.
 * @param host - Hostname or IP literal.
 * @returns True when the host resolves only to loopback.
 */
export function isLoopbackHost(host: string | undefined | null): boolean {
  if (host === undefined || host === null || host === '') return true
  const normalized = host.trim().toLowerCase()
  if (LOOPBACK_HOSTS.has(normalized)) return true
  return normalized.endsWith('.localhost') || normalized.startsWith('127.')
}

/**
 * Determine whether a URL is strictly loopback or an in-memory scheme.
 * @param rawUrl - Candidate URL string.
 * @returns True when the URL cannot produce external network egress.
 */
export function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  if (
    rawUrl.startsWith('data:')
    || rawUrl.startsWith('blob:')
    || rawUrl.startsWith('about:')
    || rawUrl.startsWith('chrome-extension:')
    || rawUrl.startsWith('devtools:')
  ) return true
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') return true
    return isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

function blockedError(api: string, target: string): Error {
  const error = Object.assign(
    new Error(`ERR_E2E_EXTERNAL_NETWORK_BLOCKED (${api}): ${target}`),
    { code: 'ERR_E2E_EXTERNAL_NETWORK_BLOCKED' },
  )
  return error
}

interface HttpLikeOptions {
  hostname?: string | null
  host?: string | null
  path?: string
  socketPath?: string
}

function extractHttpTarget(first: unknown, second: unknown): { host: string | undefined; target: string } {
  if (typeof first === 'string') {
    try {
      const parsed = new URL(first)
      return { host: parsed.hostname, target: first }
    } catch {
      return { host: undefined, target: first }
    }
  }
  if (first instanceof URL) {
    return { host: first.hostname, target: first.href }
  }
  const candidate = typeof second === 'object' && second !== null ? second : first
  const options = typeof candidate === 'object' && candidate !== null ? (candidate as HttpLikeOptions) : undefined
  if (options?.socketPath !== undefined) return { host: '127.0.0.1', target: `ipc:${options.socketPath}` }
  const rawHost = options?.hostname ?? options?.host ?? undefined
  const host = typeof rawHost === 'string' ? rawHost.replace(/:\d+$/u, '') : undefined
  return { host, target: `${host ?? 'localhost'}${options?.path ?? ''}` }
}

interface SocketLikeOptions {
  path?: string
  host?: string
  port?: number
}

function extractSocketTarget(args: readonly unknown[]): { host: string | undefined; target: string; isPipe: boolean } {
  const first = args[0]
  if (typeof first === 'string') return { host: undefined, target: `pipe:${first}`, isPipe: true }
  if (Array.isArray(first)) return extractSocketTarget(first)
  if (typeof first === 'object' && first !== null) {
    const opts = first as SocketLikeOptions
    if (typeof opts.path === 'string') return { host: undefined, target: `pipe:${opts.path}`, isPipe: true }
    return { host: opts.host, target: `${opts.host ?? 'localhost'}:${String(opts.port ?? '')}`, isPipe: false }
  }
  const host = typeof args[1] === 'string' ? args[1] : undefined
  return { host, target: `${host ?? 'localhost'}:${String(first ?? '')}`, isPipe: false }
}

/**
 * Install a process-wide loopback-only guard on Node HTTP, HTTPS, fetch, and TCP sockets.
 * Any non-loopback egress attempt is blocked before opening a socket and recorded.
 * @returns Guard handle whose `dispose()` restores every patched API.
 */
export function installHostLoopbackGuard(): HostNetworkGuard {
  const blocked: BlockedNetworkAttempt[] = []
  const origFetch = globalThis.fetch
  const origHttpRequest = http.request
  const origHttpsRequest = https.request
  const origHttpGet = http.get
  const origHttpsGet = https.get
  const origSocketConnect = net.Socket.prototype.connect

  const record = (api: string, target: string): Error => {
    blocked.push({ layer: 'host', api, target })
    return blockedError(api, target)
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    if (!isLoopbackOrLocalUrl(url)) throw record('fetch', url)
    return origFetch(input, init)
  }) as typeof fetch

  const wrapHttp = (
    api: string,
    original: typeof http.request,
    targetObj: typeof http | typeof https,
  ): typeof http.request => ((...args: unknown[]) => {
    const { host, target } = extractHttpTarget(args[0], args[1])
    if (!isLoopbackHost(host)) throw record(api, target)
    return Reflect.apply(original, targetObj, args) as http.ClientRequest
  }) as typeof http.request

  http.request = wrapHttp('http.request', origHttpRequest, http)
  https.request = wrapHttp('https.request', origHttpsRequest, https)
  http.get = wrapHttp('http.get', origHttpGet, http)
  https.get = wrapHttp('https.get', origHttpsGet, https)

  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const { host, target, isPipe } = extractSocketTarget(args)
    if (!isPipe && !isLoopbackHost(host)) {
      const err = record('net.Socket.connect', target)
      queueMicrotask(() => { this.destroy(err) })
      return this
    }
    return Reflect.apply(origSocketConnect, this, args) as net.Socket
  } as typeof net.Socket.prototype.connect

  return {
    blocked,
    dispose(): void {
      globalThis.fetch = origFetch
      http.request = origHttpRequest
      https.request = origHttpsRequest
      http.get = origHttpGet
      https.get = origHttpsGet
      net.Socket.prototype.connect = origSocketConnect
    },
  }
}

/**
 * Install a Chromium route guard that aborts and records any non-loopback browser request.
 * @param context - Playwright browser context to isolate.
 * @returns Guard handle recording blocked browser requests.
 */
export async function installBrowserLoopbackGuard(context: BrowserContext): Promise<BrowserNetworkGuard> {
  const blocked: BlockedNetworkAttempt[] = []
  const handler = async (route: Route): Promise<void> => {
    const url = route.request().url()
    if (isLoopbackOrLocalUrl(url)) {
      await route.continue()
      return
    }
    blocked.push({ layer: 'browser', api: route.request().resourceType(), target: url })
    await route.abort('blockedbyclient')
  }
  await context.route('**/*', handler)
  return {
    blocked,
    async dispose(): Promise<void> {
      await context.unroute('**/*', handler).catch(() => { /* context already closed */ })
    },
  }
}
