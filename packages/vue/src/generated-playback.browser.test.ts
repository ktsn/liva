import { expect, it, vi } from 'vite-plus/test'
import { createApp, defineComponent, h, nextTick, ref, resolveDirective, withDirectives } from 'vue'
import { PresenceEntry, type Definition } from '@liva-ui/runtime'
import { linearFeature } from '@liva-ui/runtime/features/linear'
import { presenceFeature } from '@liva-ui/runtime/features/presence'
import { tweenFeature } from '@liva-ui/runtime/features/tween'
import { PresenceBindings } from '../../runtime/src/features/presence/presence-bindings.ts'
import { createCompiledLivaPlugin, createGeneratedLivaPlugin } from './compiled.ts'

it('initializes a generated component that declares no feature hooks', async () => {
  const motionName = ref('plain')
  const component = defineComponent({
    livaDefinitions: [
      { name: 'plain', opacity: '0.6' },
      { name: 'alternate', opacity: '0.7' },
    ].map(({ name, opacity }): Definition => ({
      name,
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: opacity } }],
            },
          ],
        },
      ],
    })),
    setup() {
      const motion = resolveDirective('liva')!
      const target = resolveDirective('liva-target')!

      return () =>
        withDirectives(h('div', [withDirectives(h('span'), [[target, undefined, 'other']])]), [
          [motion, undefined, motionName.value],
        ])
    },
  })
  const host = document.createElement('div')
  const app = createApp(component).use(createGeneratedLivaPlugin())
  const error = vi.fn<() => void>()

  app.config.errorHandler = error
  document.body.append(host)
  const mounted = app.mount(host)

  try {
    await nextTick()

    expect(host.querySelector('span')).toBeInstanceOf(HTMLSpanElement)
    expect(host.querySelector('div')?.style.opacity).toBe('0.6')

    mounted.$forceUpdate()
    await nextTick()
    expect(host.querySelector('div')?.style.opacity).toBe('0.6')

    motionName.value = 'alternate'

    await expect.poll(() => host.querySelector('div')?.style.opacity).toBe('0.7')
    expect(error).not.toHaveBeenCalled()
  } finally {
    app.unmount()
    host.remove()
  }
})

it('registers a shared Presence feature once per target before a Motion mounts', async () => {
  const entry = new PresenceEntry()
  const register = vi.spyOn(PresenceBindings.prototype, 'registerTarget')
  const component = defineComponent({
    livaDefinitions: [
      { name: 'fade', layers: [] },
      { name: 'alternate', layers: [] },
    ],
    livaFeatures: { fade: [tweenFeature, presenceFeature], alternate: [presenceFeature] },
    setup() {
      const target = resolveDirective('liva-target')!
      const metadata = { owner: ['root'], entries: [entry] }

      return () =>
        h(
          'section',
          ['first', 'second'].map((name) =>
            withDirectives(h('span', { key: name }), [
              [target, metadata, name, { compiled: true }],
            ]),
          ),
        )
    },
  })
  const host = document.createElement('div')
  const app = createApp(component).use(createGeneratedLivaPlugin())

  document.body.append(host)
  app.mount(host)

  try {
    await nextTick()

    expect(entry.targets.size).toBe(2)
    expect(register.mock.calls.map(([target]) => target.name)).toEqual(['first', 'second'])
  } finally {
    app.unmount()
    host.remove()
    register.mockRestore()
  }
})

it('honors optional targets and completes playback owned by a manually installed feature', async () => {
  const active = ref(false)
  const optionalTargets = vi.fn<() => ReadonlySet<string>>(() => new Set(['optional']))
  const finish = vi.fn<(effect: number) => void>()
  const fail = vi.fn<(error: unknown) => void>()
  const replaceEffects = vi.fn<(removed: readonly number[], added: readonly number[]) => void>()
  const owner = { retainOnDispose: false, isFinished: false, finish, fail, replaceEffects }
  const component = defineComponent({
    livaDefinitions: [
      {
        name: 'custom',
        parameters: [{ name: 'active', type: 'boolean' }],
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.3' } }],
              },
              {
                name: 'optional',
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.5' } }],
              },
            ],
          },
          {
            name: 'active',
            when: { kind: 'reference', path: ['active'] },
            timingExpression: {
              kind: 'call',
              function: 'tween',
              arguments: [
                { name: 'duration', value: { kind: 'number', value: 40 } },
                { name: 'easing', value: { kind: 'reference', path: ['linear'] } },
              ],
            },
            targets: [
              {
                name: 'self',
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }],
              },
            ],
          },
        ],
      },
    ],
    livaFeatures: { custom: [linearFeature, tweenFeature] },
    setup() {
      const motion = resolveDirective('liva')!

      return () => withDirectives(h('div'), [[motion, { active: active.value }, 'custom']])
    },
  })
  const host = document.createElement('div')

  document.body.append(host)

  const app = createApp(component).use(
    createCompiledLivaPlugin({
      features: [
        { id: 'empty', setupApp: () => ({ setupMotion: () => ({}) }) },
        {
          id: 'custom',
          setupApp: () => ({
            setupMotion: () => ({ optionalTargets, effectOwner: () => owner }),
          }),
        },
      ],
    }),
  )

  app.mount(host)

  try {
    const element = host.querySelector('div')!

    await expect.poll(() => element.style.opacity).toBe('0.3')
    expect(optionalTargets).toHaveBeenCalled()

    active.value = true

    await expect.poll(() => element.style.opacity).toBe('1')
    await expect.poll(() => finish.mock.calls.length).toBe(1)

    expect(fail).not.toHaveBeenCalled()
    expect(replaceEffects).toHaveBeenCalledWith([], [finish.mock.calls[0][0]])
  } finally {
    app.unmount()
    host.remove()
  }
})
