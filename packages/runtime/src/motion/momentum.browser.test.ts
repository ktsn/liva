import { MotionHistory } from './motion-history.ts'
import {
  assembleRuntime,
  nativeEffects,
  type RuntimeAssembly,
} from '../__test__/helpers/assembly.ts'
import { capturePresence } from '../__test__/helpers/presence.ts'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { RuntimeDiagnostic } from '../execution/execution-contracts.ts'
import type { Definition, Timing } from '../model/definition.ts'
import { PresenceOperation } from '../features/presence/presence-operation.ts'
import { springMotion } from '../features/spring/property-motion.ts'
import { decodeProperty } from './property-codec.ts'

const physics: Timing = { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 }
const instances: RuntimeAssembly[] = []
const elements: HTMLElement[] = []

function setup(
  property: string,
  destination: string,
  timing: Timing = physics,
  additional: Definition['layers'] = [],
  options?: {
    configure: (definition: Definition) => Definition
    targets?: readonly (readonly [string, HTMLElement])[]
    parameters?: Readonly<Record<string, boolean>>
  },
) {
  const parent = document.createElement('div')
  parent.style.cssText = 'position:relative;width:400px;height:300px;'
  const element = document.createElement('div')
  element.style.cssText =
    'position:absolute;width:100px;height:80px;left:0;top:0;translate:0px 0px;'
  parent.append(element)
  document.body.append(parent)
  elements.push(parent)
  const errors: RuntimeDiagnostic[] = []
  const definition: Definition = {
    name: 'momentum',
    parameters: [{ name: 'enabled', type: 'boolean' }],
    layers: [
      {
        name: 'base',
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: property,
                value: {
                  kind: 'literal',
                  value: property === 'inset' ? '0px' : property === 'width' ? '100px' : '0px 0px',
                },
                timing,
              },
            ],
          },
        ],
      },
      {
        name: 'active',
        when: { kind: 'reference', path: ['enabled'] },
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: property,
                value: {
                  kind: 'literal',
                  value: destination,
                },
                timing,
              },
            ],
          },
        ],
      },
      ...additional,
    ],
  }
  const source = options ? options.configure(definition) : definition
  const instance = assembleRuntime(source, { enabled: false, ...options?.parameters }, (error) =>
    errors.push(error),
  )
  instances.push(instance)
  instance.executor.bind([['self', element], ...(options?.targets ?? [])])

  return { instance, element, parent, errors }
}

async function frames() {
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  )
}

function animationFor(receiver: HTMLElement, property: string) {
  const animation = receiver
    .getAnimations()
    .find(
      ({ effect }) =>
        effect instanceof KeyframeEffect && effect.getKeyframes()[0][property] !== undefined,
    )

  if (!animation) {
    throw new Error(`Expected ${property} animation for ${receiver.dir} receiver`)
  }

  return animation
}

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.runtime.dispose()
  }

  for (const element of elements.splice(0)) {
    element.remove()
  }
})

