import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  assembleRuntime,
  nativeEffects,
  type RuntimeAssembly,
} from '../__test__/helpers/assembly.ts'
import { capturePresence } from '../__test__/helpers/presence.ts'
import { PresenceOperation } from '../features/presence/presence-operation.ts'
import * as builtins from '../__test__/helpers/builtins.ts'
import type { Definition, Expression, Layer, LetBinding } from '../model/definition.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'

vi.mock('../__test__/helpers/builtins.ts', { spy: true })

const instances: RuntimeAssembly[] = []
const elements: HTMLElement[] = []
const ref = (name: string): Expression => ({ kind: 'reference', path: [name] })
const resource: LetBinding = {
  name: 'sample',
  initializer: { kind: 'call', function: 'resource', arguments: [] },
}
const midpoint: Expression = {
  kind: 'binary',
  operator: '+',
  left: ref('sample'),
  right: ref('offset'),
}

const reciprocal: Expression = {
  kind: 'binary',
  operator: '/',
  left: { kind: 'number', value: 1 },
  right: ref('offset'),
}

function setup(
  point: Expression = midpoint,
  repeat = false,
  includeScale = false,
  overlays: readonly Layer[] = [],
) {
  const active = new Set<number>()
  let index = 0
  const errors: RuntimeDiagnostic[] = []
  const publish = new Map<number, (number: number) => void>()

  vi.spyOn(builtins, 'callBuiltin').mockImplementation(() => {
    const id = ++index
    let value = id / 10

    return {
      get value() {
        return value
      },
      bind(_targets, notify) {
        active.add(id)
        publish.set(id, (next) => {
          value = next
          notify(value)
        })

        return () => {
          active.delete(id)
          publish.delete(id)
        }
      },
    }
  })

  const definition: Definition = {
    name: 'step',
    leave: {
      timing: { kind: 'tween', durationMs: 10000, easing: 'linear' },
      targets: [
        {
          name: 'self',
          properties: [
            {
              name: 'opacity',
              keyframes: [{ offset: 1, value: { kind: 'literal', value: '0' } }],
            },
          ],
        },
      ],
    },
    parameters: [
      { name: 'go', type: 'boolean' },
      { name: 'offset', type: 'number' },
    ],
    layers: [
      {
        name: 'step',
        targets: [],
        initialState: 'idle',
        states: [
          {
            name: 'idle',
            letBindings: repeat ? [resource] : [],
            targets: [
              {
                name: 'self',
                properties: [
                  { name: 'opacity', value: { kind: 'literal', value: '0' } },
                  ...(includeScale
                    ? [{ name: 'scale', value: { kind: 'literal' as const, value: '1' } }]
                    : []),
                ],
              },
            ],
          },
          {
            name: 'moving',
            letBindings: point === midpoint ? [] : [{ ...resource, name: 'waiting' }],
            targets: [
              {
                name: 'self',
                properties: [
                  { name: 'opacity', value: { kind: 'literal', value: '1' } },
                  ...(includeScale
                    ? [{ name: 'scale', value: { kind: 'literal' as const, value: '2' } }]
                    : []),
                ],
              },
            ],
          },
        ],
        transitions: [
          {
            from: 'idle',
            to: repeat ? 'idle' : 'moving',
            when: ref('go'),
            transition: {
              letBindings: repeat ? [{ name: 'captured', initializer: ref('sample') }] : [resource],
              timing: { kind: 'tween', durationMs: 10000, easing: 'linear' },
              targets: [
                {
                  name: 'self',
                  properties: [
                    {
                      name: 'opacity',
                      keyframes: [
                        {
                          offset: 0.5,
                          value: { kind: 'template', parts: [repeat ? ref('captured') : point] },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
          {
            from: 'moving',
            to: 'idle',
            when: {
              kind: 'binary',
              operator: '<',
              left: ref('offset'),
              right: { kind: 'number', value: 0 },
            },
            transition: { targets: [] },
          },
        ],
      },
      ...overlays,
    ],
  }
  const element = document.createElement('div')
  elements.push(element)
  document.body.append(element)
  const assembly = assembleRuntime(definition, { go: false, offset: 0 }, (error) =>
    errors.push(error),
  )
  instances.push(assembly)
  assembly.executor.bind([['self', element]])

  const update = (offset: number, go = false) => assembly.runtime.updateParameters({ offset, go })
  const current = () => nativeEffects(assembly.executor)[0]
  const middle = () => {
    current().pause()
    current().currentTime = 5000

    return getComputedStyle(element).opacity
  }

  return { assembly, active, errors, update, current, middle, publish, element }
}

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.runtime.dispose()
  }

  for (const element of elements.splice(0)) {
    element.remove()
  }

  vi.restoreAllMocks()
})

describe('transition locals', () => {
  it('retains its source through updates, reevaluates changed inputs and releases on completion', async () => {
    const { update, active, current, middle, publish, errors } = setup()
    update(0.2, true)

    expect(active).toEqual(new Set([1]))
    expect(middle()).toBe('0.3')

    const first = current()
    update(0.2)
    expect(current()).toBe(first)

    update(0.4)
    expect(middle()).toBe('0.5')

    publish.get(1)!(0.3)
    expect(middle()).toBe('0.7')

    const effect = current()
    effect.finish()
    await effect.finished
    await Promise.resolve()

    expect(active.size).toBe(0)
    expect(errors).toEqual([])
  })

  it.each([false, true])(
    'updates a local midpoint without replaying its sibling (already finished=%s)',
    async (finished) => {
      const { assembly, element, update, errors } = setup(midpoint, false, true)

      update(0.2, true)

      const [opacity, scale] = nativeEffects(assembly.executor)
      scale.pause()
      scale.currentTime = 5000

      expect(getComputedStyle(element).scale).toBe('1.5')

      if (finished) {
        scale.finish()
        await scale.finished
        await Promise.resolve()
      }

      update(0.4)

      const active = nativeEffects(assembly.executor)

      expect(errors).toEqual([])
      expect(active).not.toContain(opacity)
      expect(active).toHaveLength(finished ? 1 : 2)
      expect(active.includes(scale)).toBe(!finished)
      expect(getComputedStyle(element).scale).toBe(finished ? '2' : '1.5')

      // Only opacity is replaced. Scale either kept its paused position or finished.
      const replacement = active.find((animation) => animation !== scale)!
      replacement.pause()
      replacement.currentTime = 5000

      expect(getComputedStyle(element).opacity).toBe('0.5')
    },
  )

  it('retires sources when a different transition interrupts playback', () => {
    const { active, update, errors } = setup()
    update(0.2, true)
    expect(active.size).toBe(1)

    update(-1)
    expect(active.size).toBe(0)
    expect(errors).toEqual([])
  })

  it('retires the live source before previewing the same directional transition', () => {
    const { assembly, active, update, errors } = setup()
    const from = assembly.runtime.composition

    update(0.2, true)

    expect(active.size).toBe(1)

    const preview = assembly.inspection.previewComposition(from, assembly.runtime.composition, [
      { layer: 'step', index: 0 },
    ])

    try {
      expect(active.size).toBe(0)
      expect(nativeEffects(assembly.executor)).toHaveLength(1)
      expect(errors).toEqual([])
    } finally {
      preview.end()
    }
  })

  it.each([false, true])(
    'retires the source after Presence takes opacity and all remaining tracks finish (scale=%s)',
    async (includeScale) => {
      const { assembly, active, update, errors } = setup(midpoint, false, includeScale)

      update(0.2, true)

      expect(active.size).toBe(1)
      expect(nativeEffects(assembly.executor)).toHaveLength(includeScale ? 2 : 1)

      const operation = new PresenceOperation(capturePresence(assembly, 'leave', ['self']), 'leave')

      try {
        operation.initialize()

        expect(active.size).toBe(includeScale ? 1 : 0)

        if (includeScale) {
          const [scale] = nativeEffects(assembly.executor)
          scale.finish()
          await scale.finished
          await Promise.resolve()
        }

        expect(active.size).toBe(0)
        expect(errors).toEqual([])
      } finally {
        operation.cancel('owner-teardown')
      }
    },
  )

  it('reenters the same state immediately and captures its previous sample', () => {
    const { active, update, middle, errors } = setup(midpoint, true)
    expect(active).toEqual(new Set([1]))

    update(0, true)
    expect(active).toEqual(new Set([2]))
    expect(middle()).toBe('0.1')

    update(0, true)
    expect(active).toEqual(new Set([3]))
    expect(middle()).toBe('0.2')
    expect(errors).toEqual([])
  })

  it.each([false, true])(
    'ignores an invalid hidden frame while playing any winning track (scale=%s)',
    (includeScale) => {
      const { assembly, errors, update, element } = setup(reciprocal, false, includeScale, [
        {
          name: 'overlay',
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.4' } }],
            },
          ],
        },
      ])

      update(0, true)

      expect(errors).toEqual([])
      expect(assembly.runtime.composition.states.step).toBe('moving')
      expect(getComputedStyle(element).opacity).toBe('0.4')

      const tracks = nativeEffects(assembly.executor)
      expect(tracks).toHaveLength(includeScale ? 1 : 0)

      if (includeScale) {
        tracks[0].pause()
        tracks[0].currentTime = 5000
      }

      expect(getComputedStyle(element).scale).toBe(includeScale ? '1.5' : 'none')
    },
  )

  it('resolves a local layout duration during initial selection and binding', () => {
    const definition: Definition = {
      name: 'panel',
      parameters: [{ name: 'expanded', type: 'boolean' }],
      layers: [
        {
          name: 'phase',
          initialState: 'closed',
          targets: [
            {
              name: 'self',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: { x: true, y: true, width: false, height: false },
                },
              ],
            },
          ],
          states: [
            { name: 'closed', targets: [] },
            { name: 'open', targets: [] },
          ],
          transitions: [
            {
              from: 'closed',
              to: 'open',
              when: ref('expanded'),
              transition: {
                letBindings: [{ name: 'duration', initializer: { kind: 'number', value: 200 } }],
                timingExpression: {
                  kind: 'call',
                  function: 'tween',
                  arguments: [{ name: 'duration', value: ref('duration') }],
                },
                targets: [{ name: 'self', properties: [{ name: '$layout' }] }],
              },
            },
          ],
        },
      ],
    }
    const errors: RuntimeDiagnostic[] = []
    const assembly = assembleRuntime(definition, { expanded: true }, (error) => errors.push(error))
    instances.push(assembly)
    const element = document.createElement('div')
    elements.push(element)
    document.body.append(element)

    assembly.executor.bind([['self', element]])

    expect(assembly.runtime.composition.states.phase).toBe('open')
    expect(errors).toEqual([])
  })

  it('rejects an invalid midpoint before committing the new scope', () => {
    const { assembly, active, update, errors } = setup(reciprocal)
    update(0, true)

    expect(assembly.runtime.composition.states.step).toBe('idle')
    expect(errors).toMatchObject([{ code: 'runtime.expression' }])
    expect(active.size).toBe(0)
  })
})
