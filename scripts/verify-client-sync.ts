/**
 * Verify that every Client read of Host state has a refresh path and every Client write has a confirmation path.
 *
 * Forwarded events (`ctx.remote.$on`) are not replayed after a reconnect, and a one-shot Remote read never changes by
 * itself. For every Remote call in Client sources this audit builds a name-based call graph per package (TypeScript
 * AST) and reports how the call is reached:
 * - `reset`: from a `connection/reset` listener or a Connection generation subscription;
 * - `event:<name>`: from a `$on(name)` listener;
 * - `poll`, `stream`, `access`: from `setInterval`, an opening-baseline stream, or an access-change wait;
 * - `ui`: from a React render path, hook, or JSX handler, so the value is read when it is shown or used.
 * A trigger reaching any member of a class or object literal also covers the reads of its other members: such an owner
 * holds the state the trigger invalidates and re-reads it lazily.
 * A read reached only at mount time is a `stale-read` finding. A read reached from events but not from reset is a
 * `events-without-reset` finding (events missed while disconnected stay lost). A write whose enclosing callable reaches
 * no read and whose package has no event, stream, reset, or Session projection is a `write-without-refresh` finding.
 * A stream `failed` handler that asks the user to reload is a `stream-gives-up` finding, and a generated stream method
 * called outside a supervised stream (`$stream`, `RemoteSnapshotStream`, `RemoteJournalStream`) is an
 * `unsupervised-stream` finding: it ends for good on a carrier loss.
 *
 * `scripts/verify-client-sync.allow.json` maps reviewed finding ids to the reason they are safe. The check fails
 * on a finding not recorded there and on a recorded id that no longer occurs; `--verbose` also lists every call.
 *
 * Usage: `node_modules/.bin/tsx scripts/verify-client-sync.ts [--verbose]`
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'

const ROOT = join(import.meta.dirname, '..')
const ALLOW_FILE = join(ROOT, 'scripts', 'verify-client-sync.allow.json')

/** Method names that read Host state without changing it. */
const READ_VERB = new RegExp(`^(${[
  'get', 'list', 'read', 'catalog', 'describe', 'status', 'snapshot', 'state', 'load', 'fetch', 'query', 'inspect', 'info',
  'current', 'inventory', 'availability', 'stat', 'search', 'history', 'preview', 'resolve', 'discover', 'probe', 'fastest',
  'limits', 'deliveryLimits', 'modelCatalog', 'page', 'changes', 'count', 'summary', 'show', 'check', 'watchPolicy',
  'generation', 'render', 'candidates', 'canOpen', 'workspacePathApplications', 'hasRunning', 'projections', 'projectionPage',
  'changesLens',
].join('|')})`, 'u')
/** Generated stream methods: they open with a baseline and keep it current. */
const STREAM_METHOD = /^(follow|control|watch|subscribe|stream)/u
/** JSX attributes and hook calls that run when a value is shown or used. */
const UI_HANDLER = /^on[A-Z]/u
const UI_HOOK = /^use[A-Z]/u

type Trigger = 'reset' | 'poll' | 'stream' | 'access' | 'ui' | `event:${string}`

interface Callable {
  readonly name: string
  readonly calls: Set<string>
  readonly triggers: Set<Trigger>
  /** Class or object literal holding this callable; its members share the state a trigger invalidates. */
  owner?: string
  /** For a callback argument, the name of the function it is passed to. */
  passedTo?: string
}

interface RemoteCall {
  readonly file: string
  readonly line: number
  readonly method: string
  readonly kind: 'read' | 'write' | 'stream'
  /** Callables enclosing the call, innermost first. */
  readonly enclosing: string[]
}

interface PackageModel {
  readonly name: string
  readonly callables: Map<string, Callable>
  readonly calls: RemoteCall[]
  readonly usesSessionState: boolean
  readonly hasRefresh: boolean
  readonly givesUp: string[]
}

function clientFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '--', 'packages', 'fork-plugins'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\n').filter(file => /\.(ts|tsx)$/u.test(file)
    && !/\.d\.ts$|\/tests?\/|\.spec\.|\.test\.|\/__tests__\//u.test(file)
    && /\/src\/(client\/|client\.tsx?$)/u.test(file))
}

function packageOf(file: string): string {
  const parts = file.split('/')
  return parts[0] === 'packages' ? parts.slice(0, 3).join('/') : parts.slice(0, 2).join('/')
}

