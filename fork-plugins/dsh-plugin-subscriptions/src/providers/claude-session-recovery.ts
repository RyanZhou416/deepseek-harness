/**
 * Durable per-session recovery state for the Claude wire route.
 *
 * A tool or system-prompt change invalidates the provider's preserved thinking
 * blocks for every earlier turn, so the next request fails its prefix check.
 * Recovery is one explicit request that asks the provider to drop those blocks,
 * followed by a recorded message boundary: every later request omits thinking
 * blocks at or before it, while newer blocks keep travelling as the provider
 * returned them. Nothing here touches the Session log or a model choice.
 *
 * The file is a sibling of `auth.json`; an absent file means no session has been
 * recovered yet, and a malformed file fails loud because it is this plugin's own
 * state rather than untrusted user input.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** One session's recovery state, as the request path reads it. */
export interface ClaudeRecoveryState {
  /** Whether the next request should ask the provider to drop the stale blocks. */
  readonly armed: boolean
  /** Last message id whose thinking blocks belong to the replaced prefix. */
  readonly boundary?: string
}

/** The read/write face the Claude adapter consumes; the store owns persistence. */
export interface ClaudeRecoveryPort {
  /** Read one session's state; an unknown session is neither armed nor bounded. */
  state(sessionId: string): ClaudeRecoveryState
  /** Record the boundary the successful recovery request ended at. */
  complete(sessionId: string, boundary: string): void
}

/** The endpoint's write face: arm one session for its next request. */
export interface ClaudeRecoveryController {
  /** Arm one session; a later `complete` records the boundary. */
  arm(sessionId: string): void
}

interface StoredSession {
  armed: boolean
  boundary?: string
}

interface StoredFile {
  version: 1
  sessions: Record<string, StoredSession>
}

const FILE_VERSION = 1

/**
 * File-backed recovery state owned by the Host plugin.
 *
 * The whole file is small and written only by an explicit user action or by one
 * successful recovery request, so it is rewritten atomically enough for its
 * purpose (a temp file renamed over the old one) rather than journaled.
 */
export class ClaudeSessionRecovery implements ClaudeRecoveryPort, ClaudeRecoveryController {
  private readonly sessions = new Map<string, StoredSession>()

  /**
   * @param path - state file path; defaults beside `auth.json`.
   */
  constructor(private readonly path: string = dshHomePath('plugins', 'subscriptions', 'claude-session-recovery.json')) {
    this.load()
  }

  /** {@inheritDoc ClaudeRecoveryController.arm} */
  arm(sessionId: string): void {
    const current = this.sessions.get(sessionId)
    this.sessions.set(sessionId, { armed: true, ...current?.boundary === undefined ? {} : { boundary: current.boundary } })
    this.save()
  }

  /** {@inheritDoc ClaudeRecoveryPort.state} */
  state(sessionId: string): ClaudeRecoveryState {
    const entry = this.sessions.get(sessionId)
    if (entry === undefined) return { armed: false }
    return { armed: entry.armed, ...entry.boundary === undefined ? {} : { boundary: entry.boundary } }
  }

  /** {@inheritDoc ClaudeRecoveryPort.complete} */
  complete(sessionId: string, boundary: string): void {
    this.sessions.set(sessionId, { armed: false, boundary })
    this.save()
  }

  private load(): void {
    if (!existsSync(this.path)) return
    const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('dsh-plugin-subscriptions: claude recovery state is not an object')
    }
    const record = parsed as Record<string, unknown>
    if (record.version !== FILE_VERSION) {
      throw new Error(`dsh-plugin-subscriptions: claude recovery state version ${String(record.version)} is not supported`)
    }
    const sessions = record.sessions
    if (typeof sessions !== 'object' || sessions === null || Array.isArray(sessions)) {
      throw new Error('dsh-plugin-subscriptions: claude recovery state sessions is not an object')
    }
    for (const [sessionId, value] of Object.entries(sessions)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const entry = value as Record<string, unknown>
      const armed = entry.armed === true
      const boundary = typeof entry.boundary === 'string' && entry.boundary.length > 0 ? entry.boundary : undefined
      if (!armed && boundary === undefined) continue
      this.sessions.set(sessionId, { armed, ...boundary === undefined ? {} : { boundary } })
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const file: StoredFile = {
      version: FILE_VERSION,
      sessions: Object.fromEntries(this.sessions),
    }
    const temporary = `${this.path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    renameSync(temporary, this.path)
  }
}
