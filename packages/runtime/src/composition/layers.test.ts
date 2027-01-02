import selfFixture from '../../../../fixtures/self-target.json'
import { decodeBundle } from '../model/definition.ts'
import { describe, expect, it } from 'vite-plus/test'
import type { Definition, Expression, Layer, Property, Target } from '../model/definition.ts'
import {
  layerTargets,
  resolveLayers as resolveLiveLayers,
  type Composition,
  type TransitionScope,
} from './layers.ts'
import {
  builtinValues,
  resolveLayers,
  resolveComposition,
  resolveLayerTracks,
} from '../full-resolution.ts'

const ref = (name: string): Expression => ({ kind: 'reference', path: [name] })
const targets = (properties: Record<string, string>): Target<Property>[] => [
  {
    name: 'body',
    properties: Object.entries(properties).map(([name, value]) => ({
      name,
      value: { kind: 'literal', value },
    })),
  },
]
const definition = (layers: readonly Layer[]): Definition => ({
  name: 'button',
  layers,
})
const styles = (result: ReturnType<typeof resolveLayers>) =>
  Object.fromEntries(
    result.presentation.targets[0].properties.map((property) => [property.name, property.value]),
  )

const reactive = definition([
  { name: 'base', targets: targets({ scale: '1', opacity: '1' }) },
  { name: 'hover', when: ref('hover'), targets: targets({ scale: '1.1' }) },
  { name: 'press', when: ref('press'), targets: targets({ scale: '.9' }) },
  { name: 'selected', when: ref('selected'), targets: targets({ opacity: '.5' }) },
])

const machine: Layer = {
  name: 'submission',
  targets: targets({ opacity: '1' }),
  initialState: 'idle',
  states: [
    { name: 'idle', targets: targets({ scale: '1' }) },
    { name: 'loading', targets: targets({ scale: '.8' }) },
    { name: 'success', targets: targets({ scale: '1.2' }) },
  ],
  transitions: [
    { from: 'idle', to: 'loading', when: ref('loading'), transition: { targets: [] } },
    { from: 'idle', to: 'success', when: ref('completed'), transition: { targets: [] } },
    { from: 'success', to: 'idle', when: ref('completed'), transition: { targets: [] } },
  ],
}

describe('layer cascade', () => {
  it('keeps explicit self shared timing local while property overrides and layer cascade remain independent', () => {
    const source = decodeBundle(JSON.stringify(selfFixture)).definitions[0]
    const before = resolveLayers(source, { active: false })
    const root = before.presentation.targets.find((target) => target.name === 'self')
    const icon = before.presentation.targets.find((target) => target.name === 'icon')

    expect(
      root?.properties.find((property) => property.name === 'translate')?.timing,
    ).toMatchObject({ kind: 'spring-duration', durationMs: 300 })
    expect(root?.properties.find((property) => property.name === 'scale')?.timing).toMatchObject({
      kind: 'tween',
      durationMs: 200,
    })
    expect(root?.properties.find((property) => property.name === 'opacity')?.timing).toMatchObject({
      kind: 'tween',
      durationMs: 100,
    })
    expect(icon?.properties[0].timing).toMatchObject({ kind: 'tween', durationMs: 100 })

    const after = resolveLayers(source, { active: true })

    expect(
      after.presentation.targets
        .find((target) => target.name === 'self')
        ?.properties.find((property) => property.name === 'scale')?.timing,
    ).toMatchObject({ kind: 'tween', durationMs: 150 })
  })

  it('contributes no styles when the definition has no layers', () => {
    const result = resolveLayers({ name: 'empty', layers: [] }, {})

    expect(result.presentation.targets).toEqual([])
  })

  it('overrides per property in source order and restores obscured layers', () => {
    const active = resolveLayers(reactive, { hover: true, press: true, selected: true })
    const released = resolveLayers(reactive, { hover: true, press: false, selected: true })

    expect(styles(active)).toEqual({ scale: '.9', opacity: '.5' })
    expect(styles(released)).toEqual({ scale: '1.1', opacity: '.5' })
  })

  it('resolves final inputs independently of delivery order', () => {
    const first = resolveLayers(reactive, { selected: false, press: true, hover: true })
    const second = resolveLayers(reactive, { hover: true, press: true, selected: false })

    expect(first.presentation).toEqual(second.presentation)
  })

  it('re-evaluates CSS interpolation without adding units', () => {
    const source = definition([
      {
        name: 'base',
        targets: [
          {
            name: 'body',
            properties: [
              {
                name: 'translate',
                value: {
                  kind: 'template',
                  parts: [ref('x'), 'px 0'],
                },
              },
            ],
          },
        ],
      },
    ])

    expect(styles(resolveLayers(source, { x: 10 })).translate).toBe('10px 0')
    expect(styles(resolveLayers(source, { x: 20 })).translate).toBe('20px 0')
  })
})