/** Name of a callable node: function, method, or a function assigned to a variable or property. */
function callableName(node: ts.Node, file: string): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined) return node.name.getText()
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return node.name.getText()
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
      return parent.name.getText()
    }
    // Anonymous callbacks get a per-site name; triggers attach to it directly.
    return `${file}:${node.getStart()}`
  }
  return undefined
}

/** The trigger an anonymous callback passed as an argument represents, if any. */
function triggerOfArgument(call: ts.CallExpression, arg: ts.Node): Trigger | undefined {
  const callee = call.expression.getText()
  const first = call.arguments[0]
  const literal = first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined
  if (/\.\$on$/u.test(callee) && literal !== undefined && arg !== first) return `event:${literal}`
  if (/(^|\.)on$/u.test(callee) && literal === 'connection/reset') return 'reset'
  if (/generation\.subscribe$/u.test(callee)) return 'reset'
  if (/(^|\.)(setInterval)$/u.test(callee)) return 'poll'
  if (/whenAccess$/u.test(callee)) return 'access'
  if (UI_HOOK.test(callee.split('.').at(-1) ?? '')) return 'ui'
  return undefined
}

/** One Client source file: repository-relative POSIX path and text. */
export interface ClientSource {
  readonly file: string
  readonly text: string
}

function modelPackages(sources: readonly ClientSource[]): Map<string, PackageModel> {
  const models = new Map<string, PackageModel>()
  for (const { file, text } of sources) {
    const name = packageOf(file)
    let model = models.get(name)
    if (model === undefined) {
      model = { name, callables: new Map(), calls: [], usesSessionState: false, hasRefresh: false, givesUp: [] }
      models.set(name, model)
    }
    if (/\buseProjection\b|\buseSession[A-Z]\w*\(|projectionStore|sessionProjection/u.test(text)) {
      (model as { usesSessionState: boolean }).usesSessionState = true
    }
    if (/\$on\(|connection\/reset|generation\.subscribe|setInterval\(|RemoteSnapshotStream|RemoteJournalStream|\$stream/u.test(text)) {
      (model as { hasRefresh: boolean }).hasRefresh = true
    }
    for (const match of text.matchAll(/failed\s*[:(][^]{0,400}?reload the page/giu)) {
      model.givesUp.push(`${file}:${text.slice(0, match.index).split('\n').length}`)
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const module = `${file}#module`
    const callableOf = (key: string): Callable => {
      let callable = model.callables.get(key)
      if (callable === undefined) {
        callable = { name: key, calls: new Set(), triggers: new Set() }
        model.callables.set(key, callable)
      }
      return callable
    }
    callableOf(module)
    const visit = (node: ts.Node, stack: string[]): void => {
      let next = stack
      const own = callableName(node, file)
      if (own !== undefined) {
        next = [own, ...stack]
        const callable = callableOf(own)
        let holder: ts.Node | undefined = node.parent
        // A constructor is transparent: callbacks it passes to collaborators belong to its class.
        while (holder !== undefined && !ts.isClassLike(holder) && !ts.isObjectLiteralExpression(holder)
          && (!ts.isFunctionLike(holder) || ts.isConstructorDeclaration(holder))) holder = holder.parent
        if (holder !== undefined && (ts.isClassLike(holder) || ts.isObjectLiteralExpression(holder))) {
          callable.owner ??= `${file}#owner:${holder.getStart()}`
        }
        const parent = node.parent
        // A JSX handler, a hook argument, or a function component's render path runs when the value is shown or used.
        if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent) && UI_HANDLER.test(parent.parent.name.getText())) {
          callable.triggers.add('ui')
        }
        if (ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)) {
          const target = parent.expression
          callable.passedTo = ts.isPropertyAccessExpression(target) ? target.name.getText() : target.getText()
          const trigger = triggerOfArgument(parent, node)
          if (trigger !== undefined) callable.triggers.add(trigger)
        }
        if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(parent)) && /^[A-Z]/u.test(own) && file.endsWith('.tsx')) {
          callable.triggers.add('ui')
        }
        if (/^use[A-Z]/u.test(own)) callable.triggers.add('ui')
        // A generation opener of a supervised journal or snapshot stream subclass reopens like an `open` option.
        if (ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)
          && node.parent.heritageClauses?.some(clause => /RemoteJournalStream|RemoteSnapshotStream/u.test(clause.getText())) === true) {
          callable.triggers.add('stream')
        }
        // An opener in the options of a supervised stream reopens with a fresh baseline after every interruption.
        if (ts.isPropertyAssignment(parent) && ts.isObjectLiteralExpression(parent.parent)) {
          const options = parent.parent.parent
          if ((ts.isCallExpression(options) || ts.isNewExpression(options))
            && /\$stream$|RemoteSnapshotStream$|RemoteJournalStream$/u.test(options.expression.getText())) {
            callable.triggers.add('stream')
          }
        }
      }
      if (ts.isCallExpression(node)) {
        const expr = node.expression
        const callee = ts.isPropertyAccessExpression(expr) ? expr.name.getText() : ts.isIdentifier(expr) ? expr.getText() : undefined
        const current = callableOf(next[0] ?? module)
        if (callee !== undefined) current.calls.add(callee)
        // A named function passed to a trigger registration is reached from that trigger.
        for (const arg of node.arguments) {
          if (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg)) {
            const trigger = triggerOfArgument(node, arg)
            const target = ts.isIdentifier(arg) ? arg.getText() : arg.name.getText()
            if (trigger !== undefined) callableOf(`${file}#trigger:${node.getStart()}`).triggers.add(trigger)
            if (trigger !== undefined) callableOf(`${file}#trigger:${node.getStart()}`).calls.add(target)
            // The registering callable subscribes its owner's state to this trigger.
            if (trigger !== undefined && next[0] !== undefined) callableOf(next[0]).triggers.add(trigger)
          }
        }
        const remote = /\bremotes?\??\.(?<namespace>[a-zA-Z]+)\??\.(?<member>[a-zA-Z]+)$/u.exec(expr.getText().replace(/\s+/gu, ''))
        const { namespace = '$', member = '' } = remote?.groups ?? {}
        if (!namespace.startsWith('$')) {
          const kind = STREAM_METHOD.test(member) ? 'stream' : READ_VERB.test(member) ? 'read' : 'write'
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          model.calls.push({ file, line, method: `${namespace}.${member}`, kind, enclosing: next.length > 0 ? next : [module] })
        }
      }
      if (ts.isNewExpression(node) && /RemoteSnapshotStream|RemoteJournalStream/u.test(node.expression.getText())) {
        callableOf(next[0] ?? module).triggers.add('stream')
      }
      ts.forEachChild(node, (child) => { visit(child, next) })
    }
    visit(source, [])
  }
  return models
}

