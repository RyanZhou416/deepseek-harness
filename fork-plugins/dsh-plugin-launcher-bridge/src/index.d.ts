import type { Context } from '@deepseek-ai/cordis'
import type Schema from '@deepseek-ai/schemastery'

export declare const name = 'launcher-bridge'
export declare const inject: readonly ['webServer', 'agents', 'sessionController', 'jobs', 'shellEnv']

export interface Config {
  /** Base loopback HTTP route prefix registered on WebServer. */
  path: string
  /** Optional absolute path storing the HMAC secret so tickets survive Host restarts. */
  secretFile?: string
  /** Ticket lifetime in milliseconds. */
  ticketTtlMs: number
  /** Maximum JSON callback body size in bytes. */
  maxBodyBytes: number
}

export declare const Config: Schema<Partial<Config>, Config>
export declare function mintSessionTicket(sessionId: string, secret: Buffer, nowMs?: number, ttlMs?: number): string
export declare function verifySessionTicket(ticket: string, secret: Buffer, nowMs?: number): { readonly sessionId: string; readonly iat: number; readonly exp: number }
export declare function apply(ctx: Context, config?: Partial<Config>): void
