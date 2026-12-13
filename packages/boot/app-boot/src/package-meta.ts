/** Read plugin display text and icons through exported resources without evaluating plugin code. */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { access, readdir, readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModuleLoader } from '@deepseek-ai/cordis-plugin-loader'
import type { LocalizedText, PluginLocalizedMeta } from '@deepseek-ai/dsh-package-manifest'
import { barePackageName } from './profile-resolution/resolver.ts'
import { realModuleFile } from './profile-resolution/legacy-links.ts'

const LANGUAGE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

type DisplayFields = Record<'title' | 'description', string | undefined>

/** Pre-resolved package manifest facts supplied by {@link PluginPackages} to avoid redundant ESM resolver trips. */
export interface ResolvedPackageHint {
  readonly dir: string
  readonly manifestPath: string
  readonly manifest: Record<string, unknown>
}

type SimpleExportLookup =
  | { readonly hit: true; readonly path: string | undefined }
  | { readonly hit: false }

/** Maximum raw icon bytes admitted to plugin metadata. */
const MAX_ICON_BYTES = 256 * 1024
const ICON_MEDIA_TYPES = new Map([
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
])

function isSafeRelativeExportTarget(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('./') && !value.includes('..') && !value.includes('\\')
}

/**
 * Resolve one package subpath directly from a plain string/null `exports` map when exact Node ESM
 * semantics are statically decidable without invoking `ModuleLoader.resolveSync`.
 * Returns `{ hit: false }` for missing, conditional, array, or non-trivial exports so the caller
 * falls back to the full Node module resolver.
 */
function resolveFromSimpleExports(
  pkg: ResolvedPackageHint,
  subpath: string,
  skipExistsCheck = false,
): SimpleExportLookup {
  const rawExports = pkg.manifest.exports
  if (typeof rawExports !== 'object' || rawExports === null || Array.isArray(rawExports)) {
    return { hit: false }
  }
  const exportsMap = rawExports as Record<string, unknown>
  const keys = Object.keys(exportsMap)
  // Conditional root exports (e.g. { import: ... }) use non-dot keys; delegate to Node.
  if (keys.some(key => !key.startsWith('.'))) return { hit: false }

  if (Object.hasOwn(exportsMap, subpath)) {
    const target = exportsMap[subpath]
    if (target === null) return { hit: true, path: undefined }
    if (!isSafeRelativeExportTarget(target) || target.includes('*')) return { hit: false }
    const candidate = join(pkg.dir, target)
    return { hit: true, path: skipExistsCheck || existsSync(candidate) ? candidate : undefined }
  }

  // Node ESM pattern-key precedence: longest prefix, then longest suffix.
  let bestKey: string | undefined
  let bestPrefixLen = -1
  let bestSuffixLen = -1
  let bestMatch = ''
  for (const key of keys) {
    const star = key.indexOf('*')
    if (star === -1 || key.indexOf('*', star + 1) !== -1) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (subpath.length < prefix.length + suffix.length) continue
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
    if (prefix.length > bestPrefixLen || (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen)) {
      bestKey = key
      bestPrefixLen = prefix.length
      bestSuffixLen = suffix.length
      bestMatch = subpath.slice(prefix.length, subpath.length - suffix.length)
    }
  }
  if (bestKey === undefined) return { hit: true, path: undefined }
  const target = exportsMap[bestKey]
  if (target === null) return { hit: true, path: undefined }
  if (!isSafeRelativeExportTarget(target)) return { hit: false }
  const targetStar = target.indexOf('*')
  if (targetStar === -1 || target.indexOf('*', targetStar + 1) !== -1) return { hit: false }
  if (bestMatch.includes('..') || bestMatch.includes('\\')) return { hit: false }
  const candidate = join(pkg.dir, target.replace('*', bestMatch))
  return { hit: true, path: skipExistsCheck || existsSync(candidate) ? candidate : undefined }
}

function subpathOf(specifier: string, packageName: string, tail: string): string {
  const base = specifier === packageName ? '.' : `./${specifier.slice(packageName.length + 1)}`
  return `${base}/${tail}`
}