/** Append one value to a multimap entry. */
function pushTo<Value>(map: Map<string, Value[]>, key: string, value: Value): void {
  const values = map.get(key)
  if (values === undefined) map.set(key, [value])
  else values.push(value)
}

/** Every trigger from which `target` is reachable through the package call graph. */
function triggersReaching(model: PackageModel, target: string[]): Set<Trigger> {
  const reverse = new Map<string, string[]>()
  for (const callable of model.callables.values()) {
    for (const call of callable.calls) {
      for (const candidate of model.callables.keys()) {
        if (candidate === call || candidate.endsWith(`:${call}`)) pushTo(reverse, candidate, callable.name)
      }
      pushTo(reverse, call, callable.name)
    }
  }
  const reach = (start: string[]): { triggers: Set<Trigger>; seen: Set<string> } => {
    const triggers = new Set<Trigger>()
    const seen = new Set<string>()
    const queue = [...start]
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      if (seen.has(key)) continue
      seen.add(key)
      for (const trigger of model.callables.get(key)?.triggers ?? []) triggers.add(trigger)
      for (const caller of reverse.get(key) ?? []) queue.push(caller)
    }
    return { triggers, seen }
  }
  const direct = reach(target)
  const owners = new Set([...direct.seen].flatMap(key => model.callables.get(key)?.owner ?? []))
  const siblings = [...model.callables.values()].filter(callable => callable.owner !== undefined && owners.has(callable.owner))
  for (const sibling of siblings) {
    for (const trigger of reach([sibling.name]).triggers) direct.triggers.add(trigger)
  }
  return direct.triggers
}

/**
 * Whether a write's enclosing callables, or the functions its callback is passed to, reach a Remote read through
 * direct calls, so the write is followed by a re-read of Host state.
 */
function reachesRead(model: PackageModel, enclosing: string[]): boolean {
  const reading = new Set(model.calls.filter(call => call.kind !== 'write').map(call => call.enclosing[0]))
  const byName = new Map<string, Callable[]>()
  for (const callable of model.callables.values()) pushTo(byName, callable.name, callable)
  const start = [...enclosing, ...enclosing.flatMap(name => model.callables.get(name)?.passedTo ?? [])]
  const seen = new Set<string>()
  const queue = [...start]
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    if (seen.has(name)) continue
    seen.add(name)
    if (reading.has(name) && !enclosing.includes(name)) return true
    for (const callable of byName.get(name) ?? []) for (const next of callable.calls) queue.push(next)
  }
  return false
}