describe('displayed momentum integration', () => {
  it('hands ordinary velocity into leave and its spring trajectory back into re-entry', async () => {
    const timing = { kind: 'spring-physics', stiffness: 100, damping: 20, mass: 1 } as const
    const { instance, element, errors } = setup(
      'translate',
      '100px',
      { kind: 'tween', durationMs: 1000, easing: 'linear' },
      [],
      {
        configure: (definition) => ({
          ...definition,
          enter: {
            timing,
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'translate',
                    keyframes: [{ offset: 0, value: { kind: 'literal', value: '0px' } }],
                  },
                ],
              },
            ],
          },
          leave: {
            timing,
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'translate',
                    keyframes: [{ offset: 1, value: { kind: 'literal', value: '200px' } }],
                  },
                ],
              },
            ],
          },
        }),
      },
    )
    instance.runtime.updateParameters({ enabled: true })

    const ordinary = element.getAnimations()[0]

    ordinary.pause()
    ordinary.currentTime = 250

    const observations = vi.spyOn(MotionHistory.prototype, 'observeSpring')
    const leave = new PresenceOperation(capturePresence(instance, 'leave', ['self']), 'leave')
    let enter: PresenceOperation | undefined

    try {
      leave.initialize()
      leave.play()

      const outgoing = element.getAnimations()[0]

      outgoing.pause()
      outgoing.currentTime = 250

      const observation = observations.mock.results[0].value
      const displayedValue = decodeProperty(element, 'translate')?.values[0]
      const expected = springMotion(timing, [25, 0, 0], [200, 0, 0], [0.1, 0, 0]).sample(250)

      expect(observation.start?.value[0]).toBeCloseTo(25, 5)
      expect(observation.start?.velocity[0]).toBeCloseTo(0.1, 5)

      const work = capturePresence(instance, 'enter', ['self'], { interrupted: true })

      observations.mockClear()
      enter = new PresenceOperation(work, 'enter')
      enter.initialize(leave)
      enter.play()

      const incoming = element.getAnimations()[0]
      const reentry = observations.mock.results[0].value

      expect(reentry.start?.value[0]).toBe(displayedValue)
      expect(reentry.start?.velocity[0]).toBeCloseTo(expected.velocity[0], 5)

      incoming.finish()

      expect(await enter.finished).toBe('completed')
      expect(element.style.translate).toBe('100px')
      expect(errors).toEqual([])
    } finally {
      observations.mockRestore()
      leave.cancel('owner-teardown')
      enter?.cancel('owner-teardown')
    }
  })

  it('reports reconciliation failures even after the completed effect has been removed', async () => {
    const { instance, element, errors } = setup('width', '200px', {
      kind: 'tween',
      durationMs: 1000,
      easing: 'linear',
    })
    instance.runtime.updateParameters({ enabled: true })
    const animations = [...nativeEffects(instance.executor)]
    const failure = new Error('Failed to write the accepted cascade')
    const write = vi.spyOn(element.style, 'setProperty').mockImplementationOnce(() => {
      throw failure
    })

    try {
      for (const animation of animations) {
        animation.finish()
      }

      await frames()

      expect(nativeEffects(instance.executor)).toEqual([])
      expect(errors).toEqual([
        expect.objectContaining({ code: 'runtime.animation', error: failure }),
      ])
    } finally {
      write.mockRestore()
    }
  })

  it.each([
    ['margin', '20px', 'margin-left', '40px', '40px'],
    ['background', 'blue', 'background-color', 'green', 'rgb(0, 128, 0)'],
  ])(
    'restores the winning %s longhand after shorthand completion',
    async (property, destination, longhand, value, expected) => {
      const { instance, element, errors } = setup(
        property,
        destination,
        {
          kind: 'tween',
          durationMs: 1000,
          easing: 'linear',
        },
        [
          {
            name: 'override',
            when: { kind: 'reference', path: ['enabled'] },
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: longhand,
                    value: { kind: 'literal', value },
                    timing: { kind: 'tween', durationMs: 0, easing: 'linear' },
                  },
                ],
              },
            ],
          },
        ],
      )
      instance.runtime.updateParameters({ enabled: true })
      const animations = [...nativeEffects(instance.executor)]

      for (const animation of animations) {
        animation.finish()
      }

      await Promise.all(animations.map((animation) => animation.finished))

      expect(getComputedStyle(element).getPropertyValue(longhand)).toBe(expected)
      expect(errors).toEqual([])
    },
  )

  it('interrupts only the changed shorthand components on receivers with different directions', async () => {
    const other = document.createElement('div')
    other.dir = 'rtl'
    other.style.position = 'relative'
    document.body.append(other)
    elements.push(other)

    const timing = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
    const { instance, element, errors } = setup('inset-inline', '100px 200px', timing, [], {
      targets: [['self', other]],
      parameters: { shifted: false },
      configure: (definition) => ({
        ...definition,
        enter: { targets: [] },
        parameters: [...(definition.parameters ?? []), { name: 'shifted', type: 'boolean' }],
        layers: [
          ...definition.layers,
          {
            name: 'shifted',
            when: { kind: 'reference', path: ['shifted'] },
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'inset-inline',
                    value: { kind: 'literal', value: '60px 180px' },
                    timing,
                  },
                ],
              },
            ],
          },
          {
            name: 'override',
            when: { kind: 'reference', path: ['enabled'] },
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'inset-inline-end',
                    value: { kind: 'literal', value: '80px' },
                    timing,
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    element.dir = 'ltr'

    instance.runtime.updateParameters({ enabled: true, shifted: false })

    const initial = [element, other].map((receiver, index) => {
      const start = index === 0 ? 'left' : 'right'
      const end = index === 0 ? 'right' : 'left'
      const running = animationFor(receiver, start)
      const retained = animationFor(receiver, end)

      for (const animation of [running, retained]) {
        animation.pause()
        animation.currentTime = index === 0 ? 250 : 750
      }

      const displayed = getComputedStyle(receiver).getPropertyValue(start)

      expect(displayed).toBe(index === 0 ? '25px' : '75px')

      return {
        receiver,
        start,
        end,
        running,
        retained,
        displayed,
      }
    })

    instance.runtime.updateParameters({ enabled: true, shifted: true })

    for (const { receiver, start, end, running, retained, displayed } of initial) {
      const replacement = animationFor(receiver, start)
      replacement.pause()
      replacement.currentTime = 0

      expect(running.playState).toBe('idle')
      expect(animationFor(receiver, end)).toBe(retained)
      expect(getComputedStyle(receiver).getPropertyValue(start)).toBe(displayed)

      replacement.finish()
      await replacement.finished

      expect(getComputedStyle(receiver).getPropertyValue(start)).toBe('60px')
      expect(animationFor(receiver, end)).toBe(retained)
    }

    expect(errors).toEqual([])
  })

  it('reconciles a completed track without rewriting unrelated receiving elements', async () => {
    const other = document.createElement('div')
    other.style.cssText = 'width:100px;height:80px;'
    document.body.append(other)
    elements.push(other)
    const { instance, element, errors } = setup(
      'width',
      '200px',
      { kind: 'tween', durationMs: 1000, easing: 'linear' },
      [],
      {
        configure: (definition) => ({
          ...definition,
          layers: definition.layers.map((layer) => ({
            ...layer,
            targets: [...layer.targets, { ...layer.targets[0], name: 'other' }],
          })),
        }),
        targets: [['other', other]],
      },
    )

    instance.runtime.updateParameters({ enabled: true })
    const finished = nativeEffects(instance.executor).find(
      (animation) =>
        animation.effect instanceof KeyframeEffect && animation.effect.target === element,
    )

    if (!finished) {
      throw new Error('Expected an animation for the receiving element')
    }

    const writes = vi.spyOn(other.style, 'setProperty')

    finished.finish()
    await finished.finished

    expect(writes).not.toHaveBeenCalled()
    expect(element.style.width).toBe('200px')
    expect(nativeEffects(instance.executor)).toHaveLength(1)
    expect(errors).toEqual([])

    writes.mockRestore()
  })

  it('reports reference-retarget failures with their original error and recovers on a later frame', async () => {
    const { instance, element, errors } = setup('translate', '100% 0px')
    instance.runtime.updateParameters({ enabled: true })
    const failure = new Error('Failed to sample replacement effect')
    const sampling = vi.spyOn(MotionHistory.prototype, 'read').mockImplementationOnce(() => {
      throw failure
    })
    element.style.width = '200px'

    await frames()
    await frames()
    sampling.mockRestore()

    expect(errors).toEqual([expect.objectContaining({ code: 'runtime.animation', error: failure })])
    expect(nativeEffects(instance.executor)).toHaveLength(1)
  })

  it('retargets a reference changed immediately before effect completion', async () => {
    const { instance, element, errors } = setup('translate', '100% 0px')
    instance.runtime.updateParameters({ enabled: true })
    const first = nativeEffects(instance.executor)[0]
    element.style.width = '200px'

    first.finish()
    await first.finished
    await Promise.resolve()

    expect(nativeEffects(instance.executor)[0]).not.toBe(first)
    const replacement = nativeEffects(instance.executor)[0]
    replacement.pause()
    await frames()

    expect(nativeEffects(instance.executor)[0]).toBe(replacement)
    instance.runtime.dispose()
    await frames()

    expect(element.getAnimations()).toHaveLength(0)
    expect(errors).toEqual([])
  })

  it('retargets a relative destination when its reference changes without a position jump', async () => {
    const { instance, element, errors } = setup('translate', '100% 0px')
    instance.runtime.updateParameters({ enabled: true })
    const first = nativeEffects(instance.executor)[0]
    first.pause()
    first.currentTime = 60
    const before = decodeProperty(element, 'translate')?.values[0]
    element.style.width = '200px'
    first.playbackRate = 0
    first.play()

    await frames()

    const replacement = nativeEffects(instance.executor)[0]
    expect(replacement).not.toBe(first)
    expect(first.playState).toBe('idle')
    replacement.pause()
    replacement.currentTime = 0
    expect(decodeProperty(element, 'translate')?.values[0]).toBeCloseTo(before ?? 0, 2)
    replacement.finish()
    await replacement.finished
    await frames()

    expect(decodeProperty(element, 'translate')?.values[0]).toBe(200)
    expect(element.style.translate).toBe('100%')
    expect(errors).toEqual([])
  })

  it('preserves independent inset ownership and restores authored shorthand units', async () => {
    const { instance, element, errors } = setup('inset', '10% 20%', physics, [
      {
        name: 'left',
        when: { kind: 'reference', path: ['enabled'] },
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: 'left',
                value: {
                  kind: 'literal',
                  value: '40px',
                },
              },
            ],
          },
        ],
      },
    ])

    instance.runtime.updateParameters({ enabled: true })

    expect(nativeEffects(instance.executor)).toHaveLength(3)
    expect(getComputedStyle(element).left).toBe('40px')
    const animations = [...nativeEffects(instance.executor)]

    for (const animation of animations) {
      animation.finish()
    }

    await Promise.all(animations.map((animation) => animation.finished))
    await frames()

    expect(getComputedStyle(element).top).toBe('30px')
    expect(getComputedStyle(element).right).toBe('80px')
    expect(getComputedStyle(element).left).toBe('40px')
    expect(errors).toEqual([])
  })

  it('preserves velocity and independent axes through repeated spring interruptions', () => {
    const { instance, element, errors } = setup('translate', '100px 200px')
    instance.runtime.updateParameters({ enabled: true })
    const first = nativeEffects(instance.executor)[0]
    first.pause()
    first.currentTime = 60
    const pose = decodeProperty(element, 'translate')?.values

    instance.runtime.updateParameters({ enabled: false })
    const second = nativeEffects(instance.executor)[0]
    second.pause()
    second.currentTime = 0

    expect(decodeProperty(element, 'translate')?.values[0]).toBeCloseTo(pose?.[0] ?? 0, 2)
    second.currentTime = 1
    const initial = decodeProperty(element, 'translate')?.values
    expect(initial?.[0]).toBeGreaterThan(pose?.[0] ?? 0)
    expect(initial?.[1]).toBeGreaterThan(pose?.[1] ?? 0)
    second.currentTime = 80

    instance.runtime.updateParameters({ enabled: true })

    expect(second.playState).toBe('idle')
    expect(nativeEffects(instance.executor)).toHaveLength(1)
    expect(first.playState).toBe('idle')
    expect(errors).toEqual([])
  })
})
