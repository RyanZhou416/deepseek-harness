/**
 * Live Session publication for the production compositions in this suite.
 *
 * The Host removed the `SessionStore.create` convenience: a Store-owned Session
 * now starts as `SessionData` the mounted `sessionData` provider created, and
 * goes through `prepare`, `enter` and `announce`. `mountLiveSessions` supplies
 * an in-memory provider for the compositions that never persist, and
 * `createLiveSession` publishes through whichever provider the composition
 * mounted.
 */

import type { Context } from '@deepseek-ai/cordis'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'

/**
 * `ctx.sessionData` whose data stays in memory: no stored Session exists to open.
 */
class MemorySessionData extends SessionDataService {
  protected override createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    return Promise.resolve().then(() => new ArraySessionData(
      checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'),
      this,
    ))
  }

  open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<ReadonlySessionData> {
    return Promise.reject(new Error(`session "${id}" is not stored: this composition keeps its log in memory`))
  }
}

/**
 * Mount the in-memory `sessionData` provider and the real Store these
 * compositions read a live Session from.
 * @param ctx - the composition's context, disposed by the caller.
 * @returns once both services are mounted.
 */
export async function mountLiveSessions(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionData)
  await ctx.plugin(SessionStore)
}

/**
 * Publish one live Session into the already-mounted Store.
 *
 * The data is flushed before publication, so whatever the provider buffered at
 * construction reaches storage before the first appended event, and the entry is
 * closed and detached when `ctx` unloads.
 * @param ctx - context carrying the mounted `sessionData` provider and Store.
 * @param id - identity of the new Session.
 * @param meta - header metadata the caller wants the Session to carry.
 * @returns the announced Session, which accepts appends immediately.
 * @throws when the provider cannot create the data, validation fails, or a
 *   `session/created` listener vetoes publication.
 */
export async function createLiveSession(
  ctx: Context,
  id: SessionId,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const data = await ctx.sessionData.create(id, meta)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  ctx.effect(() => {
    const detach = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
    } catch (error: unknown) {
      detach()
      throw error
    }
    return async () => {
      await data.close()
      detach()
    }
  }, 'test.createLiveSession()')
  return session
}
