import {
  planControllerBindings,
  planControllerPresentation,
} from '../features/controller/controller-planning.ts'
import { resolveControllerPresentation } from '../features/controller/controller-presentation.ts'
import {
  planPreviewMotionChange,
  planPreviewPresentation,
} from '../features/preview/preview-execution.ts'
import { springFeature } from '../features/spring/index.ts'
import type { ResolvedTrack } from '../composition/resolve.ts'
import { describe, expect, it } from 'vite-plus/test'
import { type LayerResolution } from '../composition/layers.ts'
import { resolveLayers } from '../full-resolution.ts'
import { decodeBundle, type Definition } from '../model/definition.ts'
import {
  planTrack,
  planTrackObservations,
  planPresentation,
  planEffectCompletion,
  planMotionChange,
  type PresentationFacts,
  trackTiming,
  trackObservationNeeds,
  type TrackSnapshot,
  layerPropertyKey,
  orderedResolution,
  ownsCanonicalProperty,
  planLayerChange,
  prepareLayerChange,
  type ReceiverDeclarationAddresses,
} from './presentation-planner.ts'

const timing = { kind: 'tween', durationMs: 300, easing: 'linear' } as const

function resolution(properties: readonly [string, string][]): LayerResolution {
  return resolveLayers(
    {
      name: 'motion',
      layers: [
        {
          name: 'base',
          timing,
          targets: [
            {
              name: 'box',
              properties: properties.map(([name, value]) => ({
                name,
                value: { kind: 'literal', value },
              })),
            },
          ],
        },
      ],
    },
    {},
  )
}

function receiverDeclarations(next: LayerResolution, id = 1): ReceiverDeclarationAddresses {
  const target = next.presentation.targets[0]

  return {
    id,
    target: 'box',
    addresses: target?.properties.map(({ name }) => ({ name, addresses: [name] })) ?? [],
  }
}

function observeLayerChange(
  previous: LayerResolution,
  next: LayerResolution,
  {
    receiver = receiverDeclarations(next),
    displayed = new Map(receiver.addresses.map(({ name }) => [name, '0.4'])),
    active = [],
    retargets = new Set<string>(),
  }: {
    receiver?: ReceiverDeclarationAddresses
    displayed?: ReadonlyMap<string, string>
    active?: PresentationFacts['active']
    retargets?: ReadonlySet<string>
  } = {},
) {
  const preparation = prepareLayerChange({ previous, next, active, values: {}, retargets })

  return {
    ...planLayerChange(preparation, receiver, displayed),
    preparation,
    resolution: next,
    receiver,
    active,
    start: [],
  }
}

