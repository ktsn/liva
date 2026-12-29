import { userEvent } from 'vite-plus/test/browser'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  createApp,
  defineComponent,
  h,
  nextTick,
  reactive,
  ref,
  resolveDirective,
  watch,
  withDirectives,
  type App,
} from 'vue'
import constrainedFixture from '../../../fixtures/constrained.json'
import fixture from '../../../fixtures/toggle.json'
import reactiveFixture from '../../../fixtures/reactive-toggle.json'
import {
  BrowserExecutor,
  decodeBundle,
  type Definition,
  type RuntimeDiagnostic,
} from '@liva-ui/runtime'
import * as functions from '../../runtime/src/__test__/helpers/builtins.ts'
import { type InstanceBinding, type LivaOptions } from './compiled.ts'
import { createTestLivaPlugin } from './__test__/plugin.ts'

vi.mock('../../runtime/src/__test__/helpers/builtins.ts', { spy: true })

const definition = decodeBundle(JSON.stringify(fixture)).definitions[0]
const apps: App[] = []
const hosts: HTMLElement[] = []

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.unmount()
  }

  for (const host of hosts.splice(0)) {
    host.remove()
  }
})

async function mount(
  useReactiveFixture = false,
  initial?: string | Record<string, unknown> | null,
  override?: Definition,
  source?: LivaOptions['source'],
  { compiled = false, onDiagnostic }: { compiled?: boolean; onDiagnostic?: () => void } = {},
) {
  const value = ref<string | Record<string, unknown> | null | undefined>(
    useReactiveFixture ? { checked: false } : initial === undefined ? { mode: 'off' } : initial,
  )
  const name = ref(override?.name ?? 'toggle')
  const shown = ref(true)
  const target = ref('thumb')
  const records: { event: string; binding: InstanceBinding }[] = []
  const errors: RuntimeDiagnostic[] = []
  const def =
    override ??
    (useReactiveFixture
      ? {
          ...decodeBundle(JSON.stringify(reactiveFixture)).definitions[0],
          events: [{ name: 'ready', when: { kind: 'reference', path: ['checked'] } as const }],
        }
      : definition)
  const component = defineComponent({
    livaDefinitions: [def],
    setup() {
      const liva = resolveDirective('liva')!
      const bind = resolveDirective('liva-target')!

      return () =>
        shown.value
          ? withDirectives(
              h('div', [
                withDirectives(h('div', { 'data-target': 'track' }), [[bind, undefined, 'track']]),
                withDirectives(h('div', { 'data-target': 'thumb' }), [
                  [bind, undefined, target.value],
                ]),
              ]),
              [
                [
                  liva,
                  compiled ? { value: value.value, owner: [] } : value.value,
                  name.value,
                  { compiled },
                ],
              ],
            )
          : null
    },
  })
  const host = document.createElement('div')

  document.body.append(host)
  hosts.push(host)

  const app = createApp(component).use(
    createTestLivaPlugin({
      source,
      observe: (event, binding) => records.push({ event, binding }),
      onDiagnostic(error) {
        errors.push(error)
        onDiagnostic?.()
      },
    }),
  )

  apps.push(app)
  app.mount(host)

  await nextTick()
  await Promise.resolve()

  return { value, name, shown, target, records, errors, host, app }
}

function mountQueuedPatches(motion: Definition, initial: Record<string, unknown>) {
  const inputs = ref(initial)
  let finalInputs: Record<string, unknown> | null
  const shown = ref(true)
  const trigger = ref(false)
  const records: string[] = []

  // Patch the parent again while Vue is updating its child.
  const child = defineComponent({
    props: { trigger: Boolean },
    setup(props) {
      watch(
        () => props.trigger,
        () => {
          if (finalInputs) {
            inputs.value = finalInputs
          } else {
            shown.value = false
          }
        },
      )

      return () => h('span')
    },
  })
  const component = defineComponent({
    livaDefinitions: [motion],
    setup() {
      const liva = resolveDirective('liva')!
      const bind = resolveDirective('liva-target')!

      return () =>
        shown.value
          ? withDirectives(
              h('div', [
                h(child, { trigger: trigger.value }),
                withDirectives(h('div', { 'data-target': 'thumb' }), [[bind, undefined, 'thumb']]),
              ]),
              [[liva, inputs.value, motion.name]],
            )
          : null
    },
  })
  const host = document.createElement('div')
  const app = createApp(component).use(
    createTestLivaPlugin({
      observe: (event) => records.push(event),
    }),
  )

  apps.push(app)
  app.mount(host)

  function patch(first: Record<string, unknown>, last: Record<string, unknown> | null) {
    finalInputs = last
    trigger.value = !trigger.value
    inputs.value = first

    return nextTick()
  }

  return { host, records, patch, shown }
}

