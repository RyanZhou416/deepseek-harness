import { pathToFileURL } from 'node:url'
import { resolve as resolvePath, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolvePath(here, '..', '..', '..')
const map = {
  '@deepseek-ai/cordis': resolvePath(repo, 'vendor/cordis/lib/index.js'),
  '@deepseek-ai/dsh-host-webserver': resolvePath(repo, 'packages/host/webserver/lib/index.js'),
  '@deepseek-ai/dsh-jobs': resolvePath(repo, 'packages/jobs/jobs/lib/index.js'),
  '@deepseek-ai/dsh-jobs-local': resolvePath(repo, 'packages/jobs/jobs-local/lib/index.js'),
  '@deepseek-ai/dsh-brand': resolvePath(repo, 'packages/util/brand/lib/index.js'),
  '@deepseek-ai/dsh-error': resolvePath(repo, 'packages/util/error/lib/index.js'),
  '@deepseek-ai/dsh-scope': resolvePath(repo, 'packages/core/scope/lib/index.js'),
  '@deepseek-ai/dsh-timeout': resolvePath(repo, 'packages/util/timeout/lib/index.js'),
  '@deepseek-ai/dsh-shell-env': resolvePath(repo, 'packages/shell/shell-env/lib/index.js'),
  '@deepseek-ai/schemastery': resolvePath(repo, 'packages/llm/llm/node_modules/@deepseek-ai/schemastery/lib/index.mjs'),
}

export async function resolve(specifier, context, next) {
  const target = map[specifier]
  if (target !== undefined) return next(pathToFileURL(target).href, context)
  return next(specifier, context)
}