describe('pure presentation planning', () => {
  it('reconstructs controller fallback from composition when the cached selection is absent', () => {
    const source: Definition = {
      name: 'linked',
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'self',
              properties: [{ name: 'translate', value: { kind: 'literal', value: '8px' } }],
            },
          ],
        },
        {
          name: 'control',
          targets: [
            {
              name: 'self',
              properties: [
                {
                  name: 'translate',
                  value: {
                    kind: 'binding',
                    expression: { kind: 'call', function: 'link', arguments: [] },
                  },
                },
              ],
            },
          ],
        },
      ],
    }
    const next = { ...resolveLayers(source, {}), selection: undefined }
    const layer = resolveControllerPresentation(
      {
        observeReceivers: () => [],
        applyControllers: () => new Map([[layerPropertyKey('self', 'translate'), undefined]]),
      },
      source,
      next,
      {},
      0,
    )

    expect(layer.presentation.targets[0].properties[0]).toMatchObject({
      name: 'translate',
      value: '8px',
      owner: 'base',
    })
  })

  it('rejects missing displayed start values for implicit tracks', () => {
    const previous = resolution([['opacity', '0']])
    const next = resolution([['opacity', '1']])

    expect(() => observeLayerChange(previous, next, { displayed: new Map() })).toThrow(
      'Missing displayed snapshot: box.opacity',
    )
  })

  it('uses the supplied displayed start and preserves unrelated properties', () => {
    const previous = resolution([
      ['opacity', '0'],
      ['color', 'red'],
    ])
    const next = resolution([
      ['opacity', '1'],
      ['color', 'red'],
    ])

    const plan = observeLayerChange(previous, next)

    expect(plan.tracks).toMatchObject([
      { property: 'opacity', keyframes: [{ value: '0.4' }, { value: '1' }] },
    ])
    expect([...plan.changed]).toEqual([layerPropertyKey('box', 'opacity')])
    expect(plan.preparation.removedProperties.size).toBe(0)
  })

  it('marks removed declarations without generating a replacement track', () => {
    const previous = resolution([
      ['opacity', '1'],
      ['color', 'red'],
    ])
    const next = resolution([['opacity', '1']])

    const plan = observeLayerChange(previous, next)

    expect([...plan.preparation.removedProperties]).toEqual([layerPropertyKey('box', 'color')])
    expect(plan.tracks).toEqual([])
  })

  it('creates a track when unchanged values are explicitly retargeted', () => {
    const current = resolution([['opacity', '1']])

    const plan = observeLayerChange(current, current, {
      retargets: new Set([layerPropertyKey('box', 'opacity')]),
    })

    expect(plan.tracks).toMatchObject([{ property: 'opacity', timing }])
  })

  it.each(['margin-left', 'margin-right'])(
    'expands changed declarations to the receiving element’s %s address',
    (address) => {
      const previous = resolution([['margin-inline-start', '0px']])
      const next = resolution([['margin-inline-start', '20px']])

      const change = observeLayerChange(previous, next, {
        receiver: {
          id: 1,
          target: 'box',
          addresses: [{ name: 'margin-inline-start', addresses: [address] }],
        },
        displayed: new Map([['margin-inline-start', '0px']]),
      })

      expect([...change.changed]).toEqual([
        'box\0margin-inline-start',
        layerPropertyKey('box', address),
      ])
    },
  )

  it('preserves explicit equal-endpoint tracks', () => {
    const previous = resolution([['opacity', '1']])
    const next: LayerResolution = {
      ...previous,
      presentation: {
        name: '@layers',
        targets: [
          {
            name: 'box',
            properties: [
              {
                name: 'opacity',
                owner: 'base',
                value: '1',
                timing,
                keyframes: [
                  { offset: 0, value: '1' },
                  { offset: 1, value: '1' },
                ],
              },
            ],
          },
        ],
      },
    }

    const plan = observeLayerChange(previous, next)

    expect(plan.tracks).toHaveLength(1)
    expect(plan.tracks[0].keyframes.map((frame) => frame.value)).toEqual(['1', '1'])
    expect(plan.preparation.diagnostics).toEqual([])
  })

  it('invalidates canonical directional effects even when their logical declaration is unchanged', () => {
    const previous = {
      ...resolution([
        ['inset-inline', '0px'],
        ['right', '0px'],
      ]),
      states: new Map([['base', 'old']]),
    }
    const next = { ...previous, states: new Map([['base', 'new']]) }
    const directional: ResolvedTrack = {
      target: 'box',
      property: 'left',
      owner: 'base',
      directionalOwner: 'base',
      ownerState: 'old',
      timing,
      destinationValue: '0px',
      keyframes: [
        { offset: 0, value: '20px' },
        { offset: 1, value: '0px' },
      ],
    }
    const facts = executionFacts()
    const active = [
      { ...facts.active[0], sourceProperty: 'inset-inline', track: directional },
      {
        ...facts.active[0],
        id: Symbol(),
        sourceProperty: 'right',
        track: { ...directional, property: 'right', directionalOwner: undefined },
      },
    ]
    const change = observeLayerChange(previous, next, {
      active,
      receiver: {
        id: 1,
        target: 'box',
        addresses: [
          { name: 'inset-inline', addresses: ['left', 'right'] },
          { name: 'right', addresses: ['right'] },
        ],
      },
    })

    const plan = planPresentation(next, facts, [change])

    expect(plan.cancel).toEqual([active[0].id])
  })
})

