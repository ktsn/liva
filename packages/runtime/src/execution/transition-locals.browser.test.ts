import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  assembleRuntime,
  nativeEffects,
  type RuntimeAssembly,
} from '../__test__/helpers/assembly.ts'
import * as builtins from '../__test__/helpers/builtins.ts'
import type { Definition, Expression, LetBinding } from '../model/definition.ts'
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

function setup(point: Expression = midpoint, repeat = false) {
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
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '0' } }],
              },
            ],
          },
          {
            name: 'moving',
            letBindings: point === midpoint ? [] : [{ ...resource, name: 'waiting' }],
            targets: [
              {
                name: 'self',
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }],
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

  return { assembly, active, errors, update, current, middle, publish }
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

  it('retires sources when a different transition interrupts playback', () => {
    const { active, update, errors } = setup()
    update(0.2, true)
    expect(active.size).toBe(1)

    update(-1)
    expect(active.size).toBe(0)
    expect(errors).toEqual([])
  })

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

  it('rejects an invalid midpoint before committing the new scope', () => {
    const { assembly, active, update, errors } = setup({
      kind: 'binary',
      operator: '/',
      left: { kind: 'number', value: 1 },
      right: ref('offset'),
    })
    update(0, true)

    expect(assembly.runtime.composition.states.step).toBe('idle')
    expect(errors).toMatchObject([{ code: 'runtime.expression' }])
    expect(active.size).toBe(0)
  })
})