function iconOf(
  specifier: string, packageName: string, parentURL: string, manifestPath: string | undefined, value: unknown,
  pkg?: ResolvedPackageHint,
): string | undefined {
  const icon = manifestPath === undefined ? undefined : textOf(value, `${manifestPath}: icon`)
  let target: string
  // Diagnostics name the file the author edits: the declaring manifest or the exported image.
  let label: string
  if (manifestPath !== undefined && icon !== undefined) {
    if (isAbsolute(icon) || win32.isAbsolute(icon) || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(icon)) {
      throw new Error(`${manifestPath}: icon must be a relative file path`)
    }
    label = manifestPath
    const root = realpathSync(dirname(manifestPath))
    target = resolve(root, icon)
    const local = relative(root, realModuleFile(target))
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error(`${label}: icon must remain inside its manifest directory`)
    }
  } else {
    const exported = optionalResourcePath(`${specifier}/icon`, parentURL, pkg, subpathOf(specifier, packageName, 'icon'))
    if (exported === undefined) return undefined
    target = label = exported
    assertPackageOwned(realModuleFile(target), packageName)
  }
  const mediaType = ICON_MEDIA_TYPES.get(extname(target).toLowerCase())
  if (mediaType === undefined) throw new Error(`${label}: icon must be SVG, PNG, JPEG, or WebP`)
  const file = realModuleFile(target)
  const stat = statSync(file)
  if (!stat.isFile()) throw new Error(`${label}: icon must be a regular file`)
  if (stat.size > MAX_ICON_BYTES) throw new Error(`${label}: icon exceeds 256 KiB`)
  const bytes = readFileSync(file)
  if (bytes.length > MAX_ICON_BYTES) throw new Error(`${label}: icon exceeds 256 KiB`)
  return `data:${mediaType};base64,${bytes.toString('base64')}`
}

/** Require an ancestor of the real file whose package.json names the owning package. */
function assertPackageOwned(file: string, name: string): void {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const manifest = join(directory, 'package.json')
    if (existsSync(manifest) && readObject(manifest).name === name) return
    if (dirname(directory) === directory) throw new Error(`${file}: icon must remain inside its package directory`)
  }
}

/**
 * Resolve a plugin resource through the active Node ESM resolver without evaluating it.
 * @param specifier - plugin module or exported resource specifier.
 * @param parentURL - owning module-resolution base.
 * @returns the local filesystem path selected by Node and the active profile.
 * @throws when the resolver is unavailable or the resource cannot resolve to a local file.
 */
export function resolvePluginResource(specifier: string, parentURL: string): string {
  const loader = ModuleLoader.fromInternal()
  if (loader === undefined) throw new Error('Plugin metadata requires the Node module resolver')
  const result = loader.version === 'v2'
    ? loader.resolveSync(parentURL, { specifier, attributes: {} })
    : loader.resolveSync(specifier, parentURL, {})
  return fileURLToPath(result.url)
}

function missingResource(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || code === 'ERR_MODULE_NOT_FOUND'
    || code === 'MODULE_NOT_FOUND' || code === 'ENOENT' || code === 'ENOTDIR'
}

function optionalResourcePath(
  specifier: string, parentURL: string, pkg?: ResolvedPackageHint, subpath?: string,
): string | undefined {
  if (pkg !== undefined && subpath !== undefined) {
    const direct = resolveFromSimpleExports(pkg, subpath)
    if (direct.hit) return direct.path
  }
  try {
    return resolvePluginResource(specifier, parentURL)
  } catch (error) {
    if (missingResource(error)) return undefined
    throw error
  }
}

function objectOf(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`)
  }
  return value as Record<string, unknown>
}

function textOf(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${path} must be a non-empty string`)
  return value
}