describe('canonical declaration ownership', () => {
  it('uses the final declaration addressing a physical property', () => {
    const addresses = [
      { name: 'margin', addresses: ['margin-left', 'margin-right'] },
      { name: 'margin-left', addresses: ['margin-left'] },
    ]

    expect(ownsCanonicalProperty(addresses, 'margin', 'margin-left')).toBe(false)
    expect(ownsCanonicalProperty(addresses, 'margin', 'margin-right')).toBe(true)
    expect(ownsCanonicalProperty(addresses, 'margin-left', 'margin-left')).toBe(true)
    expect(ownsCanonicalProperty(addresses, 'margin', 'opacity')).toBe(true)
  })

  it('orders state declarations and common properties in source cascade order', () => {
    const definition: Definition = {
      name: 'motion',
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'box',
              properties: [
                { name: 'margin-left', value: { kind: 'literal', value: '1px' } },
                { name: 'margin', value: { kind: 'literal', value: '2px' } },
              ],
            },
          ],
          initialState: 'open',
          states: [
            {
              name: 'open',
              targets: [
                {
                  name: 'box',
                  properties: [{ name: 'margin-left', value: { kind: 'literal', value: '3px' } }],
                },
              ],
            },
          ],
        },
      ],
    }
    const current = resolveLayers(definition, {})

    const ordered = orderedResolution(current, definition)

    expect(ordered.presentation.targets[0].properties.map((property) => property.name)).toEqual([
      'margin',
      'margin-left',
    ])
  })

  it.each([false, true])(
    'orders a state controller fallback by its common declaration (tables: %s)',
    (prepared) => {
      const authored: Definition = {
        name: 'motion',
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'box',
                properties: [
                  { name: 'margin-left', value: { kind: 'literal', value: '1px' } },
                  { name: 'margin', value: { kind: 'literal', value: '2px' } },
                ],
              },
            ],
            initialState: 'open',
            states: [
              {
                name: 'open',
                targets: [
                  {
                    name: 'box',
                    properties: [
                      {
                        name: 'margin-left',
                        value: {
                          kind: 'binding',
                          expression: { kind: 'reference', path: ['link'] },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
      const definition = prepared
        ? decodeBundle(JSON.stringify({ schemaVersion: 3, definitions: [authored] })).definitions[0]
        : authored
      const current = resolveLayers(definition, {})
      const controller = {
        observeReceivers: () => [],
        applyControllers: () => new Map([[layerPropertyKey('box', 'margin-left'), undefined]]),
      }

      const plan = resolveControllerPresentation(controller, definition, current, {}, 0)

      expect(
        plan.presentation.targets[0].properties.map(({ name, value }) => [name, value]),
      ).toEqual([
        ['margin-left', '1px'],
        ['margin', '2px'],
      ])
    },
  )

  it('suppresses a target-wide controller if any receiver has an overlapping winning declaration', () => {
    const current = resolution([
      ['margin-inline', '0px'],
      ['margin-left', '10px'],
    ])
    const bound: LayerResolution = {
      ...current,
      presentation: {
        ...current.presentation,
        targets: [
          {
            ...current.presentation.targets[0],
            properties: current.presentation.targets[0].properties.map((property) =>
              property.name === 'margin-inline'
                ? { ...property, binding: { kind: 'reference', path: ['controller'] } }
                : property,
            ),
          },
        ],
      },
    }
    const receiver = {
      id: 1,
      target: 'box',

      fallbacks: [],
      addresses: [
        { name: 'margin-inline', addresses: ['margin-right'] },
        { name: 'margin-left', addresses: ['margin-left'] },
      ],
    }
    const conflicting = {
      ...receiver,
      id: 2,
      addresses: [
        { name: 'margin-inline', addresses: ['margin-left'] },
        { name: 'margin-left', addresses: ['margin-left'] },
      ],
    }

    expect(planControllerBindings(bound, [receiver])).toHaveLength(1)
    expect(planControllerBindings(bound, [receiver, conflicting])).toEqual([])
  })

  it.each([
    {
      label: 'unreadable controller',
      outputs: new Map<string, string | undefined>([['box\0opacity', undefined]]),
      expected: ['0.2'],
    },
    { label: 'obscured controller', outputs: new Map<string, string | undefined>(), expected: [] },
    {
      label: 'readable controller',
      outputs: new Map<string, string | undefined>([['box\0opacity', '0.6']]),
      expected: ['0.6'],
    },
  ])('uses normal fallback only for a selected $label', ({ outputs, expected }) => {
    const definition: Definition = {
      name: 'bound',
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'box',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.2' } }],
            },
          ],
        },
      ],
    }
    const normal = resolveLayers(definition, {})
    const bound: LayerResolution = {
      ...normal,
      presentation: {
        ...normal.presentation,
        targets: [
          {
            ...normal.presentation.targets[0],
            properties: [
              {
                ...normal.presentation.targets[0].properties[0],
                binding: { kind: 'reference', path: ['controller'] },
              },
            ],
          },
        ],
      },
    }

    const plan = planControllerPresentation(bound, normal.presentation.targets, outputs, definition)

    expect(plan.presentation.targets[0].properties.map((property) => property.value)).toEqual(
      expected,
    )
  })
})

