import { describe, it } from 'vite-plus/test'
import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { noModuleMutableState } from './no-module-mutable-state.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({
  languageOptions: {
    env: { builtin: true, es2023: true },
    parserOptions: { lang: 'ts' },
  },
})

tester.run('liva/no-module-mutable-state', noModuleMutableState, {
  valid: [
    {
      name: 'private lookup tables populated in module initialization',
      code: `
        const rules = new Map<string, string>()
        for (const key of ['width']) {
          rules.set(key, 'px')
        }

        export function getRule(key: string) {
          return rules.get(key)
        }
      `,
    },
    {
      name: 'tables exported through readonly types',
      code: `
        export const sides = ['top', 'right'] as const
        export const defaults: ReadonlyMap<string, number> = new Map()
        export const phases: readonly string[] = []
      `,
    },
    {
      name: 'exported object and array literals read through their bindings',
      code: `
        export const defaults = { delay: 100 }
        export const delays: number[] = [100, 200]
        const config = { speed: 2 } satisfies { speed: number }
        export default config

        export function getTiming() {
          return (delays[0] ?? defaults.delay) / config.speed
        }
      `,
    },
    {
      name: 'private object tables populated during module initialization',
      code: `
        const defaults = { delay: 0 }
        defaults.delay = 100

        export function getDelay() {
          return defaults.delay
        }
      `,
    },
    {
      name: 'shadowed built-ins',
      code: `
        import { WeakSet } from './collections'
        class WeakMap {}
        class Map {}
        export const weakMap = new WeakMap()
        export const weakSet = new WeakSet()
        export const map = new Map()
      `,
    },
    {
      name: 'a local receiver with the same name as a module table',
      code: `
        const cache = new Map()
        function populate(cache: Map<string, number>) {
          cache.set('x', 1)
        }
      `,
    },
    {
      name: 'function and instance ownership',
      code: `
        function prepare() {
          let nextId = 0
          const layerPrograms = new WeakMap()
          return { next: () => nextId++, layerPrograms }
        }
        class Executor {
          ids = new Set()
          add(id: number) {
            this.ids.add(id)
          }
        }
      `,
    },
  ],
  invalid: [
    {
      name: 'layout batch and executor counters',
      code: `
        let current: Completion | undefined
        export let nextEffectId = 0
        export var sequence = 0
      `,
      errors: [2, 3, 4].map((line) => ({ line, messageId: 'owner' })),
      output: null,
    },
    {
      name: 'module-scoped var and destructuring reported per declaration',
      code: `
        if (enabled) {
          var { first, second } = value
        }
      `,
      errors: [{ line: 3, messageId: 'owner' }],
    },
    {
      name: 'shared state in a file without imports or exports',
      code: `
        let current: Completion | undefined
        const layerPrograms = new WeakMap()
      `,
      errors: [2, 3].map((line) => ({ line, messageId: 'owner' })),
    },
    {
      name: 'playback registries, scoped builtins, and event identities',
      code: `
        const layerPrograms = new WeakMap<Layer, Program>()
        const letPrograms = new WeakMap()
        export const compiledFacts = new WeakMap()
        const scopedBuiltins = new WeakMap()
        const events = new WeakSet()
      `,
      errors: [2, 3, 4, 5, 6].map((line) => ({ line, messageId: 'owner' })),
    },
    {
      name: 'direct writes report each collection once at its declaration',
      code: `
        const programs = new Map()
        const ids = new Set()
        const queue: number[] = []
        const batch = { details: { active: false } }
        function update() {
          programs['set']('key', 1)
          programs.clear()
          ids.add(1)
          queue.push(1)
          queue[0]++
          batch.details.active = true
        }
      `,
      errors: [2, 3, 4, 5].map((line) => ({ line, messageId: 'owner' })),
    },
    {
      name: 'exported collections can be mutated by consumers',
      code: `
        export const programs = new Map()
        const ids = new Set()
        export { ids as sharedIds }
        export const queue = new Array<number>()
      `,
      errors: [2, 3, 5].map((line) => ({ line, messageId: 'owner' })),
    },
    {
      name: 'direct writes to an exported object literal inside a function',
      code: `
        export const defaults = { delay: 100 }
        function update() {
          defaults.delay++
        }
      `,
      errors: [{ line: 2, messageId: 'owner' }],
    },
    {
      name: 'direct writes to an exported object literal during module initialization',
      code: `
        const defaults = { delay: 0 }
        export { defaults as timing }
        defaults.delay = 100
      `,
      errors: [{ line: 2, messageId: 'owner' }],
    },
    {
      name: 'direct writes to an exported array literal inside a function',
      code: `
        export const delays: number[] = []
        function update() {
          delays.push(100)
        }
      `,
      errors: [{ line: 2, messageId: 'owner' }],
    },
    {
      name: 'direct writes to an exported array literal during module initialization',
      code: `
        const delays = [0]
        export { delays }
        delays[0] = 100
      `,
      errors: [{ line: 2, messageId: 'owner' }],
    },
    {
      name: 'an instance field initializer can write shared state',
      code: `
        const queue: number[] = []
        class Executor {
          length = queue.push(1)
        }
      `,
      errors: [{ line: 2, messageId: 'owner' }],
    },
  ],
})