function readObject(file: string): Record<string, unknown> {
  let contents: unknown
  try {
    contents = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file}: ${String(error)}`)
  }
  return objectOf(contents, file)
}

function fallbackText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function parseLocaleFiles(
  localeDir: string,
  entries: readonly { readonly name: string }[],
  specifier: string,
  packageName: string,
  parentURL: string,
  pkg?: ResolvedPackageHint,
): { readonly id: string; readonly file: string }[] {
  const files: { readonly id: string; readonly file: string }[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue
    const resource = `${specifier}/locale/${entry.name}`
    const language = entry.name.slice(0, -5)
    if (!LANGUAGE_ID.test(language)) throw new Error(`${resource} must use a language id as its filename`)
    const id = language.toLowerCase()
    if (seen.has(id)) throw new Error(`${resource} duplicates locale ${id}`)
    seen.add(id)
    let file: string
    if (pkg !== undefined) {
      const direct = resolveFromSimpleExports(pkg, subpathOf(specifier, packageName, `locale/${entry.name}`), true)
      file = direct.hit && direct.path !== undefined ? direct.path : resolvePluginResource(resource, parentURL)
    } else {
      file = resolvePluginResource(resource, parentURL)
    }
    if (dirname(file) !== localeDir) {
      throw new Error(`${resource}: ${file} must share the English locale directory ${localeDir}`)
    }
    files.push({ id, file })
  }
  return files
}

function displayFieldsOf(file: string, parsed: Record<string, unknown>): DisplayFields {
  const meta = parsed.meta === undefined ? undefined : objectOf(parsed.meta, `${file}: meta`)
  return {
    title: textOf(meta?.title, `${file}: meta.title`),
    description: textOf(meta?.description, `${file}: meta.description`),
  }
}

function dictionariesOf(
  englishPath: string, specifier: string, packageName: string, parentURL: string, pkg?: ResolvedPackageHint,
): Map<string, DisplayFields> {
  const localeDir = dirname(englishPath)
  const files = parseLocaleFiles(localeDir, readdirSync(localeDir, { withFileTypes: true }), specifier, packageName, parentURL, pkg)
  return new Map(files.map(({ id, file }) => [id, displayFieldsOf(file, readObject(file))]))
}

async function readObjectAsync(file: string): Promise<Record<string, unknown>> {
  let contents: unknown
  try {
    contents = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file}: ${String(error)}`)
  }
  return objectOf(contents, file)
}

async function dictionariesOfAsync(
  englishPath: string, specifier: string, packageName: string, parentURL: string, pkg?: ResolvedPackageHint,
): Promise<Map<string, DisplayFields>> {
  const localeDir = dirname(englishPath)
  const files = parseLocaleFiles(localeDir, await readdir(localeDir, { withFileTypes: true }), specifier, packageName, parentURL, pkg)
  const parsedEntries = await Promise.all(files.map(async ({ id, file }) =>
    [id, displayFieldsOf(file, await readObjectAsync(file))] as const,
  ))
  return new Map(parsedEntries)
}

function assemblePluginMeta(
  specifier: string,
  packageName: string,
  parentURL: string,
  dictionaries: Map<string, DisplayFields>,
  manifestPath: string | undefined,
  manifest: Record<string, unknown> | undefined,
  pkg?: ResolvedPackageHint,
): PluginLocalizedMeta | undefined {
  const title = localizedText('title', dictionaries, fallbackText(manifest?.name), specifier)
  const description = localizedText('description', dictionaries, fallbackText(manifest?.description), '')
  const text = {
    ...title === undefined ? {} : { title },
    ...description === undefined ? {} : { description },
  }
  let icon: string | undefined
  try {
    icon = iconOf(specifier, packageName, parentURL, manifestPath, manifest?.icon, pkg)
  } catch (error) {
    return { ...text, error: `Plugin metadata for ${specifier}: ${String(error)}` }
  }
  if (title === undefined && description === undefined && icon === undefined) return undefined
  return { ...text, ...icon === undefined ? {} : { icon } }
}

function localizedText(
  field: keyof DisplayFields, dictionaries: Map<string, DisplayFields>, fallback: string | undefined, finalFallback: string,
): LocalizedText | undefined {
  const entries = [...dictionaries].flatMap(([language, fields]): [string, string][] => {
    const value = fields[field]
    return value === undefined ? [] : [[language, value]]
  })
  if (entries.length === 0) return fallback
  return { en: fallback ?? finalFallback, ...Object.fromEntries(entries) }
}

/**
 * Read plugin locale JSON display text and icon without evaluating JavaScript entries.
 * Only a package-root specifier reads its exported package.json: `name`/`description` fill missing
 * locale fields, and a declared `icon` takes priority over the `<specifier>/icon` resource.
 * A subpath specifier never reads package.json; its icon comes only from `<specifier>/icon`.
 * Manifest icons remain inside their declaring directory; exported icons remain inside their
 * owning package after realpath resolution. Both accept SVG, PNG, JPEG, or WebP up to 256 KiB.
 * Icon failures retain display text without falling back.
 * Non-package specifiers are skipped without invoking the resource resolver.
 * Language files share the directory containing the resolved English resource;
 * each file is resolved through the complete plugin specifier before reading.
 * Translation maps retain an English fallback, ultimately the full module specifier
 * for titles and empty for descriptions.
 * @param specifier - configured plugin module name, including any package subpath.
 * @param parentURL - owning Loader tree's module-resolution base.
 * @param pkg - optional pre-resolved package manifest hint to avoid redundant ESM resolver trips.
 * @returns display fields and any resource diagnostic, or undefined for non-package specifiers or absent metadata.
 */
