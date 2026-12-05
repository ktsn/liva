import { afterAll, expect, it, vi } from 'vite-plus/test'
import { createApp, defineComponent, h, nextTick, ref, resolveDirective, withDirectives } from 'vue'

vi.hoisted(() => vi.stubGlobal('LIVA_EDITOR_RUNTIME', false))
afterAll(() => vi.unstubAllGlobals())

it.each(['generated', 'custom'] as const)(
  'plays generated definitions through the %s Vue integration',
  async (entry) => {
    const [
      { createCompiledLivaPlugin, createGeneratedLivaPlugin },
      { default: attachDefinitions },
    ] = await Promise.all([
      import('./compiled.ts'),
      import('./__test__/generated-playback.liv?generated-playback'),
    ])
    const active = ref(false)
    const duration = ref(40)
    const offset = ref(0)
    const component = defineComponent({
      setup() {
        const motion = resolveDirective('liva')!
        const target = resolveDirective('liva-target')!
        return () =>
          withDirectives(
            h(
              'button',
              {
                style: {
                  width: active.value ? '88px' : '68px',
                  marginLeft: active.value ? '40px' : '',
                  transform: active.value ? 'translateX(20px)' : '',
                },
              },
              'Replay',
            ),
            [
              [
                motion,
                { active: active.value, duration: duration.value, offset: offset.value },
                'playback',
              ],
              [target, undefined, 'button'],
            ],
          )
      },
    })
    const host = document.createElement('div')
    document.body.append(host)
    attachDefinitions(component)
    const diagnostics = vi.fn<(value: unknown) => void>()
    const app = createApp(component)
    app.use(
      entry === 'generated'
        ? createGeneratedLivaPlugin()
        : createCompiledLivaPlugin({ onDiagnostic: diagnostics }),
    )
    app.mount(host)
    try {
      const button = host.querySelector('button')!
      await expect.poll(() => button.style.getPropertyValue('--observed-width')).toBe('68px')
      expect(button.style.getPropertyValue('--state')).toBe('off')
      active.value = true
      duration.value = 75
      await nextTick()
      await expect.poll(() => button.style.getPropertyValue('--state')).toBe('on')
      await expect.poll(() => getComputedStyle(button).opacity).toBe('1')
      await expect.poll(() => getComputedStyle(button).borderRadius).toBe('6px')
      expect(button.style.transform).toBe('translateX(20px)')
      offset.value = 10
      await expect.poll(() => Number.parseFloat(getComputedStyle(button).translate)).toBe(10)
      active.value = false
      await nextTick()
      await expect.poll(() => button.style.getPropertyValue('--state')).toBe('off')
      await expect.poll(() => getComputedStyle(button).translate).toBe('0px')
      await expect.poll(() => getComputedStyle(button).borderRadius).toBe('2px')
      expect(button.style.transform).toBe('')
      expect(diagnostics).not.toHaveBeenCalled()
    } finally {
      app.unmount()
      expect(host.children).toHaveLength(0)
      host.remove()
    }
  },
)

it('initializes a generated component that declares no feature hooks', async () => {
  const { createGeneratedLivaPlugin } = await import('./compiled.ts')
  const { default: attachDefinitions } =
    await import('./__test__/generated-playback.liv?generated-playback')
  const name = ref('plain')
  const component = defineComponent({
    setup() {
      const motion = resolveDirective('liva')!
      const target = resolveDirective('liva-target')!
      return () =>
        withDirectives(h('div', [withDirectives(h('span'), [[target, undefined, 'other']])]), [
          [motion, undefined, name.value],
        ])
    },
  })
  attachDefinitions(component)
  delete component.livaFeatures
  delete component.livaTargetFeatures
  const host = document.createElement('div')
  const app = createApp(component).use(createGeneratedLivaPlugin())
  const error = vi.fn<() => void>()
  app.config.errorHandler = error
  document.body.append(host)
  app.mount(host)
  try {
    await nextTick()
    expect(host.querySelector('span')).toBeInstanceOf(HTMLSpanElement)
    expect(host.querySelector('div')?.style.opacity).toBe('0.6')
    name.value = 'alternate'
    await expect.poll(() => host.querySelector('div')?.style.opacity).toBe('0.7')
    expect(error).not.toHaveBeenCalled()
  } finally {
    app.unmount()
    host.remove()
  }
})

it('honors optional targets and completes playback owned by a manually installed feature', async () => {
  const { createCompiledLivaPlugin } = await import('./compiled.ts')
  const { default: attachDefinitions } =
    await import('./__test__/generated-playback.liv?generated-playback')
  const active = ref(false)
  const optionalTargets = vi.fn<() => ReadonlySet<string>>(() => new Set(['optional']))
  const finish = vi.fn<(effect: number) => void>()
  const fail = vi.fn<(error: unknown) => void>()
  const replaceEffects = vi.fn<(removed: readonly number[], added: readonly number[]) => void>()
  const owner = { retainOnDispose: false, isFinished: false, finish, fail, replaceEffects }
  const component = defineComponent({
    setup() {
      const motion = resolveDirective('liva')!
      return () => withDirectives(h('div'), [[motion, { active: active.value }, 'custom']])
    },
  })
  attachDefinitions(component)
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