function receiverSnapshot(overrides: Partial<TrackSnapshot> = {}): TrackSnapshot {
  const track = {
    target: 'box',
    property: 'opacity',
    timing,
    implicitStart: true,
    destinationValue: '1',
    keyframes: [
      { offset: 0, value: '0.2' },
      { offset: 0.5, value: '0.6' },
      { offset: 1, value: '1' },
    ],
  }

  return {
    id: Symbol(),
    receiver: 3,
    source: track,
    track,
    declarations: [{ name: 'opacity', addresses: ['opacity'] }],
    displayed: '0.4',
    interrupted: false,
    ...overrides,
  }
}

function finalPlan(snapshot: TrackSnapshot) {
  const { playback } = springFeature

  return planTrack(snapshot, trackTiming(snapshot.track, playback), 'both', playback)
}

describe('final pure track planning', () => {
  it.each([
    { implicit: true, interrupted: false, start: '0.4' },
    { implicit: false, interrupted: true, start: '0.4' },
    { implicit: false, interrupted: false, start: '0.2' },
  ])(
    'uses the appropriate start for implicit=$implicit and interrupted=$interrupted',
    ({ implicit, interrupted, start }) => {
      const snapshot = receiverSnapshot()
      const track = { ...snapshot.track, implicitStart: implicit }

      const plan = finalPlan({ ...snapshot, track, interrupted })

      expect(plan?.frames.map((frame) => frame.value)).toEqual([start, '0.6', '1'])
      expect(snapshot.track.keyframes[0].value).toBe('0.2')
    },
  )

  it('rejects missing displayed observations needed for interruption', () => {
    const snapshot = receiverSnapshot({ displayed: undefined })

    expect(() => finalPlan(snapshot)).toThrow('Missing displayed track snapshot: box.opacity')
  })

  it('omits an obscured canonical track before requiring its observations', () => {
    const snapshot = receiverSnapshot({
      displayed: undefined,
      declarations: [
        { name: 'opacity', addresses: ['opacity'] },
        { name: 'later', addresses: ['opacity'] },
      ],
    })

    expect(finalPlan(snapshot)).toBeUndefined()
  })

  it('keeps source declaration identity when a canonical property is expanded', () => {
    const snapshot = receiverSnapshot()
    const source = {
      ...snapshot.source,
      property: 'margin-inline',
      destinationValue: '10px 20px',
      keyframes: [
        { offset: 0, value: '0px 0px' },
        { offset: 1, value: '10px 20px' },
      ],
    }
    const track = {
      ...snapshot.track,
      property: 'margin-left',
      destinationValue: '10px',
      keyframes: [
        { offset: 0, value: '0px' },
        { offset: 1, value: '10px' },
      ],
    }

    const plan = finalPlan({
      ...snapshot,
      source,
      track,
      displayed: '0px',
      declarations: [{ name: 'margin-inline', addresses: ['margin-left', 'margin-right'] }],
    })

    expect(plan).toMatchObject({
      id: snapshot.id,
      receiver: 3,
      sourceProperty: 'margin-inline',
      sourceDestination: '10px 20px',
      track: { property: 'margin-left' },
    })
  })

  it('uses supplied canonical position and units-per-millisecond velocity for supported springs', () => {
    const snapshot = receiverSnapshot()
    const track = {
      ...snapshot.track,
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const,
      keyframes: [snapshot.track.keyframes[0], snapshot.track.keyframes[2]],
    }

    const plan = finalPlan({
      ...snapshot,
      track,
      motion: { start: { value: [0.4], velocity: [0.001] }, end: [1], relative: false },
    })
    const start = plan?.trajectory?.(0)

    // Analytic sampling at t=0 preserves initial conditions within floating-point roundoff.
    expect(start?.value[0]).toBeCloseTo(0.4, 12)
    expect(start?.velocity[0]).toBeCloseTo(0.001, 12)
    expect(plan?.frames.at(-1)?.value).toBe('1')
    expect(plan?.frames.length).toBeGreaterThan(2)
    expect(plan?.easing).toBe('linear')
  })

  it.each([
    { label: 'unreadable start', start: undefined, end: [20], relative: false, numeric: false },
    {
      label: 'unreadable destination',
      start: { value: [0], velocity: [0.01] },
      end: undefined,
      relative: false,
      numeric: false,
    },
    {
      label: 'incompatible components',
      start: { value: [0], velocity: [0.01] },
      end: [1, 2],
      relative: false,
      numeric: false,
    },
    {
      label: 'stationary absolute length',
      start: { value: [0], velocity: [0] },
      end: [20],
      relative: false,
      numeric: false,
    },
    {
      label: 'stationary relative length',
      start: { value: [0], velocity: [0] },
      end: [20],
      relative: true,
      numeric: true,
    },
  ])('preserves numeric handoff support limits for $label', ({ start, end, relative, numeric }) => {
    const snapshot = receiverSnapshot()
    const track = {
      ...snapshot.track,
      property: 'width',
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const,
      destinationValue: relative ? '50%' : '20px',
      keyframes: [
        { offset: 0, value: '0px' },
        { offset: 1, value: relative ? '50%' : '20px' },
      ],
    }

    const plan = finalPlan({
      ...snapshot,
      source: track,
      track,
      displayed: '0px',
      declarations: [{ name: 'width', addresses: ['width'] }],
      motion: { start, end, relative },
    })

    expect(plan?.trajectory !== undefined).toBe(numeric)
    expect(plan?.frames.at(-1)?.value).toBe('20px')
  })

  it('passes arbitrary CSS through scalar spring easing when numeric codecs do not support it', () => {
    const snapshot = receiverSnapshot()
    const track = {
      ...snapshot.track,
      property: 'color',
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const,
      destinationValue: 'red',
      keyframes: [
        { offset: 0, value: 'blue' },
        { offset: 1, value: 'red' },
      ],
    }

    const plan = finalPlan({
      ...snapshot,
      source: track,
      track,
      displayed: 'blue',
      declarations: [{ name: 'color', addresses: ['color'] }],
      motion: { start: { value: [0], velocity: [0.01] }, end: [1], relative: false },
    })

    expect(plan?.trajectory).toBeUndefined()
    expect(plan?.frames.at(-1)?.value).toBe('red')
  })

  it('preserves intermediate frames instead of using endpoint-only velocity handoff', () => {
    const observations = receiverSnapshot()
    const track = {
      ...observations.track,
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const,
    }

    const plan = finalPlan({
      ...observations,
      track,
      motion: { start: { value: [0.4], velocity: [0.001] }, end: [1], relative: false },
    })

    expect(plan?.trajectory).toBeUndefined()
    expect(plan?.frames.map((frame) => frame.value)).toEqual(['0.4', '0.6', '1'])
  })

  it('does not request motion samples for manual endpoint-spring previews', () => {
    const observations = receiverSnapshot()
    const track = {
      ...observations.track,
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const,
      keyframes: [observations.track.keyframes[0], observations.track.keyframes[2]],
    }

    expect(trackObservationNeeds(track, false, false).motion).toBe(false)
  })

  it('keeps explicit equal endpoints and preview fill without numeric observations', () => {
    const snapshot = receiverSnapshot()
    const track = {
      ...snapshot.track,
      implicitStart: false,
      keyframes: [
        { offset: 0, value: '1' },
        { offset: 1, value: '1' },
      ],
    }

    const plan = planTrack(
      { ...snapshot, track, displayed: undefined },
      trackTiming(track),
      'backwards',
    )

    expect(plan?.frames.map((frame) => frame.value)).toEqual(['1', '1'])
    expect(plan?.fill).toBe('backwards')
  })
  it.each([true, false])(
    'requests receiving-element interruption observations during live=%s',
    (live) => {
      const snapshot = receiverSnapshot()
      const track = { ...snapshot.track, implicitStart: false }
      const candidates = [1, 2].map((receiver) => ({
        receiver,
        source: track,
        track,
        declarations: snapshot.declarations,
      }))

      const plan = planTrackObservations(candidates, executionFacts().active, live)

      expect(plan.requests.map((request) => request.needs.displayed)).toEqual(
        live ? [true, false] : [false, false],
      )
      expect(plan.requests.map((request) => request.interrupted)).toEqual([live, false])
      expect(plan.requests.map((request) => request.reference)).toEqual([live, live])
      expect([...plan.changed]).toEqual(['box\0opacity'])
    },
  )
})

