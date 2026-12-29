import { emitLayerProgram } from './layer-program.ts'
import { decodeBundle, type Definition } from '@liva-ui/runtime'
import { hasLifecycle } from '@liva-ui/runtime/internal'
import { planPresence, PresenceError, presenceReferencePlugin } from './features/presence/index.ts'
import { fileURLToPath } from 'node:url'
import { emitFeatures } from './features.ts'
import { staticTiming } from './static-timing.ts'
import { installEditorPage } from './editor/page.ts'
import { EditorService } from './editor/communication/server.ts'
import type { HmrContext, Plugin, Rollup, ViteDevServer } from 'vite'
import { normalizePath } from 'vite'
import {
  compile,
  compileSfc,
  type Compilation,
  diagnosticLocation,
  hasErrors,
  hasLivaBlock,
  type SourceSnapshot,
} from '@liva-ui/compiler'

function editorAsset(id: string) {
  return normalizePath(fileURLToPath(import.meta.resolve(id)))
}

const pluginEntry = fileURLToPath(import.meta.url)
const editorEntry = editorAsset('@liva-ui/editor/client')
const compiledVue = '@liva-ui/vue/compiled'

type TransformContext = Pick<Rollup.TransformPluginContext, 'error' | 'warn'>

/** Accepted inputs for a file's component and custom-block transforms. */
interface AcceptedSfc {
  // A standalone block request can advance the loader without accepting an SFC.
  block: { source: string; result: Compilation }
  component?: SourceSnapshot
  rejectedPresenceBlock?: string
}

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
  const acceptedSfcs = new Map<string, AcceptedSfc>()

  const acceptBlock = (file: string, source: string, result: Compilation) => {
    acceptedSfcs.set(file, { ...acceptedSfcs.get(file), block: { source, result } })
  }

  const acceptComponent = (file: string, snapshot: SourceSnapshot, hotUpdate?: HmrContext) => {
    if (hotUpdate && acceptedSfcs.get(file)?.rejectedPresenceBlock !== undefined) {
      // Vize can classify the correction as template-only when its raw custom
      // block matches the rejected edit. Invalidate the old loader before publishing.
      for (const module of hotUpdate.modules) {
        const [, query] = module.url.split('?', 2)

        if (isLivaBlockRequest(new URLSearchParams(query))) {
          hotUpdate.server.moduleGraph.invalidateModule(
            module,
            new Set(),
            hotUpdate.timestamp,
            true,
          )
        }
      }
    }

    acceptedSfcs.set(file, {
      component: snapshot,
      block: { source: snapshot.block, result: snapshot.result },
    })
  }

  const rejectPresence = (file: string, block: string) => {
    const previous = acceptedSfcs.get(file)

    // Vue's HMR hooks can still request this loader. Keep serving the accepted
    // compilation when they supply the rejected block.
    if (previous?.component) {
      previous.rejectedPresenceBlock = block
    }
  }

  const preprocess = (context: TransformContext, source: string, file: string) => {
    if (!hasLivaBlock(source, file)) {
      return undefined
    }

    const previous = acceptedSfcs.get(file)?.component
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
        acceptComponent(file, snapshot)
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

      rejectPresence(file, snapshot.block)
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
    const state = acceptedSfcs.get(file)
    const previous = state?.block
    const rejected = state?.rejectedPresenceBlock === code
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
      acceptBlock(file, code, result)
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
    config(_, { command }) {
      return {
        // A programmatic build after createServer can inherit NODE_ENV=development.
        // Only the dev server installs the editor, regardless of the build mode.
        define: { 'import.meta.env.LIVA_PREVIEW': command === 'serve' },
        optimizeDeps: { exclude: ['@liva-ui/vue', compiledVue] },
      }
    },
    configureServer(devServer) {
      server = devServer
      editor = new EditorService(devServer.config.root)
      editor.install(devServer)
      installEditorPage(devServer)
    },
    async resolveId(id, importer) {
      if (id === '@liva-ui/vue') {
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
        ? `@liva-ui/runtime${generated[1] ?? ''}`
        : importer === editorEntry && /^@liva-ui\/runtime(?:\/|$)/.test(id)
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
        const style = editorAsset('@liva-ui/editor/workspace.css')
        const workspace = editorAsset('@liva-ui/editor/workspace')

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

        acceptComponent(context.file, snapshot, context)
      } catch (error) {
        if (error instanceof PresenceError && snapshot) {
          rejectPresence(context.file, snapshot.block)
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
