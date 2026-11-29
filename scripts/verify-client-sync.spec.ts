import { describe, expect, it } from 'vitest'
import { auditClientSources } from './verify-client-sync.ts'

const PKG = 'packages/client/ui-fixture'

/** Audit one Client file of the fixture package. */
function audit(text: string, file = `${PKG}/src/client/index.ts`) {
  return auditClientSources([{ file, text }])
}

function ids(text: string, file?: string): string[] {
  return audit(text, file).findings.map(finding => finding.id)
}

describe('verify-client-sync', () => {
  it('rejects a read made only at mount, which never refreshes', () => {
    expect(ids('export function apply(ctx) { void ctx.remote.settings.describe() }'))
      .toEqual([`stale-read:${PKG}:settings.describe`])
  })

  it('accepts a read reached from connection/reset, polling, a stream opener, or a render path', () => {
    expect(ids(`export function apply(ctx) {
      const load = () => ctx.remote.settings.describe()
      ctx.on('connection/reset', () => { void load() })
    }`)).toEqual([])
    expect(ids('export function apply(ctx) { setInterval(() => { void ctx.remote.schedule.catalog() }, 1000) }')).toEqual([])
    expect(ids(`export function apply(ctx) {
      ctx.remote.$stream({ name: 'jobs', open: signal => ctx.remote.job.list({}, signal), ended: () => new Error('ended') })
    }`)).toEqual([])
    expect(ids('export function Panel({ remote }) { return remote.workspaceFiles.stat(\'s\', \'p\') }', `${PKG}/src/client/Panel.tsx`)).toEqual([])
  })

  it('rejects a read refreshed by events but not by reset, and accepts one whose owner also resets', () => {
    expect(ids(`export function apply(ctx) {
      const load = () => ctx.remote.goals.get('s')
      ctx.remote.$on('goal/activation-changed', () => { void load() })
    }`)).toEqual([`events-without-reset:${PKG}:goals.get`])
    expect(ids(`export function apply(ctx) {
      return {
        getGoal: () => ctx.remote.goals.get('s'),
        subscribeActivation: listener => ctx.remote.$on('goal/activation-changed', listener),
        subscribeReset: listener => ctx.on('connection/reset', listener),
      }
    }`)).toEqual([])
  })

  it('covers a class whose constructor resets the collaborator that re-reads lazily', () => {
    expect(ids(`export class Commands {
      constructor(ctx) {
        this.directory = new Directory(async session => ctx.remote.commands.list(session))
        ctx.on('connection/reset', () => { this.directory.resetConnected() })
      }
    }`)).toEqual([])
  })

  it('rejects a generated stream used outside a supervised stream and accepts a journal subclass opener', () => {
    expect(ids(`export function apply(ctx) {
      void (async () => { for await (const frame of ctx.remote.band.watchBand('s')) frame })()
    }`)).toEqual([`unsupervised-stream:${PKG}:band.watchBand`])
    expect(ids(`export class Journal extends RemoteJournalStream {
      async * follow(request, signal) { yield * this.remote.session.follow(request, signal) }
    }`)).toEqual([])
  })

  it('rejects a write in a package with no refresh path and accepts one followed by a read', () => {
    expect(ids('export function apply(ctx) { return { save: () => ctx.remote.notes.save(\'x\') } }'))
      .toEqual([`write-without-refresh:${PKG}:notes.save`])
    expect(ids(`export function apply(ctx) {
      async function load() { return ctx.remote.notes.list() }
      async function run(action) { await action(); await load() }
      return { save: () => run(() => ctx.remote.notes.save('x')), Panel: () => load() }
    }`)).not.toContain(`write-without-refresh:${PKG}:notes.save`)
  })

  it('rejects a stream failure handler that asks for a page reload', () => {
    expect(ids(`export function apply(ctx) {
      return new RemoteSnapshotStream(stream, { failed: () => { log('stream failed; reload the page to reconnect') } })
    }`)).toEqual([`stream-gives-up:${PKG}/src/client/index.ts`])
  })

  it('reports where each call is reached from', () => {
    expect(audit('export function apply(ctx) { ctx.on(\'connection/reset\', () => ctx.remote.settings.describe()) }').lines)
      .toEqual([`${PKG} read settings.describe @ ${PKG}/src/client/index.ts:1 <- reset`])
  })
})