describe('Vue motion directives', () => {
  it.each([undefined, 'Accessible motion'])(
    'publishes label metadata after created-hook DOM setup and reads fresh bounds on demand: %s',
    async (label) => {
      const records: InstanceBinding[] = []
      const component = defineComponent({
        livaDefinitions: [{ name: 'metadata', layers: [] }],
        setup() {
          const directive = resolveDirective('liva')!

          return () =>
            withDirectives(h('div', { 'aria-label': label, style: { width: '24px' } }, 'Ready'), [
              [directive, undefined, 'metadata'],
            ])
        },
      })
      const host = document.createElement('div')
      document.body.append(host)
      hosts.push(host)
      const app = createApp(component).use(
        createTestLivaPlugin({
          observe(event, binding) {
            if (event === 'mount') {
              records.push(binding)
            }
          },
        }),
      )
      apps.push(app)

      app.mount(host)

      await nextTick()

      const binding = records[0]
      const element = host.firstElementChild

      if (!(element instanceof HTMLElement)) {
        throw new Error('Expected mounted motion root')
      }

      const read = vi.spyOn(element, 'getBoundingClientRect')

      expect(binding.label).toBe(label ?? 'metadata Ready')
      expect(Object.hasOwn(binding, 'root')).toBe(false)
      expect(Object.hasOwn(binding, 'executor')).toBe(false)
      expect(Object.values(binding).some((value) => value instanceof HTMLElement)).toBe(false)
      expect(read).not.toHaveBeenCalled()

      expect(binding.bounds()?.width).toBe(24)
      element.style.width = '48px'
      expect(binding.bounds()?.width).toBe(48)
      expect(read).toHaveBeenCalledTimes(2)

      app.unmount()

      apps.splice(apps.indexOf(app), 1)

      expect(binding.bounds()).toBeUndefined()
      expect(read).toHaveBeenCalledTimes(2)
      read.mockRestore()
    },
  )

  it('mounts targets, updates inputs, rejects invalid parameters and disposes removed roots', async () => {
    const { value, shown, records, errors, host } = await mount()
    const runtime = records[0].binding.runtime

    expect(records[0].event).toBe('mount')
    expect(host.querySelector<HTMLElement>('[data-target="thumb"]')!.style.scale).toBe('1')

    value.value = { mode: 'on' }

    await nextTick()

    expect(runtime.composition.states.toggle).toBe('on')

    value.value = { mode: false }

    await nextTick()

    expect(errors.at(-1)?.code).toBe('runtime.parameter')
    expect(runtime.composition.states.toggle).toBe('on')

    shown.value = false

    await nextTick()

    expect(records.at(-1)?.event).toBe('unmount')
    expect(runtime.isDisposed).toBe(true)
    expect(host.querySelector('[data-target]')).toBeNull()
  })

  it('unregisters observer metadata and bounds and cleans native effects after a call disposer fails', async () => {
    const failure = new Error('Call disposer failed')
    const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
      value: 1,
      bind: () => () => {},
      prepareUpdate: () => ({ value: 1, commit() {}, discard() {} }),
      dispose() {
        throw failure
      },
    })
    const source = {
      ...definition,
      letBindings: [
        {
          name: 'value',
          initializer: { kind: 'call' as const, function: 'resource', arguments: [] },
        },
      ],
    }

    try {
      const { records, errors, host, value, app } = await mount(false, undefined, source)
      const binding = records[0].binding
      value.value = { mode: 'on' }

      await nextTick()

      const effects = host.getAnimations({ subtree: true })

      for (const effect of effects) {
        effect.pause()
      }

      expect(effects.length).toBeGreaterThan(0)

      apps.splice(apps.indexOf(app), 1)
      app.unmount()

      expect(records.at(-1)?.event).toBe('unmount')
      expect(records.at(-1)?.binding).toBe(binding)
      expect(binding.bounds()).toBeUndefined()
      expect(host.getAnimations({ subtree: true })).toEqual([])
      expect(errors.map(({ code, error }) => ({ code, error }))).toEqual([
        { code: 'vue.disposal', error: failure },
      ])
    } finally {
      factory.mockRestore()
    }
  })

  it('reports source metadata extraction failure before constructing application resources', async () => {
    const failure = new Error('Source metadata failed')
    const factory = vi.spyOn(functions, 'callBuiltin')
    const source: Definition = {
      name: 'metadata-failure',
      layers: [],
      letBindings: [
        { name: 'value', initializer: { kind: 'call', function: 'resource', arguments: [] } },
      ],
    }

    try {
      const { records, errors } = await mount(false, {}, source, () => {
        throw failure
      })

      expect(records).toEqual([])
      expect(factory).not.toHaveBeenCalled()
      expect(errors.map(({ code, error }) => ({ code, error }))).toEqual([
        { code: 'vue.initialization', error: failure },
      ])
    } finally {
      factory.mockRestore()
    }
  })

  it.each([false, true])(
    'cleans assembled runtime calls after attachment failure with cleanup failure=%s',
    async (cleanupFails) => {
      const failure = new Error('Executor attachment failed')
      const cleanupFailure = new Error('Call cleanup failed')
      const dispose = vi.fn<() => void>(() => {
        if (cleanupFails) {
          throw cleanupFailure
        }
      })
      const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
        value: 1,
        bind: () => () => {},
        prepareUpdate: () => {
          throw new Error('No updates in this scenario')
        },
        dispose,
      })
      const attachment = vi
        .spyOn(BrowserExecutor.prototype, 'attach')
        .mockImplementationOnce(function (this: BrowserExecutor, environment) {
          attachment.mockRestore()
          this.attach(environment)

          throw failure
        })
      const source: Definition = {
        name: 'initialization',
        layers: [],
        letBindings: [
          { name: 'value', initializer: { kind: 'call', function: 'source', arguments: [] } },
        ],
      }

      try {
        const { records, errors } = await mount(false, {}, source)
        const expected = [
          ...(cleanupFails ? [{ code: 'vue.initialization-cleanup', error: cleanupFailure }] : []),
          { code: 'vue.initialization', error: failure },
        ]

        expect(records).toEqual([])
        expect(dispose).toHaveBeenCalledTimes(1)
        expect(errors.map(({ code, error }) => ({ code, error }))).toEqual(expected)
      } finally {
        attachment.mockRestore()
        factory.mockRestore()
      }
    },
  )

  it('drives compiler-declared string choices through Vue and preserves the last valid state', async () => {
    const source = decodeBundle(JSON.stringify(constrainedFixture)).definitions[0]

    const { value, errors, host } = await mount(false, { position: 'end', axis: 'x' }, source)
    const thumb = host.querySelector<HTMLElement>('[data-target="thumb"]')

    expect(thumb?.style.opacity).toBe('0.25')
    expect(thumb?.style.getPropertyValue('--position')).toBe('end')

    value.value = { position: 'start', axis: 'x' }

    await nextTick()

    expect(thumb?.style.opacity).toBe('1')
    expect(thumb?.style.getPropertyValue('--position')).toBe('start')

    value.value = { position: 'end', axis: 'y' }

    await nextTick()

    expect(errors.at(-1)?.code).toBe('runtime.parameter')
    expect(thumb?.style.opacity).toBe('1')
    expect(thumb?.style.getPropertyValue('--position')).toBe('start')
    expect(thumb?.style.getPropertyValue('--axis')).toBe('x')

    value.value = { position: 'end', axis: 'x' }

    await nextTick()

    expect(thumb?.style.opacity).toBe('0.25')
    expect(thumb?.style.getPropertyValue('--position')).toBe('end')
  })

  it('bubbles release notifications after the source state changes and preserves repeated releases', async () => {
    const event = { kind: 'reference', path: ['pointer', 'release'] } as const
    const { host, records, errors } = await mount(
      false,
      {},
      {
        name: 'card',
        letBindings: [
          {
            name: 'pointer',
            initializer: {
              kind: 'call',
              function: 'drag',
              arguments: [{ name: 'target', value: { kind: 'reference', path: ['self'] } }],
            },
          },
        ],
        layers: [
          {
            name: 'status',
            targets: [
              {
                name: 'self',
                properties: [{ name: 'height', value: { kind: 'literal', value: '40px' } }],
              },
            ],
            initialState: 'ready',
            states: [
              { name: 'ready', targets: [] },
              { name: 'done', targets: [] },
            ],
            transitions: [
              {
                from: 'ready',
                to: 'done',
                event,
                when: { kind: 'boolean', value: true },
                transition: { targets: [] },
              },
            ],
            occurrences: [{ event, name: 'released' }],
          },
        ],
      },
    )
    const states: string[] = []
    const root = host.firstElementChild

    if (!(root instanceof HTMLElement)) {
      throw new Error('Expected a motion root')
    }

    host.addEventListener('liva-released', () =>
      states.push(records[0].binding.runtime.composition.states.status),
    )

    await userEvent.click(root)
    await userEvent.click(root)

    expect(states).toEqual(['done', 'done'])
    expect(errors).toEqual([])
  })

  const theme: Definition = {
    name: 'theme',
    parameters: [
      {
        name: 'settings',
        type: {
          kind: 'objectType',
          properties: [
            {
              name: 'color',
              type: { kind: 'objectType', properties: [{ name: 'opacity', type: 'number' }] },
            },
          ],
        },
      },
    ],
    layers: [
      {
        name: 'base',
        targets: [
          {
            name: 'thumb',
            properties: [
              {
                name: 'opacity',
                value: {
                  kind: 'template',
                  parts: [{ kind: 'reference', path: ['settings', 'color', 'opacity'] }],
                },
              },
            ],
          },
        ],
      },
    ],
  }

  it.each([false, true])(
    'tracks only declared inputs once per change (compiled %s)',
    async (compiled) => {
      const opacity = vi.fn<() => number>(() => 0.3)
      const unused = vi.fn<() => void>()
      const settings = reactive({
        color: {
          get opacity() {
            return opacity()
          },
        },
        ignored: 1,
        get unrelated() {
          return unused()
        },
      })

      const { value, host } = await mount(false, { settings }, theme, undefined, { compiled })

      expect(unused).not.toHaveBeenCalled()
      expect(opacity).toHaveBeenCalledOnce()

      settings.ignored++

      await nextTick()

      expect(opacity).toHaveBeenCalledOnce()

      value.value = { settings: { color: { opacity: 0.5 } } }

      await nextTick()

      settings.color = { opacity: 0.6 }

      await nextTick()

      expect(host.querySelector<HTMLElement>('[data-target="thumb"]')?.style.opacity).toBe('0.5')
    },
  )

  it.each([false, true])(
    'preserves event edges across two queued patches (object %s)',
    async (nested) => {
      const type = nested
        ? ({ kind: 'objectType', properties: [{ name: 'active', type: 'boolean' }] } as const)
        : 'boolean'
      const motion: Definition = {
        name: 'toggle',
        parameters: [{ name: 'input', type }],
        layers: [],
        events: [
          {
            name: 'ready',
            when: { kind: 'reference', path: nested ? ['input', 'active'] : ['input'] },
          },
        ],
      }
      const values = (active: boolean) => ({ input: nested ? { active } : active })
      const { host, patch, records } = mountQueuedPatches(motion, values(false))
      const ready = vi.fn<() => void>()

      host.addEventListener('liva-ready', ready)

      await patch(values(true), values(false))

      expect(ready).toHaveBeenCalledOnce()
      expect(records).toEqual(['mount', 'update', 'update'])
    },
  )

  it('ignores queued patches after the element is removed in the same tick', async () => {
    const { records, patch } = mountQueuedPatches(theme, { settings: { color: { opacity: 0.2 } } })

    await patch({ settings: { color: { opacity: 0.4 } } }, null)

    expect(records).toEqual(['mount', 'unmount'])
  })

  it('keeps only the last input watcher when Vue patches twice before updated hooks run', async () => {
    const stale = reactive({ color: { opacity: 0.4 } })
    const latest = reactive({ color: { opacity: 0.6 } })
    const { host, records, patch, shown } = mountQueuedPatches(theme, {
      settings: { color: { opacity: 0.2 } },
    })
    const thumb = host.querySelector<HTMLElement>('[data-target="thumb"]')

    await patch({ settings: stale }, { settings: latest })

    expect(thumb?.style.opacity).toBe('0.6')

    stale.color.opacity = 0.8

    await nextTick()

    expect(thumb?.style.opacity).toBe('0.6')

    latest.color.opacity = 0.7

    await nextTick()

    expect(thumb?.style.opacity).toBe('0.7')

    shown.value = false

    await nextTick()

    stale.color.opacity = 0.9

    await nextTick()

    expect(records.at(-1)).toBe('unmount')
  })

  it('releases the watcher when the initial validation callback unmounts the app', async () => {
    const settings = reactive<{ color?: { opacity: number } }>({})
    const { value, records, app, errors } = await mount(
      false,
      { settings: { color: { opacity: 0.3 } } },
      theme,
      undefined,
      {
        onDiagnostic: () => app.unmount(),
      },
    )

    value.value = { settings }

    await nextTick()

    expect(errors.map(({ code }) => code)).toEqual(['runtime.parameter'])
    expect(records.at(-1)?.event).toBe('unmount')

    apps.splice(apps.indexOf(app), 1)

    const opacity = vi.fn<() => number>(() => 0.5)

    settings.color = {
      get opacity() {
        return opacity()
      },
    }

    await nextTick()

    expect(opacity).not.toHaveBeenCalled()
    expect(records.at(-1)?.event).toBe('unmount')
  })

  it('tracks declared non-enumerable keys and stops tracking on unmount', async () => {
    const color = reactive(
      Object.defineProperty({ opacity: 0.2 }, 'opacity', { enumerable: false }),
    )
    const read = vi.fn<() => typeof color>(() => color)
    const settings = {
      get color() {
        return read()
      },
    }
    const { host, shown } = await mount(false, { settings }, theme)
    const thumb = host.querySelector<HTMLElement>('[data-target="thumb"]')

    color.opacity = 0.4

    await nextTick()

    expect(thumb?.style.opacity).toBe('0.4')

    shown.value = false

    await nextTick()

    read.mockClear()
    color.opacity = 0.6

    await nextTick()

    expect(read).not.toHaveBeenCalled()
  })

  it('mounts when a missing required property becomes available in place', async () => {
    const settings = reactive<{ color?: { opacity: number } }>({})
    const { errors, host, records } = await mount(false, { settings }, theme)

    expect(errors.map(({ code }) => code)).toEqual(['vue.initialization'])

    settings.color = { opacity: 0.7 }

    await nextTick()

    expect(records.map(({ event }) => event)).toContain('mount')
    expect(host.querySelector<HTMLElement>('[data-target="thumb"]')?.style.opacity).toBe('0.7')
  })

  it('keeps getter failures inside runtime diagnostics when replacing primitive inputs', async () => {
    const { value, errors, records } = await mount()
    const error = new Error('failed input')

    value.value = {
      get mode() {
        throw error
      },
    }

    await nextTick()

    expect(errors).toMatchObject([{ code: 'runtime.parameter', error }])
    expect(records.map(({ event }) => event)).not.toContain('unmount')
  })

  it('recovers after an invalid nested parameter changes in place', async () => {
    const settings = reactive<{ color: { opacity: number | string } }>({ color: { opacity: 0.2 } })
    const { errors, host } = await mount(false, { settings }, theme)
    const thumb = host.querySelector<HTMLElement>('[data-target="thumb"]')

    expect(thumb?.style.opacity).toBe('0.2')

    settings.color.opacity = 'invalid'

    await nextTick()

    expect(errors.map(({ code }) => code)).toEqual(['runtime.parameter'])
    expect(thumb?.style.opacity).toBe('0.2')

    settings.color.opacity = 0.7

    await nextTick()

    expect(thumb?.style.opacity).toBe('0.7')
    expect(errors).toHaveLength(1)
  })

  it('updates reactive parameters and reports invalid snapshots', async () => {
    const { value, records, errors, host } = await mount(true)
    const events: string[] = []

    host.addEventListener('liva-ready', (event) => events.push(event.type))
    value.value = { checked: true }

    await nextTick()

    expect(records.at(-1)?.binding.runtime.composition.states.toggle).toBe('on')
    expect(events).toEqual(['liva-ready'])

    value.value = undefined

    await nextTick()

    expect(errors.at(-1)?.code).toBe('runtime.parameter')
  })

  it.each(['missing', null])(
    'reports invalid initialization inputs without registering a runtime: %j',
    async (inputs) => {
      const { errors, records } = await mount(false, inputs)

      expect(records).toEqual([])
      expect(errors).toContainEqual(
        expect.objectContaining({
          code: 'vue.initialization',
          error: expect.objectContaining({ message: 'Motion inputs must be a parameter object' }),
        }),
      )
    },
  )

  it('reports missing definitions, recovers on updates and reconciles removed target names', async () => {
    const { name, target, records, errors } = await mount()

    name.value = 'missing'

    await nextTick()

    expect(errors.at(-1)?.code).toBe('vue.definition')

    name.value = 'toggle'

    await nextTick()

    expect(records.at(-1)?.event).toBe('mount')

    target.value = ''

    await nextTick()
    await Promise.resolve()

    expect(errors.at(-1)?.code).toBe('runtime.targets')
  })
})

