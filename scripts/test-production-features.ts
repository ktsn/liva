import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, type Plugin } from 'vite-plus'
import { defineConfig } from '@vizejs/vite-plugin/vite-plus'
import { featureFixtures, fixtureSource } from '../packages/bundle-size/src/fixtures.ts'
import { standardFeatures } from '../packages/runtime/dist/internal.js'
import liva from '../packages/vite/dist/index.js'

const fixture = new URL('../packages/bundle-size/fixture/', import.meta.url)
const featureModules = (name: string, ...modules: string[]) =>
  ['index', ...modules].map((module) => `/runtime/dist/features/${name}/${module}.js`)
const builtinModules = (name: string) => featureModules(name, name)
const layoutWritePhase = '/runtime/dist/features/layout/layout-write-phase.js'

const optional = {
  math: ['/runtime/dist/features/math.js'],
  random: ['/runtime/dist/features/random.js'],
  reactive: featureModules('reactive', 'reactive-call-store', 'sources-execution'),
  builtins: ['drag', 'interaction', 'link', 'timeout'].flatMap(builtinModules),
  presence: [
    '/runtime/dist/execution/presence-contracts.js',
    ...featureModules(
      'presence',
      'presence-execution',
      'presence-entry',
      'presence-operation',
      'presence-bindings',
    ),
    '/vue/dist/presence.js',
  ],
  layout: featureModules(
    'layout',
    'layout-execution',
    'layout-write-phase',
    'layout-coordinator',
    'projection-read',
    'style-correction',
  ),
  controllers: featureModules('controller', 'controllers-execution', 'controller-presentation'),
  spring: featureModules('spring', 'spring', 'spring-motion'),
  inspection: [
    '/vue/dist/preview.js',
    ...featureModules(
      'preview',
      'candidate-evaluation',
      'controller-addresses',
      'controller-preview',
      'inspection',
      'preview-execution',
      'updates',
    ),
    '/runtime/dist/full-resolution.js',
    '/runtime/dist/standard-features.js',
  ],
}

interface Variant {
  readonly mathExports?: string[]
  readonly motion?: string
  readonly includes: readonly string[]
  readonly preserveSymlinks?: boolean
  readonly entry?: 'compiled'
}

const variants: Record<string, Variant> = {
  'scoped random sample': {
    motion: `motion fade(active: boolean) {
      layer base {
        state visible initial {
          let value = math.random()
          button { opacity: \${value} }
        }
      }
    }`,
    includes: [...optional.reactive, ...optional.random],
  },
  full: {
    includes: [
      ...optional.math,
      ...optional.random,
      ...optional.reactive,
      ...optional.builtins,
      ...optional.presence,
      ...optional.layout,
      ...optional.controllers,
      ...optional.spring,
    ],
  },
  'math constant': {
    motion: 'motion fade(active: boolean) { layer base { button { scale: ${math.pi} } } }',
    includes: optional.math,
    mathExports: ['mathFeature'],
  },
  'math function': {
    motion:
      'motion fade(active: boolean) { layer base { button { scale: ${math.abs(value: -1)} } } }',
    includes: optional.math,
    mathExports: ['mathAbsFeature'],
  },
  'math expressions': {
    mathExports: ['mathAbsFeature', 'mathFeature'],
    motion: `motion fade(active: boolean) {
      layer base { button { scale: \${math.abs(value: math.pi)} } }
    }`,
    includes: optional.math,
  },
  'tween only': { includes: [] },
  'direct compiled tween with preserved symlinks': {
    includes: [],
    preserveSymlinks: true,
    entry: 'compiled',
  },
  'layout with two reactive functions': {
    motion: `motion fade(active: boolean) {
      let ui = interaction(target: button)
      let timer = timeout(duration: 200)
      layer base { button { $layout: position; opacity: 0.5 } }
      layer complete {
        state waiting initial {}
        state done { button { opacity: 1 } }
        on timer.elapsed { transition waiting -> done when active && ui.hover }
      }
    }`,
    includes: [
      ...optional.reactive,
      ...optional.layout,
      ...builtinModules('interaction'),
      ...builtinModules('timeout'),
    ],
  },
  'hold with a local named link': {
    motion: `motion fade(active: boolean) {
      let link = hold()
      layer base { button { translate := link } }
    }`,
    includes: [...optional.reactive, ...optional.controllers, ...builtinModules('link')],
  },
  'link without spring': {
    motion: `motion fade(active: boolean) {
      layer base { button { translate := link(input: 10, component: "x") } }
    }`,
    includes: [...optional.reactive, ...optional.controllers, ...builtinModules('link')],
  },
  'tween layout without spring': {
    motion: `motion fade(active: boolean) {
      @tween(duration: 200)
      layer base { button { $layout: position } }
    }`,
    includes: optional.layout,
  },
  'layout with preserved symlinks': {
    motion: `motion fade(active: boolean) {
      @tween(duration: 200, easing: linear)
      layer base { button { $layout: position } }
    }`,
    includes: optional.layout,
    preserveSymlinks: true,
  },
  'direct compiled layout with preserved symlinks': {
    motion: `motion fade(active: boolean) {
      @tween(duration: 200, easing: linear)
      layer base { button { $layout: position } }
    }`,
    includes: optional.layout,
    preserveSymlinks: true,
    entry: 'compiled',
  },
  'spring with local Presence': {
    motion: `motion fade(active: boolean) {
      layer base { button { opacity: 1 } }
      @spring(duration: 300)
      enter { button { opacity: 0 } }
    }`,
    includes: [...optional.spring, ...optional.presence],
  },
  'spring without other features': {
    motion: `motion fade(active: boolean) {
      @spring(duration: 300)
      layer base { button { opacity: 0.5 } }
      layer active when active { button { opacity: 1 } }
    }`,
    includes: optional.spring,
  },
  'tween with local Presence alone': {
    motion: `motion fade(active: boolean) {
      layer base { button { opacity: 1 } }
      @tween(duration: 200)
      enter { button { opacity: 0 } }
    }`,
    includes: optional.presence,
  },
  'tween with a Presence-local drag': {
    motion: `motion fade(active: boolean) {
      layer base { button { translate: 0px } }
      @tween(duration: 200)
      enter {
        let pointer = drag(target: button)
        button { translate: \${pointer.offset.x}px }
      }
    }`,
    includes: [...optional.reactive, ...optional.presence, ...builtinModules('drag')],
  },
  'tween with local Presence and layout': {
    motion: `motion fade(active: boolean) {
      @tween(duration: 200)
      layer base { button { $layout: position; opacity: 1 } }
      @tween(duration: 200)
      enter { button { opacity: 0 } }
    }`,
    includes: [...optional.layout, ...optional.presence],
  },
}

