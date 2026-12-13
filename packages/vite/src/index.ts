import { emitLayerProgram } from './layer-program.ts'
import { decodeBundle, type Definition } from '@liva/runtime'
import { hasLifecycle } from '@liva/runtime/internal'
import { planPresence, PresenceError, presenceReferencePlugin } from './features/presence/index.ts'
import { fileURLToPath } from 'node:url'
import { emitFeatures } from './features.ts'
import { staticTiming } from './static-timing.ts'
import { installEditorPage } from './editor/page.ts'
import { EditorService } from './editor/communication/server.ts'
import type { Plugin, Rollup, ViteDevServer } from 'vite-plus'
import { normalizePath } from 'vite-plus'
import {
  compile,
  compileSfc,
  type Compilation,
  diagnosticLocation,
  hasErrors,
  hasLivaBlock,
  type SourceSnapshot,
} from './compiler.ts'

function editorAsset(id: string) {
  return normalizePath(fileURLToPath(import.meta.resolve(id)))
}

const pluginEntry = fileURLToPath(import.meta.url)
const editorEntry = editorAsset('@liva/editor/client')
const compiledVue = '@liva/vue/compiled'

type TransformContext = Pick<Rollup.TransformPluginContext, 'error' | 'warn'>
const editorClient = 'virtual:liva-editor'

function transformPresence(source: string, file: string, definitions: readonly Definition[]) {
  return source.includes('v-liva-target') || definitions.some(hasLifecycle)
    ? planPresence(source, file, definitions)
    : { code: source, map: null }
}

function isLivaBlockRequest(parameters: URLSearchParams) {
  return parameters.has('vue') && parameters.get('type') === 'liva'
}

