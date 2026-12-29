import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { standardFeatures } from '@liva-ui/runtime/internal'
import { sourceAliases } from '../../../scripts/source-aliases.ts'
import liva from './index.ts'
import * as compilation from '@liva-ui/compiler'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { normalizePath, parseAst, type Plugin } from 'vite-plus'
import {
  presenceBoundaryReference,
  presenceEntryReference,
} from './features/presence/presence-reference.ts'

const rootLookups: Promise<string>[] = []

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()

  return {
    ...fs,
    realpath(path: string) {
      const lookup = fs.realpath(path)

      if (path === root) {
        rootLookups.push(lookup)
      }

      return lookup
    },
  }
})

let root: string
let file: string
let source: string
let block: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'liva-plugin-'))
  file = join(root, 'Toggle.vue')
  block = await readFile(new URL('../../../fixtures/toggle.liv', import.meta.url), 'utf8')
  source = `<template><div /></template><liva>${block}</liva>`
  await writeFile(file, source)
})

afterEach(async () => {
  // configureServer starts resolving the editor root even when no source is registered.
  try {
    await Promise.all(rootLookups.splice(0))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function hooks(plugin = liva()[0]) {
  const warnings: unknown[] = []
  const resolve = vi.fn<(specifier: string, importer: string) => Promise<{ id: string } | null>>(
    async (id) => ({ id }),
  )
  const context = {
    resolve,
    parse: parseAst,
    error(error: { message: string }) {
      throw new Error(error.message)
    },
    warn(warning: unknown) {
      warnings.push(warning)
    },
  }

  function call(name: keyof Plugin, ...args: unknown[]): any {
    const hook = plugin[name]

    return (typeof hook === 'function' ? hook : hook.handler).apply(context, args)
  }

  return { call, warnings, resolve }
}

function development(call: ReturnType<typeof hooks>['call']) {
  const events: unknown[] = []

  call('configureServer', {
    config: { root, server: {} },
    middlewares: { use() {} },
    printUrls() {},
    ws: {
      send(event: unknown) {
        events.push(event)
      },
    },
  })

  return events
}

describe('Vite compilation hooks', () => {
  it('resolves generated runtime and feature imports from the compiled Vue entry', async () => {
    const { call, resolve } = hooks()
    const compiled = '/packages/vue/src/compiled.ts'
    resolve.mockImplementation(async (specifier) => ({
      id: specifier === '@liva-ui/vue/compiled' ? compiled : specifier,
    }))

    expect(call('config', {}, { command: 'serve' })).toMatchObject({
      define: { 'import.meta.env.LIVA_PREVIEW': true },
    })
    expect(call('config', {}, { command: 'build' })).toEqual({
      define: { 'import.meta.env.LIVA_PREVIEW': false },
      optimizeDeps: { exclude: ['@liva-ui/vue', '@liva-ui/vue/compiled'] },
    })
    expect(await call('resolveId', '@liva-ui/vue')).toBe('\0liva:vue-plugin')
    expect(await call('resolveId', '@liva-ui/vue/compiled')).toEqual({ id: compiled })

    await call('resolveId', 'liva:runtime/features/spring')

    expect(resolve.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      '@liva-ui/runtime/features/spring',
      compiled,
    ])
    await call('resolveId', 'liva:runtime/features/presence')
    expect(resolve.mock.calls.at(-1)?.[0]).toBe('@liva-ui/runtime/features/presence')

    await call('resolveId', 'liva:runtime')
    expect(resolve.mock.calls.at(-1)?.slice(0, 2)).toEqual(['@liva-ui/runtime', compiled])

    expect(await call('resolveId', 'virtual:liva-editor')).toBeNull()
    expect(await call('resolveId', './other')).toBeNull()
    expect(call('load', './other')).toBeNull()
    expect(call('load', '\0liva:vue-plugin')).toContain('createGeneratedLivaPlugin()')
  })

  it('resolves generated math imports to the same source feature as editor previews', async () => {
    const { call, resolve } = hooks()
    resolve.mockImplementation(async (specifier) => {
      const alias = sourceAliases.find(({ find }) => find.test(specifier))

      return alias ? { id: alias.replacement } : null
    })

    const resolved = await call('resolveId', 'liva:runtime/features/math')

    expect(resolved).not.toBeNull()

    const { mathFeature } = await import(resolved.id)

    expect(standardFeatures).toContain(mathFeature)
  })

  it('reports the missing Vue entry when its runtime features cannot be anchored', async () => {
    const { call, resolve } = hooks()
    resolve.mockImplementationOnce(async () => null)

    await expect(call('resolveId', 'liva:runtime')).rejects.toThrow(
      'Could not resolve the compiled Liva Vue entry',
    )
  })

  it.each(['@liva-ui/runtime', '@liva-ui/runtime/internal', '@liva-ui/runtime/features/preview'])(
    'anchors the packaged editor import %s alongside compiled features',
    async (specifier) => {
      const { call, resolve } = hooks()
      development(call)
      const editor = await call('resolveId', 'virtual:liva-editor')
      const compiled = '/packages/vue/src/compiled.ts'
      resolve.mockImplementation(async (id) => ({
        id: id === '@liva-ui/vue/compiled' ? compiled : id,
      }))

      await call('resolveId', specifier, editor)

      expect(resolve.mock.calls.at(-1)?.slice(0, 2)).toEqual([specifier, compiled])
      expect(await call('resolveId', specifier, file)).toBeNull()
    },
  )

  it('compiles custom blocks, reuses unchanged sources and skips other queries', async () => {
    const { call } = hooks()

    for (const id of [
      'file.ts',
      `${file}?vue&type=template`,
      `${file}?type=liva`,
      `${file}?vue&vize&type=template`,
      ...['raw', 'url', 'worker', 'sharedworker'].map((query) => `${file}?${query}`),
      `${file}?vue&type=liva&raw`,
    ]) {
      expect(await call('transform', source, id)).toBeUndefined()
    }

    expect(await call('transform', '<template><div /></template>', file)).toBeUndefined()
    expect(await call('transform', source, file)).toMatchObject({ code: source })
    for (const query of ['vue', 'vue&vize', 'component=true']) {
      expect(await call('transform', source, `${file}?${query}`)).toMatchObject({ code: source })
    }

    const first = await call('transform', block, `${file}?vue&type=liva`)

    expect(first.code).toContain("import { loadGeneratedBundle } from 'liva:runtime'")
    expect(first.code).toContain('toggle')
    expect(first.code).not.toContain('livaSource')
    expect(await call('transform', block, `${file}?vue&type=liva`)).toEqual(first)
  })

  it('loads empty production blocks with empty playback tables', async () => {
    const { call } = hooks()

    const transformed = await call('transform', '', `${file}?vue&type=liva`)

    expect(transformed.code).toMatch(/const bundle = loadGeneratedBundle\([^\n]+,\[\],\[\],\[\]\)/)
  })

  it('reports invalid compiler output with its cause during builds', async () => {
    const { call } = hooks()
    const result = compilation.compile(block, false)
    const compile = vi.spyOn(compilation, 'compile').mockReturnValueOnce({
      ...result,
      definitions: [{ ...result.definitions[0], name: null! }],
    })
    try {
      await expect(call('transform', block, `${file}?vue&type=liva`)).rejects.toMatchObject({
        message: expect.stringContaining('Invalid generated Liva definitions'),
        cause: expect.objectContaining({ message: 'Unsupported Liva Definition IR schema' }),
      })
    } finally {
      compile.mockRestore()
    }
  })

  it('retains the validating loader on the dev server', async () => {
    const { call } = hooks()
    development(call)
    const result = await call('transform', block, `${file}?vue&type=liva`)
    expect(result.code).toContain("import { decodeBundle } from 'liva:runtime'")
  })

  it('preprocesses supplied SFC source and compiles supplied blocks without rereading the file', async () => {
    const { call } = hooks()
    await writeFile(file, '<template><div /></template><liva>motion {</liva>')

    expect(await call('transform', source, `${file}?component=true`)).toMatchObject({
      code: source,
    })

    const replacement = 'motion replacement { layer idle { box { opacity: 1 } } }'
    const transformed = await call('transform', replacement, `${file}?vue&type=liva&index=0`)
    expect(transformed.code).toContain('replacement')
    expect(transformed.code).not.toContain('toggle')

    await rm(file)

    expect(await call('transform', replacement, `${file}?vue&type=liva&index=0`)).toEqual(
      transformed,
    )
    expect((await call('transform', block, `${file}?vue&type=liva&index=0`)).code).toContain(
      'toggle',
    )
  })

  it('rejects duplicate and external blocks while preprocessing the whole SFC', async () => {
    const { call } = hooks()

    for (const blocks of [
      '<liva>motion a {}</liva><liva>motion b {}</liva>',
      '<liva src="a.liv" />',
    ]) {
      await expect(
        call('transform', `<template><div /></template>${blocks}`, file),
      ).rejects.toThrow('Expected exactly one inline <liva> block')
    }
  })

  it('rejects compilation errors in production', async () => {
    const { call } = hooks()
    const invalid = '<template><div /></template><liva>motion {</liva>'

    await writeFile(file, invalid)
    block = 'motion {'

    await expect(call('transform', invalid, file)).rejects.toThrow(/expected|Expected/)
    await expect(call('transform', block, `${file}?vue&type=liva`)).rejects.toThrow(
      /expected|Expected/,
    )
  })

  it('retains the last valid development compilation and reports hot-update diagnostics', async () => {
    const { call, warnings } = hooks()
    const events = development(call)

    expect(await call('resolveId', 'virtual:liva-editor')).toBe(
      normalizePath(fileURLToPath(import.meta.resolve('@liva-ui/editor/client'))),
    )
    expect(call('load', '\0liva:vue-plugin')).toContain('import.meta.hot')

    const workspace = await call('resolveId', 'virtual:liva-workspace')
    expect(call('load', workspace)).toMatch(/workspace\.css.*workspace\.js/)

    await call('transform', source, file)
    const first = await call('transform', block, `${file}?vue&type=liva`)

    expect(first.code).toContain('livaSource')

    const invalid = '<template><div /></template><liva>motion {</liva>'

    await writeFile(file, invalid)
    block = 'motion {'

    expect(await call('transform', invalid, file)).toMatchObject({ code: invalid })
    expect((await call('transform', block, `${file}?vue&type=liva`)).code).toBe(first.code)
    expect(warnings).toHaveLength(1)
    expect(await call('handleHotUpdate', { file, read: async () => invalid })).toEqual([])
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'liva:diagnostics' }),
        expect.objectContaining({ event: 'liva:source-changed' }),
      ]),
    )

    await writeFile(file, source)

    expect(await call('handleHotUpdate', { file, read: async () => source })).toBeUndefined()
    expect(await call('handleHotUpdate', { file: 'other.ts' })).toBeUndefined()
    expect(
      await call('handleHotUpdate', { file, read: async () => '<template><div /></template>' }),
    ).toBeUndefined()
  })

  it('reports unreadable source paths during hot updates', async () => {
    const { call } = hooks()
    const events = development(call)

    expect(
      await call('handleHotUpdate', { file: join(root, 'Missing.vue'), read: async () => source }),
    ).toEqual([])
    expect(events).toEqual([expect.objectContaining({ event: 'liva:diagnostics' })])
  })

  it('does not use a standalone block as the fallback for rejected Presence', async () => {
    const { call } = hooks()
    const events = development(call)
    const loader = `${file}?vue&type=liva`
    const lifecycle = 'motion fade { layer base { opacity: 1 } @tween() leave { opacity: 0 } }'
    const conflict = `<template><Transition><div v-if="true" v-liva:fade /></Transition></template><liva>${lifecycle}</liva>`

    await call('transform', block, loader)

    expect(await call('handleHotUpdate', { file, read: async () => conflict })).toEqual([])
    expect(events.at(-1)).toMatchObject({ event: 'liva:diagnostics' })

    await expect(call('transform', conflict, file)).rejects.toThrow('Vue Transition conflicts')
    expect((await call('transform', lifecycle, loader)).code).toContain('presenceFeature')
  })
})