describe('built-in self target', () => {
  it('binds each root independently and restores styles when a root is replaced or disposed', async () => {
    const shown = ref(true)
    const key = ref(0)
    const errors: RuntimeDiagnostic[] = []
    const component = defineComponent({
      livaDefinitions: [
        {
          name: 'root',
          layers: [
            {
              name: 'base',
              targets: [
                {
                  name: 'self',
                  properties: [
                    {
                      name: 'opacity',
                      value: {
                        kind: 'literal',
                        value: '.4',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      setup() {
        const liva = resolveDirective('liva')!

        return () =>
          shown.value
            ? [0, 1].map((id) =>
                withDirectives(
                  h('div', {
                    key: `${id}:${key.value}`,
                    'data-root': id,
                    style: { opacity: '0.9' },
                  }),
                  [[liva, undefined, 'root']],
                ),
              )
            : null
      },
    })
    const host = document.createElement('div')
    const app = createApp(component).use(
      createTestLivaPlugin({ onDiagnostic: (error) => errors.push(error) }),
    )
    hosts.push(host)
    apps.push(app)
    document.body.append(host)
    app.mount(host)

    await nextTick()
    await Promise.resolve()

    const original = host.querySelectorAll<HTMLElement>('[data-root]')

    expect([...original].map((root) => root.style.opacity)).toEqual(['0.4', '0.4'])

    key.value++

    await nextTick()
    await Promise.resolve()

    expect([...original].map((root) => root.style.opacity)).toEqual(['0.9', '0.9'])
    expect(
      [...host.querySelectorAll<HTMLElement>('[data-root]')].map((root) => root.style.opacity),
    ).toEqual(['0.4', '0.4'])

    shown.value = false

    await nextTick()

    expect(host.querySelector('[data-root]')).toBeNull()
    expect(errors).toEqual([])
  })
})

describe('compiled and full Vue integration', () => {
  it.each(['root', 'named'] as const)(
    'publishes a %s target only after all registration hooks succeed',
    async (location) => {
      const { createCompiledLivaPlugin } = await import('./compiled.ts')
      const { PresenceEntry } = await import('./presence.ts')
      const { presenceFeature } = await import('@liva-ui/runtime/features/presence')
      const entry = new PresenceEntry()
      const failure = new Error('Target registration failed')
      const errors: unknown[] = []
      const observe = vi.fn<NonNullable<LivaOptions['observe']>>()
      const ready = ref(false)
      const name = location === 'root' ? 'self' : 'box'
      const source: Definition = {
        name: 'rollback',
        layers: [
          {
            name: 'base',
            targets: [
              { name, properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.6' } }] },
            ],
          },
        ],
      }
      const component = defineComponent({
        livaDefinitions: [source],
        livaFeatures: { rollback: [presenceFeature] },
        setup() {
          const directive = resolveDirective('liva')!
          const target = resolveDirective('liva-target')!
          const owners = { owner: ['root'], value: {} }
          const metadata = { ...owners, entries: [entry] }
          const modifiers = { compiled: true }

          return () => {
            const node = h(
              'div',
              { 'data-ready': ready.value },
              location === 'root'
                ? []
                : [
                    withDirectives(h('span', { 'data-target': '' }), [
                      [target, metadata, 'box', modifiers],
                    ]),
                  ],
            )

            return withDirectives(node, [
              [directive, location === 'root' ? metadata : owners, source.name, modifiers],
            ])
          }
        },
      })
      const host = document.createElement('div')
      hosts.push(host)
      const app = createApp(component).use(
        createCompiledLivaPlugin({
          observe,
          features: [
            {
              id: 'failure',
              bindTargets: true,
              setupApp: () => ({
                bindTarget(target) {
                  if (target.name === name && !ready.value) {
                    throw failure
                  }
                },
              }),
            },
          ],
        }),
      )
      app.config.errorHandler = (error) => errors.push(error)

      apps.push(app)
      app.mount(host)
      await nextTick()

      const receiver = host.querySelector<HTMLElement>(location === 'root' ? 'div' : 'span')!
      expect(errors).toEqual([failure])
      expect(entry.targets.size).toBe(0)
      expect(receiver.style.opacity).toBe('')

      ready.value = true
      await nextTick()
      await Promise.resolve()

      expect(entry.targets.size).toBe(1)
      expect(receiver.style.opacity).toBe('0.6')
      expect(observe).toHaveBeenCalledWith('mount', expect.objectContaining({ definition: source }))
    },
  )

  it('rebinds a named alias without retiring the root or keeping a rejected name', async () => {
    const { createCompiledLivaPlugin } = await import('./compiled.ts')
    const { PresenceEntry } = await import('./presence.ts')
    const { presenceFeature } = await import('@liva-ui/runtime/features/presence')
    const { PresenceExecution } =
      await import('../../runtime/src/features/presence/presence-execution.ts')
    const capture = vi.spyOn(PresenceExecution.prototype, 'capturePresence')
    const entry = new PresenceEntry()
    const name = ref<string | undefined>('old')
    const failure = new Error('Rejected target alias')
    const errors: unknown[] = []
    const component = defineComponent({
      livaDefinitions: [{ name: 'aliases', layers: [] }],
      livaFeatures: { aliases: [presenceFeature] },
      setup() {
        const root = resolveDirective('liva')!
        const target = resolveDirective('liva-target')!
        const metadata = { owner: ['root'], value: {}, entries: [entry] }
        const compiled = { compiled: true }

        return () =>
          withDirectives(h('div'), [
            [root, metadata, 'aliases', compiled],
            [target, metadata, name.value, compiled],
          ])
      },
    })
    const host = document.createElement('div')
    hosts.push(host)
    const app = createApp(component).use(
      createCompiledLivaPlugin({
        features: [
          {
            id: 'reject-alias',
            bindTargets: true,
            setupApp: () => ({
              bindTarget(binding) {
                if (binding.name === 'invalid') {
                  throw failure
                }
              },
            }),
          },
        ],
      }),
    )
    app.config.errorHandler = (error) => errors.push(error)
    apps.push(app)

    try {
      app.mount(host)
      await nextTick()

      const cases = [
        { selected: 'old', expected: ['self', 'old'] },
        { selected: 'invalid', expected: ['self', 'old'] },
        { selected: 'changed', expected: ['self', 'changed'] },
        { selected: undefined, expected: ['self'] },
        { selected: 'restored', expected: ['self', 'restored'] },
      ]

      for (const { selected, expected } of cases) {
        name.value = selected
        await nextTick()

        entry.capture('leave')

        expect(capture).toHaveBeenLastCalledWith('leave', expected, expect.any(Object))
      }

      expect(errors).toEqual([failure])
    } finally {
      capture.mockRestore()
    }
  })

  it.each(['motion', 'root'] as const)(
    'rolls back an incomplete %s setup before publishing a mount',
    async (phase) => {
      const { createCompiledLivaPlugin } = await import('./compiled.ts')
      const source: Definition = { name: 'rollback', layers: [] }
      const failure = new Error('Feature setup failed')
      const cleanupRoot = vi.fn<() => void>()
      const cleanupMotion = vi.fn<() => void>()
      const observe = vi.fn<NonNullable<LivaOptions['observe']>>()
      const onDiagnostic = vi.fn<(diagnostic: RuntimeDiagnostic) => void>()
      const component = defineComponent({
        livaDefinitions: [source],
        setup() {
          const directive = resolveDirective('liva')!

          return () => withDirectives(h('div'), [[directive, undefined, source.name]])
        },
      })
      const host = document.createElement('div')
      hosts.push(host)
      const app = createApp(component).use(
        createCompiledLivaPlugin({
          observe,
          onDiagnostic: onDiagnostic,
          features: [
            {
              id: 'acquired',
              setupApp: () => ({
                setupMotion: () => ({ bindRoot: () => cleanupRoot, dispose: cleanupMotion }),
              }),
            },
            {
              id: 'failure',
              setupApp: () => ({
                setupMotion() {
                  if (phase === 'motion') {
                    throw failure
                  }

                  return {
                    bindRoot: () => {
                      throw failure
                    },
                  }
                },
              }),
            },
          ],
        }),
      )

      apps.push(app)
      app.mount(host)
      await nextTick()

      expect(observe).not.toHaveBeenCalled()
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: 'vue.initialization', error: failure }),
      )
      expect(cleanupMotion).toHaveBeenCalledTimes(1)
      expect(cleanupRoot).toHaveBeenCalledTimes(phase === 'root' ? 1 : 0)
    },
  )

  it('leaves Layout inactive when only an unmounted Motion uses it', async () => {
    const { createCompiledLivaPlugin } = await import('./compiled.ts')
    const { layoutFeature } = await import('@liva-ui/runtime/features/layout')
    const ticks = ref(0)
    const component = defineComponent({
      livaDefinitions: [
        { name: 'minimal', layers: [] },
        { name: 'withLayout', layers: [] },
      ],
      livaFeatures: { minimal: [], withLayout: [layoutFeature] },
      setup() {
        const root = resolveDirective('liva')!

        return () =>
          h('main', [
            withDirectives(h('div'), [[root, undefined, 'minimal']]),
            h('span', ticks.value),
          ])
      },
    })
    const host = document.createElement('div')
    hosts.push(host)
    const app = createApp(component).use(createCompiledLivaPlugin())
    apps.push(app)
    app.mount(host)
    await nextTick()

    const bind = vi.spyOn(BrowserExecutor.prototype, 'bind')

    try {
      ticks.value++
      await nextTick()
      await Promise.resolve()

      expect(host.textContent).toBe('1')
      expect(bind).not.toHaveBeenCalled()
    } finally {
      bind.mockRestore()
    }
  })

  it('separates synchronous app updates from manual playback with a shared preview plugin', async () => {
    const { createPreviewFeature } = await import('@liva-ui/runtime/features/preview')
    const updates: (object | undefined)[] = []
    const records: InstanceBinding[] = []
    const feature = createPreviewFeature(
      [],
      (_inspection, _browser, _previous, _effects, _phase, update) => {
        updates.push(update)
      },
    )
    const observe: NonNullable<LivaOptions['observe']> = (event, binding) => {
      if (event === 'mount') {
        records.push(binding)
      }
    }
    const plugin = createTestLivaPlugin({ features: [feature], observe })
    const plain = createTestLivaPlugin({ observe })
    const mode = ref('off')
    const component = defineComponent({
      livaDefinitions: [definition],
      setup() {
        const root = resolveDirective('liva')!
        const target = resolveDirective('liva-target')!

        return () =>
          withDirectives(
            h(
              'div',
              ['track', 'thumb'].map((name) =>
                withDirectives(h('div'), [[target, undefined, name]]),
              ),
            ),
            [[root, { mode: mode.value }, 'toggle']],
          )
      },
    })

    for (const integration of [plugin, plugin, plain]) {
      const host = document.createElement('div')
      document.body.append(host)
      hosts.push(host)
      const app = createApp(component).use(integration)
      apps.push(app)
      app.mount(host)
    }

    await nextTick()
    mode.value = 'on'
    await nextTick()

    expect(records.map((record) => !!record.inspection)).toEqual([true, true, false])
    expect(hosts.every((host) => host.getAnimations({ subtree: true }).length > 0)).toBe(true)
    expect(updates).toHaveLength(2)
    expect(updates[0]).toBeDefined()
    expect(updates[1]).toBeDefined()
    expect(updates[1]).not.toBe(updates[0])

    await Promise.all(
      hosts.flatMap((host) => host.getAnimations({ subtree: true }).map((a) => a.finished)),
    )

    for (const record of records) {
      record.runtime.updateParameters({ mode: 'off' })
    }

    expect(updates.slice(2)).toEqual([undefined, undefined])
  })

  it('enables preview through an app feature on a compiled Motion without controller bindings', async () => {
    const { createCompiledLivaPlugin } = await import('./compiled.ts')
    const { createPreviewFeature } = await import('@liva-ui/runtime/features/preview')
    const source: Definition = {
      name: 'fade',
      layers: [
        {
          name: 'base',
          timing: { kind: 'tween', durationMs: 100, easing: 'linear' },
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.4' } }],
            },
          ],
        },
        {
          name: 'active',
          when: { kind: 'boolean', value: false },
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }],
            },
          ],
        },
      ],
    }
    const records: InstanceBinding[] = []
    const component = defineComponent({
      livaDefinitions: [source],
      livaFeatures: { fade: [] },
      setup() {
        const directive = resolveDirective('liva')!

        return () => withDirectives(h('div'), [[directive, {}, source.name]])
      },
    })
    const host = document.createElement('div')
    document.body.append(host)
    hosts.push(host)
    const app = createApp(component).use(
      createCompiledLivaPlugin({
        features: [createPreviewFeature([])],
        observe(event, binding) {
          if (event === 'mount') {
            records.push(binding)
          }
        },
      }),
    )
    apps.push(app)
    app.mount(host)
    await nextTick()

    const [record] = records
    const element = host.querySelector('div')!
    expect(element.style.opacity).toBe('0.4')
    expect(record.inspection).toBeDefined()

    const preview = record.inspection!.previewComposition(record.runtime.composition, {
      layers: { base: true, active: true },
      states: {},
    })
    preview.seek(50)

    expect(element.getAnimations().map((animation) => animation.playState)).toEqual(['paused'])
    expect(Number(getComputedStyle(element).opacity)).toBeGreaterThan(0.4)

    preview.end()

    expect(element.getAnimations()).toEqual([])
    expect(element.style.opacity).toBe('0.4')
  })

  it('registers compiled child Presence targets and releases them through the thin plugin', async () => {
    const { createCompiledLivaPlugin } = await import('./compiled.ts')
    const { presenceFeature } = await import('@liva-ui/runtime/features/presence')
    const { PresenceEntry } = await import('./presence.ts')
    const shown = ref(true)
    const entry = new PresenceEntry()
    const source: Definition = {
      name: 'fade',
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'badge',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.7' } }],
            },
          ],
        },
      ],
      enter: { targets: [] },
    }
    const owner = ['root']
    const component = defineComponent({
      livaDefinitions: [source],
      livaFeatures: { fade: [presenceFeature] },
      setup() {
        const root = resolveDirective('liva')!
        const target = resolveDirective('liva-target')!

        return () =>
          shown.value
            ? withDirectives(
                h('div', [
                  withDirectives(h('span', { 'data-target': 'badge' }), [
                    [target, { owner, entries: [entry] }, 'badge', { compiled: true }],
                  ]),
                ]),
                [[root, { value: {}, owner }, source.name, { compiled: true }]],
              )
            : null
      },
    })
    const host = document.createElement('div')
    document.body.append(host)
    hosts.push(host)
    const app = createApp(component).use(createCompiledLivaPlugin())
    apps.push(app)
    app.mount(host)

    await nextTick()
    await Promise.resolve()

    expect(entry.targets.size).toBe(1)
    expect(host.querySelector<HTMLElement>('[data-target="badge"]')?.style.opacity).toBe('0.7')

    shown.value = false
    await nextTick()

    expect(entry.targets.size).toBe(0)
    expect(host.querySelector('[data-target="badge"]')).toBeNull()
  })
})

it.each(['Screen', 'Inner', 'Wrapper'])(
  'observes the named consumer or root %s of a motion',
  (name) => {
    const names: (string | undefined)[] = []
    const child = defineComponent({
      name: 'Inner',
      livaDefinitions: [definition],
      setup() {
        const motion = resolveDirective('liva')!
        return () => withDirectives(h('div'), [[motion, { mode: 'off' }, 'toggle']])
      },
    })
    const host = document.createElement('div')
    hosts.push(host)
    function Wrapper() {
      return h(child)
    }
    const component = name === 'Screen' ? { name: 'Screen', render: () => h(child) } : child
    const app = createApp(name === 'Wrapper' ? Wrapper : component).use(
      createTestLivaPlugin({
        observe(event, binding) {
          if (event === 'mount') {
            names.push(binding.component)
          }
        },
      }),
    )
    apps.push(app)
    app.mount(host)
    expect(names).toEqual([name])
  },
)