/** One finding: a stable id for the allowlist and the source locations it covers. */
export interface ClientSyncFinding {
  readonly id: string
  readonly detail: string
}

type Finding = ClientSyncFinding

/**
 * Audit Client sources.
 * @param sources - Client source files of every package to audit.
 * @returns the findings and one line per Remote call naming how it is reached.
 */
export function auditClientSources(sources: readonly ClientSource[]): { findings: ClientSyncFinding[]; lines: string[] } {
  const findings: Finding[] = []
  const lines: string[] = []
  for (const model of [...modelPackages(sources).values()].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const call of model.calls) {
      const triggers = triggersReaching(model, call.enclosing)
      const where = `${call.file}:${call.line}`
      const rereads = call.kind === 'write' && (reachesRead(model, call.enclosing)
        || model.calls.some(other => other.kind === 'read' && other.line > call.line && other.file === call.file && other.enclosing[0] === call.enclosing[0]))
      lines.push(`${model.name} ${call.kind}${rereads ? '+reread' : ''} ${call.method} @ ${where} <- ${[...triggers].sort().join(',') || 'mount'}`)
      if (call.kind === 'read') {
        const events = [...triggers].filter(trigger => trigger.startsWith('event:'))
        const refreshed = [...triggers].some(trigger => trigger !== 'access' && !trigger.startsWith('event:'))
        if (triggers.size === 0 || (triggers.size === 1 && triggers.has('access'))) {
          findings.push({ id: `stale-read:${model.name}:${call.method}`, detail: where })
        } else if (events.length > 0 && !refreshed) {
          findings.push({ id: `events-without-reset:${model.name}:${call.method}`, detail: `${where} (${events.join(', ')})` })
        }
      } else if (call.kind === 'stream') {
        // A raw generated stream ends for good on a carrier loss; a supervised stream reopens with a fresh baseline.
        if (!triggers.has('stream')) findings.push({ id: `unsupervised-stream:${model.name}:${call.method}`, detail: where })
      } else if (call.kind === 'write') {
        if (!rereads && !model.hasRefresh && !model.usesSessionState) {
          findings.push({ id: `write-without-refresh:${model.name}:${call.method}`, detail: where })
        }
      }
    }
    for (const where of model.givesUp) findings.push({ id: `stream-gives-up:${where.replace(/:\d+$/u, '')}`, detail: where })
  }
  const unique = new Map<string, Finding>()
  for (const finding of findings) {
    const known = unique.get(finding.id)
    unique.set(finding.id, known === undefined ? finding : { id: finding.id, detail: `${known.detail}; ${finding.detail}` })
  }
  return { findings: [...unique.values()].sort((a, b) => a.id.localeCompare(b.id)), lines }
}

/** Fewer Remote calls than this means the Client corpus was narrowed by a discovery change, not that calls vanished. */
const MIN_REMOTE_CALLS = 150

function main(): void {
  const sources = clientFiles().flatMap((file) => {
    const path = join(ROOT, file)
    return existsSync(path) ? [{ file, text: readFileSync(path, 'utf8') }] : []
  })
  const { findings, lines } = auditClientSources(sources)
  if (lines.length < MIN_REMOTE_CALLS) {
    console.error(`verify-client-sync: only ${lines.length} Remote call(s) found; Client source discovery is narrowed`)
    process.exitCode = 1
    return
  }
  if (process.argv.includes('--verbose')) for (const line of lines) console.log(line)
  const allowed = existsSync(ALLOW_FILE) ? JSON.parse(readFileSync(ALLOW_FILE, 'utf8')) as Record<string, string> : {}
  const unexpected = findings.filter(finding => !Object.hasOwn(allowed, finding.id))
  const stale = Object.keys(allowed).filter(id => !findings.some(finding => finding.id === id))
  console.log(`verify-client-sync: ${lines.length} Remote call(s), ${findings.length} finding(s), ${unexpected.length} unreviewed`)
  for (const finding of unexpected) console.log(`- ${finding.id}\n    ${finding.detail}`)
  for (const id of stale) console.log(`- allowlist entry no longer found: ${id}`)
  if (unexpected.length > 0 || stale.length > 0) process.exitCode = 1
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