it('reports presence ownership conflicts with the source location', async () => {
  const { call } = hooks()
  const conflict =
    '<template><div v-liva:fade><Transition><div v-if="shown" v-liva-target:box /></Transition></div></template><liva>motion fade { layer idle { box { opacity: 1 } } @tween(duration: 100) enter { box { opacity ~> { 0%: 0 } } } }</liva>'

  await writeFile(file, conflict)

  await expect(call('transform', conflict, file)).rejects.toThrow('Vue Transition conflicts')
})

it('requires a named target to be declared inside its Motion even without lifecycle animation', async () => {
  const { call } = hooks()
  const misplaced = `<template>
  <div id="destination" v-liva:fade />
  <Teleport to="#destination"><span v-liva-target:box /></Teleport>
</template>
<liva>motion fade { layer base { box { opacity: 1 } } }</liva>`

  await writeFile(file, misplaced)

  await expect(call('transform', misplaced, file)).rejects.toThrow(
    'Place v-liva-target on a Motion root or inside it in the same template.',
  )
})

it('does not invent a fallback compilation for an initially invalid development source', async () => {
  const { call } = hooks()

  development(call)

  const invalid = '<template><div /></template><liva>motion {</liva>'

  await writeFile(file, invalid)
  block = 'motion {'

  expect(await call('transform', invalid, file)).toBeUndefined()
  await expect(call('transform', block, `${file}?vue&type=liva`)).rejects.toThrow(
    /expected|Expected/,
  )
})