export default function liva(): [Plugin, Plugin] {
  let server: ViteDevServer | undefined
  let editor: EditorService | undefined
  const valid = new Map<string, SourceSnapshot>()

  const blocks = new Map<string, { source: string; result: Compilation }>()
  const rejectedPresence = new Map<string, string>()

  const remember = (file: string, snapshot: SourceSnapshot) => {
    rejectedPresence.delete(file)
    valid.set(file, snapshot)
    blocks.set(file, { source: snapshot.block, result: snapshot.result })
  }

  const preprocess = (context: TransformContext, source: string, file: string) => {
    if (!hasLivaBlock(source, file)) {
      return undefined
    }

    const previous = valid.get(file)
    const snapshot = previous?.source === source ? previous : compileSfc(source, file, !!server)

    const accepted = !hasErrors(snapshot)

    if (!accepted && !server) {
      const diagnostic = snapshot.result.diagnostics.find((d) => d.severity === 'error')!
      context.error({
        message: diagnostic.message,
        id: file,
        loc: diagnosticLocation(snapshot, diagnostic),
      })
    }

    const current = accepted ? snapshot : previous

    if (!current) {
      return undefined
    }

    try {
      const planned = transformPresence(source, file, current.result.definitions)

      if (accepted) {
        remember(file, snapshot)
      }

      return planned
    } catch (error) {
      /* v8 ignore if -- @preserve: Presence planning reports authored errors as PresenceError; other exceptions are internal faults. */
      if (!(error instanceof PresenceError)) {
        throw error
      }

      const diagnostic = { message: error.message, id: file, loc: error.loc }

      if (!server || !previous) {
        context.error(diagnostic)
      }

      // Vue's HMR hooks can still request a module after a rejected update.
      // Keep its template, definitions, and generated imports on the same snapshot.
      rejectedPresence.set(file, snapshot.block)
      context.warn(diagnostic)

      return transformPresence(previous.source, file, previous.result.definitions)
    }
  }

  const transformBlock = async (
    context: TransformContext,
    code: string,
    file: string,
    id: string,
  ) => {
    const previous = blocks.get(file)
    const rejected = rejectedPresence.get(file) === code
    const reused = previous && (previous.source === code || rejected)
    let result = reused ? previous.result : compile(code, !!server)
    const diagnostic = result.diagnostics.find((d) => d.severity === 'error')

    if (diagnostic) {
      const error = {
        message: diagnostic.message,
        id,
        loc: diagnosticLocation({ source: code, blockStart: 0 }, diagnostic),
      }

      if (!server || !previous) {
        context.error(error)
      }

      context.warn(error)
      result = previous.result
    } else if (!reused) {
      blocks.set(file, { source: code, result })
    }

    const bundle = JSON.stringify({ schemaVersion: 3, definitions: result.definitions })
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
    const loader = server ? 'decodeBundle' : 'loadGeneratedBundle'
    if (!server) {
      try {
        decodeBundle(bundle)
      } catch (cause) {
        throw new Error(`Invalid generated Liva definitions in ${id}`, { cause })
      }
    }

    const association = editor
      ? `component.livaSource = ${JSON.stringify(await editor.register(file))};`
      : ''
    const folded = !server ? staticTiming(result.definitions) : undefined
    const features = emitFeatures(result.definitions, folded)
    const layers = folded ? emitLayerProgram(result.definitions, folded) : undefined
    const loadArguments = server ? '' : `,${layers?.tables ?? '[],[],[]'}`

    return {
      code: [
        `import { ${loader} } from 'liva:runtime';`,
        features.imports,
        layers?.imports,
        `const bundle = ${loader}(${JSON.stringify(bundle)}${loadArguments});`,
        `const features = ${features.motions};`,
        `export default (component) => { component.livaDefinitions = bundle.definitions; component.livaFeatures = features; ${association} };`,
      ]
        .filter(Boolean)
        .join('\n'),
      map: null,
    }
  }

  const compiler: Plugin = {
    name: 'liva',
    enforce: 'pre',
    config() {
      return {
        optimizeDeps: { exclude: ['@liva/vue', compiledVue] },
      }
    },
    configureServer(devServer) {
      server = devServer
      editor = new EditorService(devServer.config.root)
      editor.install(devServer)
      installEditorPage(devServer)
    },
    async resolveId(id, importer) {
      if (id === '@liva/vue') {
        return '\0liva:vue-plugin'
      }

      if (id === 'virtual:liva-workspace' && editor) {
        return '\0liva:workspace'
      }

      if (id === editorClient && editor) {
        return editorEntry
      }

      if (id === compiledVue) {
        return this.resolve(id, pluginEntry, { skipSelf: true })
      }

      const generated = /^liva:runtime(\/features\/[a-zA-Z0-9/-]+)?$/.exec(id)
      const runtime = generated
        ? `@liva/runtime${generated[1] ?? ''}`
        : importer === editorEntry && /^@liva\/runtime(?:\/|$)/.test(id)
          ? id
          : undefined

      if (!runtime) {
        return null
      }

      // Compiled playback and editor candidates can share live reactive snapshots.
      // Resolve both from Vue so their runtime identities match with preserved symlinks.
      const anchor = await this.resolve(compiledVue, pluginEntry, { skipSelf: true })

      if (!anchor) {
        throw new Error('Could not resolve the compiled Liva Vue entry')
      }

      return this.resolve(runtime, anchor.id, { skipSelf: true })
    },
    load(id) {
      if (id === '\0liva:workspace') {
        const style = editorAsset('@liva/editor/workspace.css')
        const workspace = editorAsset('@liva/editor/workspace')

        return `import ${JSON.stringify(style)}; import ${JSON.stringify(workspace)};`
      }

      if (id === '\0liva:vue-plugin' && editor) {
        return `import { createCompiledLivaPlugin } from '${compiledVue}';
          export default typeof window !== 'undefined' && window.frameElement?.hasAttribute('data-liva-preview')
            ? (await import('${editorClient}')).createDevPlugin(${JSON.stringify(editor.token)}, import.meta.hot)
            : createCompiledLivaPlugin();`
      }

      if (id === '\0liva:vue-plugin') {
        return `import { createGeneratedLivaPlugin } from '${compiledVue}'; export default createGeneratedLivaPlugin();`
      }

      return null
    },
    async transform(code, id) {
      const [file, query = ''] = id.split('?', 2)
      const parameters = new URLSearchParams(query)

      if (!file.endsWith('.vue')) {
        return undefined
      }

      if (['raw', 'url', 'worker', 'sharedworker'].some((name) => parameters.has(name))) {
        return undefined
      }

      if (!parameters.has('type')) {
        return preprocess(this, code, file)
      }

      if (!isLivaBlockRequest(parameters)) {
        return undefined
      }

      return transformBlock(this, code, file, id)
    },
    async handleHotUpdate(context) {
      if (!context.file.endsWith('.vue')) {
        return undefined
      }

      const source = await context.read()

      if (!hasLivaBlock(source, context.file)) {
        return undefined
      }

      let sourceId: string | undefined
      let snapshot: SourceSnapshot | undefined

      try {
        sourceId = await editor?.register(context.file)

        /* v8 ignore else -- @preserve: configureServer installs the editor before Vite invokes hot-update hooks. */
        if (sourceId) {
          server?.ws.send({
            type: 'custom',
            event: 'liva:source-changed',
            data: { sourceId },
          })
        }

        snapshot = compileSfc(source, context.file, true)
        if (hasErrors(snapshot)) {
          server?.ws.send({
            type: 'custom',
            event: 'liva:diagnostics',
            data: { sourceId, diagnostics: snapshot.result.diagnostics },
          })
          return []
        }
        // Preserve the previous definition and loader together if the updated
        // template has invalid target ownership or lifecycle boundaries.
        transformPresence(source, context.file, snapshot.result.definitions)

        if (rejectedPresence.has(context.file)) {
          // Vize can classify the correction as template-only when its raw
          // custom block matches the rejected edit. The served loader still
          // contains the last accepted block and must be reloaded.
          for (const module of context.modules) {
            const [, query] = module.url.split('?', 2)

            if (isLivaBlockRequest(new URLSearchParams(query))) {
              context.server.moduleGraph.invalidateModule(
                module,
                new Set(),
                context.timestamp,
                true,
              )
            }
          }
        }

        remember(context.file, snapshot)
      } catch (error) {
        if (error instanceof PresenceError && snapshot && valid.has(context.file)) {
          rejectedPresence.set(context.file, snapshot.block)
        }

        server?.ws.send({
          type: 'custom',
          event: 'liva:diagnostics',
          data: { sourceId, diagnostics: [{ message: String(error) }] },
        })
        return []
      }
      return undefined
    },
  }

  return [compiler, presenceReferencePlugin]
}