export function assertNoHistoryTracking(content: string) {
  for (const marker of [
    '.reserve()',
    'preview update',
    'ReservedOperation',
    'playbackObserver',
    'runtime.history',
  ]) {
    assert(!content.includes(marker), `Production output contains ${marker}`)
  }
}

/** Inspect rendered Rolldown modules for each isolated production entry. */
export async function assertProductionFeatures() {
  const root = await mkdtemp(join(tmpdir(), 'liva-production-features-'))

  try {
    await cp(fixture, root, { recursive: true })
    const file = join(root, 'Button.vue')
    const original = await readFile(file, 'utf8')
    const entryFile = join(root, 'main.ts')
    const originalEntry = await readFile(entryFile, 'utf8')

    for (const [name, { motion, includes, preserveSymlinks, entry, mathExports }] of Object.entries(
      variants,
    )) {
      await writeFile(
        file,
        name === 'full'
          ? fixtureSource(original, featureFixtures.full)
          : motion
            ? original.replace(/motion fade[\s\S]*?(?=<\/liva>)/, motion + '\n')
            : original,
      )

      await writeFile(
        entryFile,
        entry
          ? originalEntry
              .replace(
                "import liva from '@liva-ui/vue'",
                "import { createCompiledLivaPlugin as factory } from '@liva-ui/vue/compiled'",
              )
              .replace('.use(liva)', '.use(factory())')
          : originalEntry,
      )

      const observe: Plugin = {
        name: 'liva-feature-assertions',
        generateBundle(_options, bundle) {
          const chunks = Object.values(bundle).filter((chunk) => chunk.type === 'chunk')
          for (const chunk of chunks) {
            assertNoHistoryTracking(chunk.code)
          }

          const rendered = chunks.flatMap((chunk) => Object.entries(chunk.modules))
          if (mathExports) {
            assert.deepEqual(
              rendered
                .filter(([id]) => optional.math.some((path) => id.endsWith(path)))
                .flatMap(([, info]) => info.renderedExports)
                .toSorted(),
              mathExports,
            )
          }
          if (name === 'full') {
            const exports = new Set(rendered.flatMap(([, info]) => info.renderedExports))
            const missing = standardFeatures
              .map((feature) => `${feature.id}Feature`)
              .filter((binding) => !exports.has(binding))
            assert.deepEqual(
              missing,
              [],
              'Update the Full bundle-size fixture to exercise every standard feature',
            )
          }

          const modules = rendered.filter(([, info]) => info.renderedLength > 0).map(([id]) => id)

          assert(
            modules.some((id) => id.endsWith('/browser-executor.js')),
            `${name} should include core`,
          )

          if (!entry) {
            assert(
              !modules.some((id) => id.endsWith('/evaluation/interpreter.js')),
              `${name} should exclude the standalone interpreter`,
            )
          }

          for (const shared of [
            '/evaluation/expression.js',
            '/layout/geometry-animations.js',
            '/execution/browser-executor.js',
          ]) {
            assert.equal(
              modules.filter((id) => id.endsWith(shared)).length,
              1,
              `${name} should include one ${shared}`,
            )
          }

          assert.equal(
            modules.filter((id) => id.endsWith(layoutWritePhase)).length,
            includes.includes(layoutWritePhase) ? 1 : 0,
            `${name} should share the layout write phase`,
          )

          for (const included of includes) {
            assert(
              modules.some((id) => id.endsWith(included)),
              `${name} should include ${included}`,
            )
          }

          for (const excluded of Object.values(optional)
            .flat()
            .filter((id) => !includes.includes(id))) {
            assert(
              !modules.some((id) => id.endsWith(excluded)),
              `${name} should exclude ${excluded}`,
            )
          }
        },
      }

      const configure = defineConfig(
        {
          envDir: false,
          root,
          logLevel: 'error',
          plugins: [liva(), observe],
          resolve: {
            preserveSymlinks,
          },
          build: {
            target: 'es2023',
            minify: 'oxc',
            write: false,
            rolldownOptions: {
              input: entryFile,
              external: ['vue'],
            },
          },
        },
        { tasks: false },
      )
      const config = await configure({ command: 'build', mode: 'production' })

      await build({ ...config, configFile: false })

      console.log(`Production capabilities passed (${name}).`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