it('registers Presence assets in the component emitted for a lifecycle block', async () => {
  const { call } = hooks()
  const loader = await call(
    'transform',
    'motion fade { layer base { opacity: 1 } @tween() enter { opacity: 0 } }',
    `${file}?vue&type=liva`,
  )

  expect(loader.code).toContain('["fade"]: [presenceFeature]')
  expect(loader.code).toContain('"kind":"tween"')
  expect(loader.code).not.toContain('tweenFeature')
  expect(loader.code).not.toMatch(/component\.(components|directives)/)
})

it('links Presence independently of escaped setup bindings and authored custom-block attributes', async () => {
  const { call } = hooks()
  const lifecycle = 'motion fade { layer base { opacity: 1 } @tween() leave { opacity: 0 } }'
  const authored = String.raw`<script setup>
    const \u004civaCompiledPresenceBoundary = {}
    const v\u004civaCompiledEntry = {}
    const \u0024options = 'Setup value'
  </script>
  <template>
    <LivaCompiledPresenceBoundary v-liva-compiled-entry />
    <div v-if="true" v-liva:fade>{{ $options }}</div>
  </template>
  <liva lang="liva" liva-presence-index="4">${lifecycle}</liva>`

  const planned = await call('transform', authored, file)
  const { descriptor, errors } = parse(planned.code, { filename: file })

  expect(errors).toEqual([])
  expect(descriptor.customBlocks[0].attrs['liva-presence-index']).toBe('4')

  const script = compileScript(descriptor, { id: file })
  const template = compileTemplate({
    filename: file,
    id: file,
    source: descriptor.template!.content,
    compilerOptions: { bindingMetadata: script.bindings },
  })

  expect(template.errors).toEqual([])
  expect(template.code).toContain('$setup["LivaCompiledPresenceBoundary"]')
  expect(template.code).toContain('$setup["vLivaCompiledEntry"]')
  expect(template.code).toContain('$setup.$options')
  const linker = hooks(liva()[1])
  const linked = await linker.call('transform', template.code, `${file}?vue&type=template`)

  expect(linked.code).toContain('_resolveDynamicComponent(livaPresenceBoundary)')
  expect(linked.code).toContain(
    "import { LivaPresenceBoundary as livaPresenceBoundary, livaEntry as livaPresenceEntry } from '@liva-ui/vue/compiled'",
  )
  expect(linked.code).toMatch(/livaPresenceEntry,\s*livaBoundary0.item\(0\)/)
  expect(linked.code).not.toContain(presenceEntryReference)
  expect(linked.code).not.toContain(presenceBoundaryReference)
  expect(template.code).toContain(presenceEntryReference)

  const loader = await call('transform', lifecycle, `${file}?vue&type=liva`)
  expect(await call('transform', lifecycle, `${file}?vue&type=liva&liva-presence-index=4`)).toEqual(
    loader,
  )
})

