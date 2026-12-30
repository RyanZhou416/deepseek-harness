import { join } from 'node:path'
import { Rolldown, type UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

/** Embed the self-contained Shiki + Diff browser Web Worker as a raw IIFE string. */
const codeWorker: NonNullable<UserConfig['plugins']> = [{
  name: 'dsh-code-worker-source',
  resolveId(source) {
    return source === './code-worker.ts?raw' ? '\0dsh-code-worker-source' : null
  },
  async load(id) {
    if (id !== '\0dsh-code-worker-source') return null
    const parent = this
    const worker = await Rolldown.rolldown({
      input: join(import.meta.dirname, 'src/client/markdown/code-worker.ts'),
      platform: 'browser',
      resolve: { mainFields: ['browser', 'module', 'main'], aliasFields: [['browser']] },
      transform: { define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
      plugins: [{
        name: 'dsh-code-worker-dependencies',
        async resolveId(source, importer) {
          if (importer?.startsWith(join(import.meta.dirname, 'src')) && !source.startsWith('.')) {
            await parent.resolve(source, importer)
          }
          return null
        },
      }],
    })
    try {
      const result = await worker.generate({ format: 'iife', minify: true })
      const chunk = result.output[0]
      if (chunk?.type !== 'chunk') throw new Error('Code worker did not emit a JavaScript chunk')
      for (const path of Object.keys(chunk.modules)) this.addWatchFile(path)
      return `export default ${JSON.stringify(chunk.code)};`
    } finally {
      await worker.close()
    }
  },
}]

// The Host entry is hand-written JavaScript, so tsc emits nothing for it under lib/types.
export default (options: Parameters<ReturnType<typeof clientBundle>>[0]): UserConfig[] => {
  const bundle = clientBundle(import.meta.dirname, ['src/index.js'])
  return bundle(options).map(config =>
    config.name?.endsWith('/client') === true
      ? { ...config, plugins: [config.plugins, codeWorker] }
      : config,
  )
}