describe('layer state machines', () => {
  it.each([
    ['*', ['idle', 'loading'], 'success'],
    [['idle', 'loading'], '*', 'success'],
  ] as const)('uses the last eligible source in %j then %j', (first, second, expected) => {
    const source = definition([
      {
        ...machine,
        transitions: [
          { from: first, to: 'idle', when: ref('go'), transition: { targets: [] } },
          { from: second, to: 'success', when: ref('go'), transition: { targets: [] } },
        ],
      },
    ])

    const result = resolveLayers(source, { go: true }, new Map([['submission', 'loading']]))

    expect(result.states.get('submission')).toBe(expected)
  })

  it('excludes the wildcard destination from subsequent updates', () => {
    const source = definition([
      {
        ...machine,
        transitions: [{ from: '*', to: 'success', when: ref('go'), transition: { targets: [] } }],
      },
    ])

    const first = resolveLayers(source, { go: true })
    const second = resolveLayers(source, { go: true }, first.states)

    expect(first.states.get('submission')).toBe('success')
    expect(second.transitions.size).toBe(0)
  })

  it.each([
    ['initial', 'direct'],
    ['initial', 'alias'],
    ['explicit', 'direct'],
    ['explicit', 'alias'],
  ])(
    'reads %s self-transition timing from the outgoing state sample (%s reference)',
    (selection, binding) => {
      const source = definition([
        {
          ...machine,
          states: [
            {
              name: 'idle',
              letBindings: [{ name: 'sample', initializer: ref('next') }],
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
            },
          ],
          transitions: [
            {
              from: 'idle',
              to: 'idle',
              when: ref('go'),
              transition: {
                letBindings:
                  binding === 'alias'
                    ? [{ name: 'duration', initializer: ref('sample') }]
                    : undefined,
                timingExpression: {
                  kind: 'call',
                  function: 'tween',
                  arguments: [
                    { name: 'duration', value: ref(binding === 'alias' ? 'duration' : 'sample') },
                  ],
                },
                targets: [],
              },
            },
          ],
        },
      ])
      let value = 0
      const values = {
        go: true,
        get next() {
          value += 100
          return value
        },
      }

      const current = { layers: {}, states: { submission: 'idle' } }

      const result =
        selection === 'initial'
          ? resolveLayers(source, values)
          : resolveComposition(source, values, current, current, [
              { layer: 'submission', index: 0 },
            ])

      expect(result.layout?.[0].timing).toMatchObject({ durationMs: 100 })
      expect(value).toBe(200)
    },
  )

  it('does not match a wildcard when the machine has no initial state', () => {
    const source = definition([
      {
        ...machine,
        initialState: undefined,
        transitions: [{ from: '*', to: 'success', when: ref('go'), transition: { targets: [] } }],
      },
    ])

    expect(() => resolveLayers(source, { go: true })).toThrow('Unknown current state')
  })

  it('reports an invalid current state instead of silently dropping a machine', () => {
    expect(() =>
      resolveLayers(definition([{ ...machine, initialState: 'missing' }]), {
        loading: false,
        completed: false,
      }),
    ).toThrow('Unknown current state')
  })

  it('evaluates initially true guards once and lets the last declaration win', () => {
    const result = resolveLayers(definition([machine]), { loading: true, completed: true })

    expect(result.states.get('submission')).toBe('success')
    expect(styles(result)).toEqual({ opacity: '1', scale: '1.2' })
  })

  it('retains state without eligible outgoing transitions', () => {
    const first = resolveLayers(definition([machine]), { loading: true, completed: false })
    const next = resolveLayers(
      definition([machine]),
      { loading: false, completed: false },
      first.states,
    )

    expect(next.states.get('submission')).toBe('loading')
    expect(next.transitions.size).toBe(0)
  })

  it('advances cycles only on subsequent updates', () => {
    const first = resolveLayers(definition([machine]), { loading: false, completed: true })
    const second = resolveLayers(
      definition([machine]),
      { loading: false, completed: true },
      first.states,
    )

    expect(first.states.get('submission')).toBe('success')
    expect(second.states.get('submission')).toBe('idle')
  })

  it('keeps machines independent and cascades later layer values', () => {
    const source = definition([
      machine,
      { ...machine, name: 'other' },
      { name: 'pressed', targets: targets({ scale: '.5' }) },
    ])
    const result = resolveLayers(source, { loading: true, completed: false })

    expect([...result.states]).toEqual([
      ['submission', 'loading'],
      ['other', 'loading'],
    ])
    expect(styles(result).scale).toBe('.5')
    expect(layerTargets(source).length).toBeGreaterThan(source.layers.length)
  })
})