describe('compiled Presence references', () => {
  it('links all generated expressions without capturing an escaped JavaScript binding', async () => {
    const { call } = hooks(liva()[1])
    const authored = String.raw`const label = '猫🐱'
const \u006civaPresenceBoundary = label
const livaPresenceBoundary_ = import('./component.js')
const load = (path) => import(path)
`
    const marker = `import('${presenceBoundaryReference}')`
    const render = `render([${marker}, ${marker}])`

    const linked = await call('transform', authored + render, file)

    expect(linked.code).toContain(authored)
    expect(linked.code).toContain('render([livaPresenceBoundary__, livaPresenceBoundary__])')
    expect(linked.code).toContain(
      "import { LivaPresenceBoundary as livaPresenceBoundary__ } from '@liva-ui/vue/compiled'",
    )
    expect(linked.map.sources).toEqual([file])
    expect(() => parseAst(linked.code)).not.toThrow()
  })

  it('links Vue production renders in script-setup submodules', async () => {
    const { call } = hooks(liva()[1])
    const value = `import('${presenceEntryReference}')(scope.item(7))`
    const code = `const directive = resolveDirective('liva')
export const rendered = makeVNode([[directive, ${value}], [directive, { user: 1 }]])`

    const linked = await call('transform', code, `${file}?vue&type=script&setup=true&lang.ts`)

    expect(linked.code).toContain('[livaPresenceEntry, scope.item(7)]')
    expect(linked.code).toContain('[directive, { user: 1 }]')
    expect(linked.code).not.toContain(presenceEntryReference)
    expect(() => parseAst(linked.code)).not.toThrow()
  })

  it('links Vue server-rendered directive operands and fallback client slots', async () => {
    const compiler = hooks()
    const linker = hooks(liva()[1])
    const lifecycle = 'motion fade { layer base { opacity: 1 } @tween() leave { opacity: 0 } }'
    const authored = `<template><div v-show="true" v-liva:fade/></template><liva>${lifecycle}</liva>`

    const planned = await compiler.call('transform', authored, file)
    const { descriptor } = parse(planned.code, { filename: file })
    const template = compileTemplate({
      filename: file,
      id: file,
      source: descriptor.template!.content,
      ssr: true,
      ssrCssVars: [],
    })

    expect(template.errors).toEqual([])
    const linked = await linker.call(
      'transform',
      template.code,
      `${file}?vue&type=template&ssr=true`,
    )

    expect(linked.code).toContain('_ssrGetDirectiveProps(_ctx, livaPresenceEntry,')
    expect(linked.code).not.toContain(presenceBoundaryReference)
    expect(linked.code).not.toContain(presenceEntryReference)
    expect(() => parseAst(linked.code)).not.toThrow()
  })

  it('ignores other modules, Vue styles and source strings', async () => {
    const { call } = hooks(liva()[1])
    const text = `export default "${presenceBoundaryReference}"`

    expect(await call('transform', text, 'main.ts')).toBeUndefined()
    expect(await call('transform', text, `${file}?vue&type=style`)).toBeUndefined()
    expect(await call('transform', text, `${file}?raw`)).toBeUndefined()
    expect(await call('transform', 'export const value = 1', file)).toBeUndefined()
  })
})

