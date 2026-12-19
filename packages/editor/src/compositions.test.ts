import { describe, expect, it } from 'vite-plus/test'
import type { Definition } from '@liva-ui/runtime'
import {
  compatibleTransition,
  copyComposition,
  selectTransition,
  transitionLabel,
} from './compositions.ts'

const definition: Definition = {
  name: 'motion',
  layers: [
    {
      name: 'machine',
      targets: [],
      initialState: 'idle',
      states: [
        { name: 'idle', targets: [] },
        { name: 'active', targets: [] },
      ],
      transitions: [0, 1].map(() => ({
        from: 'idle',
        to: 'active',
        when: { kind: 'boolean', value: false },
        transition: { targets: [] },
      })),
    },
  ],
}
const from = { layers: { base: true, hover: false }, states: { machine: 'active', other: 'done' } }
const to = { layers: { base: false, hover: true }, states: { machine: 'idle', other: 'initial' } }

describe('composition selection', () => {
  it.each([
    { source: ['idle', 'paused'], current: 'paused', expected: 'paused' },
    { source: ['idle', 'paused'], current: 'active', expected: 'idle' },
    { source: '*', current: 'active', expected: 'idle' },
  ])('selects a compatible source for $source from $current', ({ source, current, expected }) => {
    const layer = definition.layers[0]
    const shared = {
      ...definition,
      layers: [
        {
          ...layer,
          states: [...layer.states!, { name: 'paused', targets: [] }],
          transitions: [{ ...layer.transitions![0], from: source }],
        },
      ],
    }
    const identity = { layer: 'machine', index: 0 }

    const next = selectTransition(shared, { ...from, states: { machine: current } }, to, identity)

    expect(next.from.states.machine).toBe(expected)
    expect(compatibleTransition(shared, next.from, next.to, identity)).toBe(identity)
    expect(compatibleTransition(shared, next.to, next.to, identity)).toBeUndefined()
  })

  it('shows all sources on a shared declaration', () => {
    expect(transitionLabel({ from: ['idle', 'paused'], to: 'active' })).toBe(
      'idle, paused → active',
    )
  })

  it('rejects a wildcard with no possible starting state', () => {
    const layer = definition.layers[0]
    const single = {
      ...definition,
      layers: [
        {
          ...layer,
          initialState: 'active',
          states: [{ name: 'active', targets: [] }],
          transitions: [{ ...layer.transitions![0], from: '*' }],
        },
      ],
    }

    expect(() => selectTransition(single, from, to, { layer: 'machine', index: 0 })).toThrow(
      'no available source',
    )
  })

  it('copies each selection map independently', () => {
    const copy = copyComposition(from)
    Object.assign(copy.layers, { base: false })
    Object.assign(copy.states, { machine: 'idle' })

    expect(from.layers.base).toBe(true)
    expect(from.states.machine).toBe('active')
  })

  it('changes only the selected transition layer and retains declaration identity', () => {
    const identity = { layer: 'machine', index: 1 }
    const next = selectTransition(definition, from, to, identity)

    expect(next).toEqual({
      from: { ...from, states: { ...from.states, machine: 'idle' } },
      to: { ...to, states: { ...to.states, machine: 'active' } },
    })
    expect(compatibleTransition(definition, next.from, next.to, identity)).toBe(identity)
    expect(compatibleTransition(definition, next.to, next.from, identity)).toBeUndefined()
  })

  it.each([undefined, { layer: 'missing', index: 0 }, { layer: 'machine', index: 8 }])(
    'clears unavailable transition selections: %j',
    (identity) => {
      expect(compatibleTransition(definition, from, to, identity)).toBeUndefined()
    },
  )

  it('rejects unknown declarations', () => {
    expect(() => selectTransition(definition, from, to, { layer: 'missing', index: 0 })).toThrow(
      'Unknown transition',
    )
  })
})