export function readPluginMeta(
  specifier: string, parentURL: string, pkg?: ResolvedPackageHint,
): PluginLocalizedMeta | undefined {
  const packageName = barePackageName(specifier)
  if (packageName === undefined) return undefined
  try {
    const englishPath = optionalResourcePath(
      `${specifier}/locale/en.json`, parentURL, pkg, subpathOf(specifier, packageName, 'locale/en.json'),
    )
    const dictionaries = englishPath === undefined
      ? new Map<string, DisplayFields>()
      : dictionariesOf(englishPath, specifier, packageName, parentURL, pkg)
    const manifestPath = packageName === specifier
      ? optionalResourcePath(`${specifier}/package.json`, parentURL, pkg, './package.json')
      : undefined
    const manifest = manifestPath === undefined
      ? undefined
      : pkg !== undefined && manifestPath === pkg.manifestPath
        ? pkg.manifest
        : readObject(manifestPath)
    return assemblePluginMeta(specifier, packageName, parentURL, dictionaries, manifestPath, manifest, pkg)
  } catch (error) {
    return { error: `Plugin metadata for ${specifier}: ${String(error)}` }
  }
}

/**
 * Asynchronous variant of {@link readPluginMeta} that reads locale JSON files concurrently on the
 * libuv threadpool so bulk bundle listings do not block the Host event loop.
 * @param specifier - configured plugin module name, including any package subpath.
 * @param parentURL - owning Loader tree's module-resolution base.
 * @param pkg - optional pre-resolved package manifest hint.
 * @returns display fields and any resource diagnostic, or undefined for non-package specifiers or absent metadata.
 */
export async function readPluginMetaAsync(
  specifier: string, parentURL: string, pkg?: ResolvedPackageHint,
): Promise<PluginLocalizedMeta | undefined> {
  const packageName = barePackageName(specifier)
  if (packageName === undefined) return undefined
  try {
    const [englishPath, manifestPath] = await Promise.all([
      optionalResourcePathAsync(
        `${specifier}/locale/en.json`, parentURL, pkg, subpathOf(specifier, packageName, 'locale/en.json'),
      ),
      packageName === specifier
        ? optionalResourcePathAsync(`${specifier}/package.json`, parentURL, pkg, './package.json')
        : Promise.resolve(undefined),
    ])
    const [dictionaries, manifest] = await Promise.all([
      englishPath === undefined
        ? Promise.resolve(new Map<string, DisplayFields>())
        : dictionariesOfAsync(englishPath, specifier, packageName, parentURL, pkg),
      manifestPath === undefined
        ? Promise.resolve(undefined)
        : pkg !== undefined && manifestPath === pkg.manifestPath
          ? Promise.resolve(pkg.manifest)
          : readObjectAsync(manifestPath),
    ])
    return assemblePluginMeta(specifier, packageName, parentURL, dictionaries, manifestPath, manifest, pkg)
  } catch (error) {
    return { error: `Plugin metadata for ${specifier}: ${String(error)}` }
  }
}
async function fileExistsAsync(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function resolveFromSimpleExportsAsync(
  pkg: ResolvedPackageHint,
  subpath: string,
): Promise<SimpleExportLookup> {
  const direct = resolveFromSimpleExports(pkg, subpath, true)
  if (!direct.hit || direct.path === undefined) return direct
  return { hit: true, path: (await fileExistsAsync(direct.path)) ? direct.path : undefined }
}

async function optionalResourcePathAsync(
  specifier: string, parentURL: string, pkg?: ResolvedPackageHint, subpath?: string,
): Promise<string | undefined> {
  if (pkg !== undefined && subpath !== undefined) {
    const direct = await resolveFromSimpleExportsAsync(pkg, subpath)
    if (direct.hit) return direct.path
  }
  try {
    return resolvePluginResource(specifier, parentURL)
  } catch (error) {
    if (missingResource(error)) return undefined
    throw error
  }
}