it('retains the accepted template and loader after structural Presence validation rejects HMR', async () => {
  const { call } = hooks()
  const events = development(call)
  const loader = `${file}?vue&type=liva`
  const ordinary = 'motion fade { layer base { opacity: 1 } }'
  const lifecycle = 'motion fade { layer base { opacity: 1 } @tween() leave { opacity: 0 } }'
  const before = `<template><div v-liva:fade /></template><liva>${ordinary}</liva>`
  const rejected = `<template><Transition><div v-if="true" v-liva:fade /></Transition></template><liva>${lifecycle}</liva>`
  const accepted = await call('transform', before, file)
  const acceptedLoader = await call('transform', ordinary, loader)

  expect(await call('handleHotUpdate', { file, read: async () => rejected })).toEqual([])
  expect(events.at(-1)).toMatchObject({ event: 'liva:diagnostics' })
  expect(await call('transform', rejected, file)).toEqual(accepted)
  expect(await call('transform', lifecycle, loader)).toEqual(acceptedLoader)

  const corrected = `<template><div v-if="true" v-liva:fade /></template><liva>${lifecycle}</liva>`
  const moduleGraph = { invalidateModule: vi.fn<() => void>() }
  const customBlock = { url: loader }

  expect(
    await call('handleHotUpdate', {
      file,
      timestamp: 123,
      read: async () => corrected,
      modules: [{ url: file }, customBlock],
      server: { moduleGraph },
    }),
  ).toBeUndefined()
  expect(moduleGraph.invalidateModule).toHaveBeenCalledExactlyOnceWith(
    customBlock,
    new Set(),
    123,
    true,
  )
  expect((await call('transform', corrected, file)).code).toContain(presenceBoundaryReference)
  expect((await call('transform', lifecycle, loader)).code).toContain('presenceFeature')
})