function executionFacts(): PresentationFacts {
  const track = receiverSnapshot().track

  return {
    suspended: false,
    reduced: false,
    preserveLifecycle: true,
    receivers: [
      { id: 1, target: 'box' },
      { id: 2, target: 'box' },
    ],
    active: [
      {
        id: Symbol('opacity'),
        preview: false,
        receiver: 1,
        sourceProperty: 'opacity',
        sourceDestination: '1',
        track,
      },
      {
        id: Symbol('color'),
        preview: false,
        receiver: 2,
        sourceProperty: 'color',
        sourceDestination: 'blue',
        track: { ...track, property: 'color' },
      },
    ],
  }
}

describe('complete presentation planning', () => {
  it('preserves live effects with ordinary motion preferences', () => {
    const next = resolution([['opacity', '1']])

    expect(planMotionChange(next, { ...executionFacts(), reduced: false })).toBeUndefined()
  })

  it('preserves preview effects when there are no live effects to settle', () => {
    const next = resolution([['opacity', '1']])
    const facts: PresentationFacts = {
      ...executionFacts(),
      reduced: true,
      active: executionFacts().active.map((effect) => ({ ...effect, preview: true })),
    }

    expect(planPreviewMotionChange(next, facts)).toBeUndefined()
  })

  it('settles all live effects and restores ordinary ownership under reduced motion', () => {
    const next = resolution([
      ['opacity', '1'],
      ['color', 'red'],
    ])
    const facts: PresentationFacts = {
      ...executionFacts(),
      reduced: true,
      receivers: [
        { id: 1, target: 'box' },
        { id: 2, target: 'box' },
      ],
    }

    const plan = planMotionChange(next, facts)

    expect(plan?.cancel).toEqual(facts.active.map(({ id }) => id))
    expect(plan?.restore).toBe(true)
    expect(plan?.preserveLifecycle).toBe(false)
    expect(plan?.resetMotion).toBe(true)
    expect(plan?.writes).toEqual([
      { receiver: 1, property: 'opacity', value: '1' },
      { receiver: 2, property: 'opacity', value: '1' },
      { receiver: 1, property: 'color', value: 'red' },
      { receiver: 2, property: 'color', value: 'red' },
    ])
  })

  it('settles live effects without changing frozen preview presentation', () => {
    const next = resolution([['opacity', '1']])
    const facts: PresentationFacts = {
      ...executionFacts(),
      reduced: true,
      active: executionFacts().active.map((effect) => ({
        ...effect,
        preview: effect.sourceProperty === 'color',
      })),
    }

    const plan = planPreviewMotionChange(next, facts)

    expect(plan?.mode).toBe('maintenance')
    expect(plan?.cancel).toEqual([facts.active[0].id])
    expect(plan?.restore).toBe(false)
    expect(plan?.preserveLifecycle).toBe(true)
    expect(plan?.resetMotion).toBe(false)
    expect(plan?.writes).toEqual([])
    expect(plan?.start).toEqual([])
  })

  it('restores suspended playback without writing unavailable targets', () => {
    const next = resolution([['opacity', '1']])
    const facts: PresentationFacts = {
      ...executionFacts(),
      reduced: true,
      suspended: true,
    }

    const plan = planMotionChange(next, facts)

    expect(plan?.restore).toBe(true)
    expect(plan?.preserveLifecycle).toBe(false)
    expect(plan?.writes).toEqual([])
  })

  it('restores removed declarations and reapplies each receiver’s cascade', () => {
    const next = resolution([
      ['opacity', '1'],
      ['color', 'red'],
    ])
    const other = resolution([['color', 'blue']])
    const facts = executionFacts()
    const first = observeLayerChange(resolution([['width', '20px']]), next, {
      active: [facts.active[0]],
      displayed: new Map([
        ['opacity', '0'],
        ['color', 'green'],
      ]),
    })
    const second = observeLayerChange(other, other, {
      receiver: receiverDeclarations(other, 2),
      active: [facts.active[1]],
    })

    const plan = planPresentation(next, facts, [first, second])

    expect(plan.cancel).toEqual([facts.active[0].id])
    expect(plan.restore).toBe(true)
    expect(plan.preserveLifecycle).toBe(true)
    expect(plan.writes).toEqual([
      { receiver: 1, property: 'opacity', value: '1' },
      { receiver: 1, property: 'color', value: 'red' },
      { receiver: 2, property: 'color', value: 'blue' },
    ])
  })

  it('writes only changed declarations when existing ownership is retained', () => {
    const previous = resolution([
      ['opacity', '0'],
      ['color', 'blue'],
    ])
    const next = resolution([
      ['opacity', '1'],
      ['color', 'blue'],
    ])
    const facts = executionFacts()
    const change = observeLayerChange(previous, next, { active: [facts.active[0]] })

    const plan = planPresentation(next, facts, [change])

    expect(plan.restore).toBe(false)
    expect(plan.writes).toEqual([{ receiver: 1, property: 'opacity', value: '1' }])
  })

  it('accepts suspended presentation changes without restoring or writing DOM styles', () => {
    const previous = resolution([
      ['opacity', '0'],
      ['color', 'blue'],
    ])
    const next = resolution([['opacity', '1']])
    const facts = { ...executionFacts(), suspended: true }
    const changes = facts.receivers.map(({ id }) =>
      observeLayerChange(previous, next, {
        receiver: receiverDeclarations(next, id),
        active: facts.active.filter((effect) => effect.receiver === id),
      }),
    )

    const plan = planPresentation(next, facts, changes)

    expect(plan.resolution).toBe(next)
    expect(plan.cancel).toEqual(facts.active.map(({ id }) => id))
    expect(plan.restore).toBe(false)
    expect(plan.writes).toEqual([])
  })

  it('reconciles completion only on the completed receiver', () => {
    const next = resolution([
      ['opacity', '1'],
      ['color', 'red'],
    ])
    const facts = executionFacts()
    const completed = facts.active[1]

    const plan = planEffectCompletion(next, facts.receivers, completed)

    expect(plan.cancel).toEqual([completed.id])
    expect(plan.writes).toEqual([
      { receiver: 2, property: 'color', value: 'blue' },
      { receiver: 2, property: 'opacity', value: '1' },
      { receiver: 2, property: 'color', value: 'red' },
    ])
  })

  it('plans an isolated preview baseline for every current receiver', () => {
    const next = resolution([['opacity', '1']])

    const plan = planPreviewPresentation(next, executionFacts().receivers, [])

    expect(plan.mode).toBe('preview')
    expect(plan.writes).toEqual([
      { receiver: 1, property: 'opacity', value: '1' },
      { receiver: 2, property: 'opacity', value: '1' },
    ])
  })
})

it('rejects an authored spring track when playback was assembled without spring', () => {
  const track: ResolvedTrack = {
    target: 'self',
    property: 'opacity',
    keyframes: [{ offset: 1, value: '1' }],
    destinationValue: '1',
    timing: { kind: 'spring-duration', durationMs: 200, bounce: 0 },
  }

  expect(() => trackTiming(track)).toThrow('Missing spring playback capability')
})