describe('layer animation ownership', () => {
  const tween: Expression = {
    kind: 'call',
    function: 'tween',
    arguments: [{ name: 'duration', value: { kind: 'number', value: 200 } }],
  }
  const base: Layer = {
    name: 'base',
    targets: [
      {
        name: 'body',
        properties: [
          {
            name: 'scale',
            value: {
              kind: 'literal',
              value: '1',
            },
            timingExpression: tween,
          },
          {
            name: 'opacity',
            value: {
              kind: 'literal',
              value: '1',
            },
            timingExpression: tween,
          },
        ],
      },
    ],
  }
  const visibility: Layer = {
    name: 'visibility',
    targets: [],
    initialState: 'closed',
    states: [
      { name: 'closed', targets: targets({ scale: '.9' }) },
      { name: 'open', targets: targets({ scale: '1.1' }) },
    ],
    transitions: [
      {
        from: 'closed',
        to: 'open',
        when: ref('open'),
        transition: {
          targets: [
            {
              name: 'body',
              properties: [
                {
                  name: 'scale',
                  keyframes: [
                    {
                      offset: 0.7,
                      value: {
                        kind: 'literal',
                        value: '1.2',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  }

  it('cascades timing independently from values and completes an owned transition endpoint', () => {
    const source = definition([base, visibility])
    const before = resolveLayers(source, { open: false })
    const after = resolveLayers(source, { open: true }, before.states)
    const warnings: string[] = []

    const tracks = resolveLayerTracks(
      before,
      after,
      { open: true },
      () => '.95',
      (message) => warnings.push(message),
    )

    expect(tracks[0].timing).toMatchObject({ kind: 'tween', durationMs: 200 })
    expect(tracks[0].keyframes.map((frame) => frame.value)).toEqual(['.95', '1.2', '1.1'])
    expect(warnings).toEqual([])
  })

  it('ignores transition frames from a layer obscured by a later owner', () => {
    const source = definition([
      base,
      visibility,
      { name: 'press', when: ref('press'), targets: targets({ scale: '.8' }) },
    ])
    const before = resolveLayers(source, { open: false, press: false })
    const after = resolveLayers(source, { open: true, press: true }, before.states)

    const tracks = resolveLayerTracks(
      before,
      after,
      {},
      () => '.9',
      () => {
        throw new Error('Unexpected endpoint warning')
      },
    )

    expect(tracks[0].keyframes.map((frame) => frame.value)).toEqual(['.9', '.8'])
  })

  it('warns about an explicit endpoint disagreement while retaining the resolved destination', () => {
    const source = definition([
      base,
      {
        ...visibility,
        transitions: [
          {
            from: 'closed',
            to: 'open',
            when: ref('open'),
            transition: {
              targets: [
                {
                  name: 'body',
                  properties: [
                    {
                      name: 'scale',
                      keyframes: [
                        {
                          offset: 1,
                          value: {
                            kind: 'literal',
                            value: '2',
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ])
    const before = resolveLayers(source, { open: false })
    const after = resolveLayers(source, { open: true }, before.states)
    const warnings: string[] = []

    const [track] = resolveLayerTracks(
      before,
      after,
      {},
      () => '.9',
      (message) => warnings.push(message),
    )

    expect(track.destinationValue).toBe('1.1')
    expect(track.keyframes.at(-1)?.value).toBe('2')
    expect(warnings[0]).toContain('differs from resolved style')
  })
  it('selects a newly owning style track even when its final value is unchanged', () => {
    const source = definition([
      base,
      {
        name: 'press',
        when: ref('press'),
        targets: [
          {
            name: 'body',
            properties: [
              {
                name: 'scale',
                value: {
                  kind: 'keyframes',
                  frames: [
                    {
                      offset: 0,
                      value: {
                        kind: 'literal',
                        value: '.8',
                      },
                    },
                    {
                      offset: 1,
                      value: {
                        kind: 'literal',
                        value: '1',
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ])
    const before = resolveLayers(source, { press: false })
    const after = resolveLayers(source, { press: true }, before.states)

    const [track] = resolveLayerTracks(
      before,
      after,
      {},
      () => '1',
      () => {},
    )

    expect(track.keyframes.map((frame) => frame.value)).toEqual(['.8', '1'])
  })

  it('applies selected transition shared timing to properties without directional tracks', () => {
    const source = definition([
      base,
      {
        ...visibility,
        states: [
          { name: 'closed', targets: targets({ scale: '.9' }) },
          { name: 'open', targets: targets({ scale: '1.1', opacity: '.5' }) },
        ],
        transitions: [
          {
            from: 'closed',
            to: 'open',
            when: ref('open'),
            transition: {
              timing: { kind: 'tween', durationMs: 50, easing: 'linear' },
              targets: [{ name: 'body', properties: [{ name: 'scale' }] }],
            },
          },
        ],
      },
    ])
    const before = resolveLayers(source, { open: false })
    const after = resolveLayers(source, { open: true }, before.states)

    const tracks = resolveLayerTracks(
      before,
      after,
      {},
      () => '1',
      () => {},
    )

    expect(tracks.find((track) => track.property === 'scale')?.timing).toMatchObject({
      durationMs: 50,
    })
    expect(tracks.find((track) => track.property === 'opacity')?.timing).toMatchObject({
      durationMs: 50,
    })
  })
})

describe('explicit compositions', () => {
  it('resolves an empty selection for definitions without layers', () => {
    const source: Definition = { name: 'empty', layers: [] }

    const result = resolveComposition(source, {}, { layers: {}, states: {} })

    expect(result.presentation.targets).toEqual([])
    expect(() => resolveComposition(source, {}, { layers: { unknown: true }, states: {} })).toThrow(
      'Invalid composition',
    )
  })

  const source = definition([reactive.layers[0], reactive.layers[1], machine])
  const from = { layers: { base: true, hover: false }, states: { submission: 'idle' } }
  const to = { layers: { base: false, hover: true }, states: { submission: 'loading' } }

  it('forces activation and states without evaluating guards', () => {
    const result = resolveComposition(source, {}, to)

    expect(styles(result)).toEqual({ scale: '.8', opacity: '1' })
    expect(result.composition).toEqual(to)
    expect(result.transitions.size).toBe(0)
  })

  it('selects duplicate state pairs by declaration index', () => {
    const first = machine.transitions![0]
    const second = {
      ...first,
      transition: {
        timing: { kind: 'tween' as const, durationMs: 50, easing: 'linear' },
        targets: [],
      },
    }
    const duplicate = definition([{ ...machine, transitions: [first, second] }])
    const before = { layers: {}, states: from.states }
    const after = { layers: {}, states: to.states }

    const result = resolveComposition(duplicate, {}, after, before, [
      { layer: 'submission', index: 1 },
    ])

    expect(result.transitions.get('submission')).toBe(second)
  })

  it.each<Composition>([
    { layers: { base: true }, states: from.states },
    { layers: { ...from.layers, unknown: true }, states: from.states },
    { layers: from.layers, states: { submission: 'missing' } },
    { layers: from.layers, states: {} },
  ])('rejects incomplete or unknown selections: %j', (composition) => {
    expect(() => resolveComposition(source, {}, composition)).toThrow('Invalid composition')
  })

  it.each([-1, 9, 0.5])('rejects invalid transition index %s', (index) => {
    expect(() =>
      resolveComposition(source, {}, to, from, [{ layer: 'submission', index }]),
    ).toThrow('Invalid composition transition')
  })

  it('requires FROM when selecting a transition', () => {
    expect(() =>
      resolveComposition(source, {}, to, undefined, [{ layer: 'submission', index: 0 }]),
    ).toThrow('Invalid composition transition')
  })

  it('rejects multiple transitions for one layer', () => {
    const transition = { layer: 'submission', index: 0 }

    expect(() => resolveComposition(source, {}, to, from, [transition, transition])).toThrow(
      'Invalid composition transition',
    )
  })

  it('rejects a selected transition incompatible with its endpoints', () => {
    expect(() =>
      resolveComposition(source, {}, from, to, [{ layer: 'submission', index: 0 }]),
    ).toThrow('Invalid composition transition')
  })
})

describe('composition animation ownership', () => {
  const timing = { kind: 'tween' as const, durationMs: 200, easing: 'linear' }
  const source = definition([
    {
      name: 'base',
      targets: [
        {
          name: 'body',
          properties: [
            {
              name: 'scale',
              value: {
                kind: 'literal',
                value: '1',
              },
              timing,
            },
          ],
        },
      ],
    },
    {
      name: 'machine',
      targets: [],
      initialState: 'idle',
      states: [
        { name: 'idle', targets: targets({ scale: '1' }) },
        { name: 'active', targets: targets({ scale: '1' }) },
      ],
      transitions: [
        {
          from: 'idle',
          to: 'active',
          when: ref('unavailable'),
          transition: {
            targets: [
              {
                name: 'body',
                properties: [
                  {
                    name: 'scale',
                    keyframes: [
                      {
                        offset: 0.5,
                        value: {
                          kind: 'literal',
                          value: '1.5',
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    },
    { name: 'cover', targets: targets({ scale: '1' }) },
  ])

  it('releases live transition locals when the only directional track becomes covered', () => {
    const layers = definition([
      {
        ...machine,
        transitions: [
          {
            from: 'idle',
            to: 'loading',
            when: ref('go'),
            transition: {
              letBindings: [{ name: 'duration', initializer: ref('delay') }],
              targets: [
                {
                  name: 'body',
                  properties: [
                    {
                      name: 'opacity',
                      timingExpression: {
                        kind: 'call',
                        function: 'tween',
                        arguments: [{ name: 'duration', value: ref('duration') }],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { name: 'cover', when: ref('covered'), targets: targets({ opacity: '0' }) },
    ])
    const scopes = new Map<string, TransitionScope>()

    const update = (covered: boolean, previous?: ReadonlyMap<string, string>) =>
      resolveLiveLayers(
        layers,
        builtinValues({ go: true, covered, delay: covered ? -1 : 200 }),
        previous,
        true,
        undefined,
        undefined,
        scopes,
      )

    const visible = update(false)

    expect(scopes.has('submission')).toBe(true)

    const hidden = update(true, visible.states)

    expect(styles(hidden)).toEqual({ opacity: '0', scale: '.8' })
    expect(scopes.size).toBe(0)
  })

  it.each([false, true])(
    'keeps intermediate motion only for the final owner (covered=%s)',
    (covered) => {
      const from = { layers: { base: true, cover: covered }, states: { machine: 'idle' } }
      const to = { ...from, states: { machine: 'active' } }
      const previous = resolveComposition(source, {}, from)
      const next = resolveComposition(source, {}, to, from, [{ layer: 'machine', index: 0 }])

      const tracks = resolveLayerTracks(
        previous,
        next,
        {},
        () => '1',
        () => {},
      )

      expect(tracks.map((track) => track.keyframes.map((frame) => frame.value))).toEqual(
        covered ? [] : [['1', '1.5', '1']],
      )
      expect(next.presentation.targets[0].properties[0].timing).toEqual(timing)
    },
  )
})

function hierarchicalDefinition(enabled: readonly number[]): Definition {
  const timingExpression = (index: number): Expression | undefined =>
    enabled.includes(index)
      ? {
          kind: 'call',
          function: 'tween',
          arguments: [{ name: 'duration', value: { kind: 'number', value: (index + 1) * 100 } }],
        }
      : undefined

  return definition([
    {
      name: 'machine',
      initialState: 'idle',
      timingExpression: timingExpression(8),
      targets: [
        {
          name: 'body',
          timingExpression: timingExpression(7),
          properties: [
            {
              name: 'scale',
              value: {
                kind: 'literal',
                value: '1',
              },
              timingExpression: timingExpression(6),
            },
          ],
        },
      ],
      states: [
        { name: 'idle', targets: [] },
        {
          name: 'active',
          timingExpression: timingExpression(5),
          targets: [
            {
              name: 'body',
              timingExpression: timingExpression(4),
              properties: [
                {
                  name: 'scale',
                  value: {
                    kind: 'literal',
                    value: '2',
                  },
                  timingExpression: timingExpression(3),
                },
              ],
            },
          ],
        },
      ],
      transitions: [
        {
          from: 'idle',
          to: 'active',
          when: { kind: 'boolean', value: true },
          transition: {
            timingExpression: timingExpression(2),
            targets: [
              {
                name: 'body',
                timingExpression: timingExpression(1),
                properties: [{ name: 'scale', timingExpression: timingExpression(0) }],
              },
            ],
          },
        },
      ],
    },
  ])
}

function hierarchicalTracks(source: Definition) {
  const from = { layers: {}, states: { machine: 'idle' } }
  const to = { layers: {}, states: { machine: 'active' } }
  const before = resolveComposition(source, {}, from)
  const after = resolveComposition(source, {}, to, from, [{ layer: 'machine', index: 0 }])

  return resolveLayerTracks(
    before,
    after,
    {},
    () => '1',
    () => {},
  )
}

describe('hierarchical timing integration', () => {
  it.each([
    ['property', 0, 3],
    ['target', 1, 5],
    ['shared', 2, 6],
  ] as const)('applies transition %s timing over resolved layer timing', (_, higher, lower) => {
    const [track] = hierarchicalTracks(hierarchicalDefinition([higher, lower]))

    expect(track.timing).toMatchObject({ kind: 'tween', durationMs: (higher + 1) * 100 })
  })

  it('updates the inherited duration without replaying a property with its own timing', () => {
    const source = definition([
      {
        name: 'phase',
        initialState: 'start',
        targets: targets({ opacity: '1', scale: '2' }),
        states: [
          { name: 'start', targets: [] },
          { name: 'end', targets: [] },
        ],
        transitions: [
          {
            from: 'start',
            to: 'end',
            when: { kind: 'boolean', value: true },
            transition: {
              letBindings: [{ name: 'duration', initializer: ref('delay') }],
              timingExpression: {
                kind: 'call',
                function: 'tween',
                arguments: [{ name: 'duration', value: ref('duration') }],
              },
              targets: [
                {
                  name: 'body',
                  properties: [
                    {
                      name: 'opacity',
                      timing: { kind: 'tween', durationMs: 500, easing: 'linear' },
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    ])
    const scopes = new Map<string, TransitionScope>()

    const update = (delay: number, previous?: ReadonlyMap<string, string>) =>
      resolveLiveLayers(
        source,
        builtinValues({ delay }),
        previous,
        true,
        undefined,
        undefined,
        scopes,
      )

    const before = update(100)
    const after = update(200, before.states)

    const tracks = resolveLayerTracks(
      before,
      after,
      {},
      () => '1',
      () => {},
    )

    expect(tracks).toMatchObject([{ property: 'scale', timing: { durationMs: 200 } }])
  })

  it('applies shared timing from a transition without property overrides', () => {
    const source = hierarchicalDefinition([2, 3])
    const changed = {
      ...source,
      layers: source.layers?.map((layer) => ({
        ...layer,
        transitions: layer.transitions?.map((transition) => ({
          ...transition,
          transition: { ...transition.transition, targets: [] },
        })),
      })),
    }

    const [track] = hierarchicalTracks(changed)

    expect(track.timing).toMatchObject({ durationMs: 300 })
    expect(track.directionalOwner).toBe('machine')
  })
})
