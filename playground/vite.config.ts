import { defineConfig } from '@vizejs/vite-plugin/vite-plus'
import VueRouter from 'vue-router/vite'
import { globSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normalizePath, type Plugin } from 'vite-plus'
import sourceConfig from '../tsconfig.sources.json' with { type: 'json' }
import { sourceAliases } from '../scripts/source-aliases.ts'

const { paths } = sourceConfig.compilerOptions
const workspace = new URL('../', import.meta.url)
const viteEntry = new URL(paths['@liva-ui/vite'][0], workspace)
const viteSource = new URL('./', viteEntry)
const editorRoot = new URL('../../editor/src/', viteEntry)
const compilerRoot = new URL('../../compiler/src/', viteEntry)

async function loadLivaPlugin(source: boolean) {
  const entry = source ? viteEntry.href : '@liva-ui/vite'

  // Vite's browser aliases only apply after Node has loaded the compiler plugin.
  const hooks = source
    ? registerHooks({
        resolve(id, context, nextResolve) {
          if (
            context.parentURL?.startsWith(viteSource.href) ||
            context.parentURL?.startsWith(compilerRoot.href) ||
            context.parentURL?.startsWith(editorRoot.href)
          ) {
            const alias = sourceAliases.find(({ find }) => find.test(id))

            if (alias) {
              return nextResolve(
                pathToFileURL(id.replace(alias.find, alias.replacement)).href,
                context,
              )
            }
          }

          return nextResolve(id, context)
        },
      })
    : undefined

  try {
    const { default: liva }: { default: () => Plugin[] } = await import(entry)
    return liva()
  } finally {
    hooks?.deregister()
  }
}

function watchEditor(root: string): Plugin {
  return {
    name: 'playground-editor-watch',
    enforce: 'pre',
    configureServer(server) {
      // Vize's root-external SFC loads do not register individual files with the watcher.
      server.watcher.add([
        root,
        ...globSync('**/*.{vue,ts,css}', { cwd: root }).map((file) => join(root, file)),
      ])
    },
    hotUpdate({ file, timestamp }) {
      if (!file.startsWith(normalizePath(root))) {
        return
      }

      // Invalidate style modules before Vize reloads the SFC.
      for (const module of this.environment.moduleGraph.idToModuleMap.values()) {
        if (module.id?.includes(file) && module.id.includes('type=style')) {
          this.environment.moduleGraph.invalidateModule(module, new Set(), timestamp, true)
        }
      }
    },
  }
}

/** Configure the playground. Pass a directory URL ending in `/` to serve alternate editor sources. */
export function configurePlayground(editorSource = editorRoot) {
  return defineConfig(
    async ({ command, isPreview }) => {
      const source = command === 'serve' && !isPreview
      const plugins = [VueRouter({ dts: false }), await loadLivaPlugin(source)]

      if (!source) {
        return { plugins }
      }

      return {
        plugins: [...plugins, watchEditor(fileURLToPath(editorSource))],
        resolve: {
          alias: [
            ...sourceAliases.filter(({ find }) => !find.test('@liva-ui/vue')),
            {
              find: 'virtual:liva-workspace',
              replacement: fileURLToPath(new URL('workspace.ts', editorSource)),
            },
            {
              find: 'virtual:liva-editor',
              replacement: fileURLToPath(new URL('client.ts', editorSource)),
            },
          ],
        },
      }
    },
    { tasks: false },
  )
}

export default configurePlayground()
