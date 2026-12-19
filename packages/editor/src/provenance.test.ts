import assert from 'node:assert/strict'
import { resolveComposition, resolveLayerTracks } from '@liva-ui/runtime'
import { describe, expect, it } from 'vite-plus/test'
import { applyEdits, compile } from '../../vite/src/compiler.ts'
import {
  trackProvenance,
  lifecycleProvenance,
  typedEasingText,
  typedTimingText,
} from './provenance.ts'
import { compositionTimelineTracks } from './timeline.ts'
import * as address from './source-address.ts'
import type { Inspection } from './communication/protocol.ts'

function inspection(source: string): Inspection {
  const result = compile(source, true)

  expect(result.diagnostics).toEqual([])

  const bytes = Buffer.from(source)

  return {
    hash: 'source',
    definition: result.definitions[0],
    fields: Object.entries(result.mappings ?? {}).map(([path, field]) => ({
      path,
      kind: field.kind,
      locals: field.locals,
      range: field.range,
      value: bytes.subarray(field.range.start, field.range.end).toString().trim(),
    })),
  }
}

const layeredSource = `motion sample {
 @tween(duration: 200) layer base { body { opacity: 1 } }
 layer hover when false { body { opacity: 0.5 } }
 layer machine { body { scale: 1 }
  state idle initial {}
  @spring(duration: 300) state active { body { opacity: 0.8 } }
  @tween(duration: 100) transition idle -> active when false
  @tween(duration: 150) transition idle -> active when false
 }
}`
const from = { layers: { base: true, hover: false }, states: { machine: 'idle' } }
const to = { layers: { base: true, hover: true }, states: { machine: 'active' } }

describe('composition source provenance', () => {
  it.each([
    { property: 'scale', index: 0, offset: -0, key: '-0', before: '-0%: 0', after: '-0%: .8' },
    {
      property: 'opacity',
      index: 0,
      offset: 0,
      key: '0',
      before: 'opacity ~> { 0%: 0',
      after: 'opacity ~> { 0%: .8',
    },
    {
      property: 'scale',
      index: 1,
      offset: 1.0000000000000001e-7,
      key: '0.00000010000000000000001',
      before: '0.00001%: .1',
      after: '0.00001%: .8',
    },
    {
      property: 'scale',
      index: 2,
      offset: 0.33299999999999996,
      key: '0.33299999999999996',
      before: '33.3%: .3',
      after: '33.3%: .8',
    },
  ])(
    'resolves $property frame $key after inspection JSON transport',
    ({ property, index, offset, key, before, after }) => {
      const source = `motion sample { @tween() layer base {
      scale ~> { -0%: 0; 0.00001%: .1; 33.3%: .3; 100%: 1 }
      opacity ~> { 0%: 0; 100%: 1 }
    } }`
      const compiled = inspection(source)
      const transmitted: Inspection = JSON.parse(JSON.stringify(compiled))
      const selection = { layers: { base: true }, states: {} }

      function timelineOffset(info: Inspection) {
        const resolved = resolveComposition(info.definition, {}, selection)
        const track = compositionTimelineTracks(resolved, resolved).find(
          (item) => item.property === property,
        )

        assert(track)

        return track.explicit[index].offset
      }

      expect(timelineOffset(compiled)).toBe(offset)

      const received = timelineOffset(transmitted)
      const provenance = trackProvenance(
        transmitted,
        selection,
        selection,
        undefined,
        'self',
        property,
      )

      expect(received).toBe(offset === 0 ? 0 : offset)
      assert(provenance.frameDestination)

      const frame = address.inspectedFrame(provenance.frameDestination, received, provenance.fields)
      const path = address.field(frame, 'value')

      expect(path).toBe(`sample/layer/base/target/self/property/${property}/frame/${key}/value`)

      const edited = applyEdits(source, [{ op: 'set', path, value: '.8' }])

      expect(edited.compilation.diagnostics).toEqual([])
      expect(edited.source).toBe(source.replace(before, after))
    },
  )

  it('keeps controller expressions source-owned on both sides of an editor selection', () => {
    const info = inspection(
      'motion sample(enabled: boolean) { let c = link(input: 1); layer base { width: 100px } layer active when enabled { width := c } }',
    )
    const inactive = { layers: { base: true, active: false }, states: {} }
    const active = { layers: { base: true, active: true }, states: {} }

    const entering = trackProvenance(info, inactive, active, undefined, 'self', 'width')
    const leaving = trackProvenance(info, active, inactive, undefined, 'self', 'width')

    expect(entering.toDeclarationPath).toBeUndefined()
    expect(entering.to).toBeUndefined()
    expect(entering.toDescription).toContain('frozen live snapshot')
    expect(entering.timingDestination).toBeUndefined()
    expect(entering.frameDestination).toBeUndefined()
    expect(entering.framesUnavailable).toContain('no editable keyframes')
    expect(entering.timingUnavailable).toContain('direct input')
    expect(leaving.fromDeclarationPath).toBeUndefined()
    expect(leaving.from).toBeUndefined()
    expect(leaving.fromDescription).toContain('edit := in source')
    expect(leaving.toDeclarationPath).toContain('/property/width/value')
  })

  it('reports self block timing only for the properties inside that block', () => {
    const info = inspection(
      'motion sample { @tween(duration: 100) layer base { opacity: 1; @spring() self { scale: 1 } } @tween(duration: 400) enter { opacity: 0; @tween(duration: 200) self { scale: .8 } } }',
    )
    const selection = { layers: { base: true }, states: {} }

    expect(
      trackProvenance(info, selection, selection, undefined, 'self', 'opacity').timingSource?.path,
    ).toBe('sample/layer/base/timing')
    expect(
      trackProvenance(info, selection, selection, undefined, 'self', 'scale').timingSource?.path,
    ).toBe('sample/layer/base/target/self/timing')
    expect(
      lifecycleProvenance(info, 'enter', selection, 'self', 'opacity').timingSource?.path,
    ).toBe('sample/enter/timing')
    expect(lifecycleProvenance(info, 'enter', selection, 'self', 'scale').timingSource?.path).toBe(
      'sample/enter/target/self/timing',
    )
  })

  it.each([
    'motion sample(instant: number) { layer base { body { opacity: 1 } } }',
    'motion sample { let instant = tween(duration: 200); layer base { body { opacity: 1 } } }',
    'motion sample { layer base { instant { opacity: 1 } body { opacity: 1 } } }',
  ])('collects motion bindings that shadow timing constants: %s', (source) => {
    const info = inspection(source)
    const selection = { layers: { base: true }, states: {} }
    const result = trackProvenance(info, selection, selection, undefined, 'body', 'opacity')

    expect(result.timingBindings).toContain('instant')
    expect(
      typedTimingText({ kind: 'tween', durationMs: 0, easing: 'linear' }, result.timingBindings),
    ).toBe('tween(duration: 0)')
  })

  it.each([
    ['layer', 'let instant = tween(duration: 700); opacity: 1'],
    ['state', 'state active initial { let instant = tween(duration: 700); opacity: 1 }'],
  ])('keeps Instant edits at zero duration under %s shadows', (_, body) => {
    const source = `motion sample { layer machine { ${body} } }`
    const info = inspection(source)
    const selection = { layers: { machine: true }, states: { machine: 'active' } }
    const result = trackProvenance(info, selection, selection, undefined, 'self', 'opacity')

    assert(result.timingDestination)

    const value = typedTimingText(
      { kind: 'tween', durationMs: 0, easing: 'linear' },
      result.timingBindings,
    )
    const edited = applyEdits(source, [{ op: 'timing', path: result.timingDestination, value }])

    expect(edited.source).toContain('opacity: 1 @tween(duration: 0)')
  })

  it.each([
    [
      'state idle initial { let instant = tween(duration: 700); transition -> active when true }',
      true,
    ],
    [
      'state idle initial { let instant = tween(duration: 700) } transition idle -> active when true',
      false,
    ],
    [
      'state idle initial {} transition idle -> active when true { let instant = tween(duration: 700) }',
      true,
    ],
    [
      'state idle initial {} on pointer.release { let instant = tween(duration: 700); transition idle -> active }',
      true,
    ],
  ])('tracks the lexical owner of a selected transition in %s', (declaration, shadowed) => {
    const info = inspection(`motion sample {
      let pointer = drag(target: self)
      layer machine {
        state active { opacity: 1 }
        ${declaration}
      }
    }`)

    const result = trackProvenance(
      info,
      from,
      to,
      { layer: 'machine', index: 0 },
      'self',
      'opacity',
    )

    expect(result.timingBindings.includes('instant')).toBe(shadowed)
  })

  const timingScopes = [
    ['transitionProperty', 'transition/0/target/body/property/opacity'],
    ['transitionTarget', 'transition/0/target/body'],
    ['transition', 'transition/0'],
    ['stateProperty', 'state/active/target/body/property/opacity'],
    ['stateTarget', 'state/active/target/body'],
    ['state', 'state/active'],
    ['commonProperty', 'target/body/property/opacity'],
    ['commonTarget', 'target/body'],
    ['layer', ''],
  ] as const

  it.each([timingScopes[0], timingScopes[1], timingScopes[4], timingScopes[8]])(
    'uses the same %s timing source for playback and editing',
    (winningScope, expectedScope) => {
      const first = timingScopes.findIndex(([scope]) => scope === winningScope)
      const decorators = Object.fromEntries(
        timingScopes.map(([scope], index) => [
          scope,
          index >= first ? `@tween(duration: ${100 + index})` : '',
        ]),
      )
      const info = inspection(`motion sample {
        ${decorators.layer} layer machine {
          ${decorators.commonTarget} body { opacity: 1 ${decorators.commonProperty} }
          state idle initial {}
          ${decorators.state} state active {
            ${decorators.stateTarget} body { opacity: 0.5 ${decorators.stateProperty} }
          }
          ${decorators.transition} transition idle -> active when false {
            ${decorators.transitionTarget} body { ${decorators.transitionProperty} opacity ~> {} }
          }
        }
      }`)
      const beforeSelection = { layers: {}, states: { machine: 'idle' } }
      const afterSelection = { layers: {}, states: { machine: 'active' } }
      const selected = { layer: 'machine', index: 0 }
      const before = resolveComposition(info.definition, {}, beforeSelection)
      const after = resolveComposition(info.definition, {}, afterSelection, beforeSelection, [
        selected,
      ])

      const tracks = resolveLayerTracks(
        before,
        after,
        {},
        () => '1',
        () => {},
      )
      const provenance = trackProvenance(
        info,
        beforeSelection,
        afterSelection,
        selected,
        'body',
        'opacity',
      )

      expect(tracks[0].timing).toEqual({ kind: 'tween', durationMs: 100 + first, easing: 'ease' })
      expect(provenance.timingSource?.path).toBe(
        `sample/layer/machine${expectedScope ? `/${expectedScope}` : ''}/timing`,
      )
    },
  )

  it('rejects an unknown state instead of choosing a misleading source destination', () => {
    const selection = { ...from, states: { machine: 'missing' } }

    expect(() =>
      trackProvenance(inspection(layeredSource), from, selection, undefined, 'body', 'opacity'),
    ).toThrow('Unknown current state in layer machine: missing')
  })

  it('resolves source locations without evaluating dynamic timing expressions', () => {
    const info = inspection(`motion sample(duration: number) {
      @tween(duration: duration) layer base { body { opacity: 1 } }
    }`)
    const composition = { layers: { base: true }, states: {} }

    const result = trackProvenance(info, composition, composition, undefined, 'body', 'opacity')

    expect(result.timingSource?.text).toBe('tween(duration: duration)')
  })

  it('has no source destinations when the property comes entirely from external CSS', () => {
    const info = inspection('motion empty { layer base {} }')
    const composition = { layers: { base: true }, states: {} }
    const result = trackProvenance(info, composition, composition, undefined, 'body', 'opacity')

    expect(result.owner).toBe('External CSS')
    expect(result.from).toBeUndefined()
    expect(result.to).toBeUndefined()
    expect(result.timingDestination).toBeUndefined()
    expect(result.frameDestination).toBeUndefined()
  })

  it('separates value providers, overridden declarations, and independent timing sources', () => {
    const result = trackProvenance(
      inspection(layeredSource),
      from,
      { ...from, layers: { base: true, hover: true } },
      undefined,
      'body',
      'opacity',
    )

    expect(result.from?.text).toBe('1')
    expect(result.to?.text).toBe('0.5')
    expect(result.timingSource?.path).toBe('sample/layer/base/timing')
    expect(result.timingDestination).toBe('sample/layer/hover/target/body/property/opacity')
    expect(result.overridden.map((item) => item.text)).toEqual(['1'])
  })

  it('uses the explicitly selected duplicate transition for local overrides', () => {
    const result = trackProvenance(
      inspection(layeredSource),
      from,
      to,
      { layer: 'machine', index: 1 },
      'body',
      'opacity',
    )

    expect(result.timingSource?.text).toBe('tween(duration: 150)')
    expect(result.timingDestination).toBe(
      'sample/layer/machine/transition/1/target/body/property/opacity',
    )
    expect(result.frameDestination).toBe(result.timingDestination)
    expect(result.to?.text).toBe('0.8')
  })

  it('does not choose a state style track when no transition is selected', () => {
    const result = trackProvenance(
      inspection(layeredSource),
      from,
      to,
      undefined,
      'body',
      'opacity',
    )

    expect(result.frameDestination).toBeUndefined()
    expect(result.framesUnavailable).toContain('Select an existing transition')
    expect(result.timingDestination).toContain('/state/active/')
  })

  it('explains when state-shared timing masks a common-property override', () => {
    const result = trackProvenance(inspection(layeredSource), from, to, undefined, 'body', 'scale')

    expect(result.sharedValue).toBe(true)
    expect(result.timingSource?.path).toBe('sample/layer/machine/state/active/timing')
    expect(result.timingDestination).toBeUndefined()
    expect(result.timingUnavailable).toContain('Destination-state timing overrides')
  })

  it('allows an explicit transition override for inherited common properties', () => {
    const result = trackProvenance(
      inspection(layeredSource),
      from,
      to,
      { layer: 'machine', index: 0 },
      'body',
      'scale',
    )

    expect(result.timingDestination).toBe(
      'sample/layer/machine/transition/0/target/body/property/scale',
    )
  })

  it('keeps external CSS uneditable', () => {
    const info = inspection(layeredSource)
    const external = trackProvenance(
      info,
      { ...from, layers: { base: false, hover: false } },
      from,
      undefined,
      'body',
      'opacity',
    )

    expect(external.from).toBeUndefined()
    expect(external.to?.text).toBe('1')
  })

  it('identifies values shared by both compositions', () => {
    const shared = trackProvenance(
      inspection(layeredSource),
      from,
      from,
      undefined,
      'body',
      'opacity',
    )

    expect(shared.sharedValue).toBe(true)
  })

  it('maps a style track destination to its original 100% expression', () => {
    const info = inspection(
      'motion sample(amount: number) { @tween() layer base { body { opacity ~> { 0%: 0; 100%: ${amount} } } } }',
    )
    const selection = { layers: { base: true }, states: {} }
    const result = trackProvenance(info, selection, selection, undefined, 'body', 'opacity')

    expect(result.to?.path).toBe('sample/layer/base/target/body/property/opacity/frame/1/value')
    expect(result.to?.text).toBe('${amount}')
  })
})

describe('typed timing serialization', () => {
  const namedEasings = [
    ['linear', 'linear'],
    ['ease', 'ease'],
    ['ease-in', 'easeIn'],
    ['ease-out', 'easeOut'],
    ['ease-in-out', 'easeInOut'],
    ['step-start', 'stepStart'],
    ['step-end', 'stepEnd'],
  ]

  it.each(namedEasings)('rejects %s when %s is shadowed', (easing, name) => {
    const timing = { kind: 'tween', durationMs: 350, easing } as const

    expect(() => typedTimingText(timing, [name])).toThrow('shadowed')
  })

  it.each([
    ...namedEasings,
    ['steps(4, jump-none)', 'steps(count: 4, position: "jump-none")'],
    ['cubic-bezier(0.2, 0, 0.4, 1)', 'cubicBezier(x1: 0.2, y1: 0, x2: 0.4, y2: 1)'],
  ])('preserves supported easing %s as a typed expression', (css, expected) => {
    expect(typedEasingText(css)).toBe(expected)
  })

  it('serializes immediate timing as Instant', () => {
    expect(typedTimingText({ kind: 'tween', durationMs: 0, easing: 'linear' })).toBe('instant')
  })

  it('uses an unshadowed zero-duration tween when Instant is shadowed', () => {
    expect(typedTimingText({ kind: 'tween', durationMs: 0, easing: 'linear' }, ['instant'])).toBe(
      'tween(duration: 0)',
    )
  })

  it('refuses Instant serialization when neither built-in is accessible', () => {
    expect(() =>
      typedTimingText({ kind: 'tween', durationMs: 0, easing: 'linear' }, ['instant', 'tween']),
    ).toThrow('both shadowed')
  })

  it('serializes both spring signatures without legacy shorthand', () => {
    expect(typedTimingText({ kind: 'spring-duration', durationMs: 400, bounce: 0.25 })).toBe(
      'spring(duration: 400, bounce: 0.25)',
    )
    expect(typedTimingText({ kind: 'spring-physics', stiffness: 300, damping: 20, mass: 1 })).toBe(
      'spring(stiffness: 300, damping: 20, mass: 1)',
    )
  })

  it('rejects easing without a typed representation', () => {
    expect(() => typedEasingText('linear(0, 1)')).toThrow('no typed representation')
  })
})

describe('lifecycle source provenance', () => {
  it('keeps a local instant shadow in its own lifecycle block', () => {
    const info = inspection(
      'motion sample { layer base { opacity: 1 } @tween() enter { let instant = tween(duration: 700); opacity: 0 } @tween() leave { opacity: 0 } }',
    )
    const selection = { layers: { base: true }, states: {} }

    const enter = lifecycleProvenance(info, 'enter', selection, 'self', 'opacity')
    const leave = lifecycleProvenance(info, 'leave', selection, 'self', 'opacity')

    expect(enter.timingBindings).toContain('instant')
    expect(leave.timingBindings).not.toContain('instant')
  })

  it.each([
    ['@tween(duration: 100)', '', '', 'sample/enter/timing'],
    ['@tween(duration: 100)', '@tween(duration: 200)', '', 'sample/enter/target/body/timing'],
    [
      '@tween(duration: 100)',
      '@tween(duration: 200)',
      '@tween(duration: 300)',
      'sample/enter/target/body/property/opacity/timing',
    ],
  ])(
    'separates inherited timing from the lifecycle write destination: %s %s %s',
    (shared, target, property, origin) => {
      const info = inspection(
        `motion sample { layer base { body { opacity: 1 } } ${shared} enter { ${target} body { ${property} opacity ~> { 0%: 0 } } } }`,
      )
      const result = lifecycleProvenance(
        info,
        'enter',
        { layers: { base: true }, states: {} },
        'body',
        'opacity',
      )

      expect(result.timingSource?.path).toBe(origin)
      expect(result.timingDestination).toBe('sample/enter/target/body/property/opacity')
      expect(result.from?.text).toBe('0')
      expect(result.to?.text).toBe('1')
    },
  )

  it.each(['enter', 'leave'] as const)('resolves the selected state baseline for %s', (phase) => {
    const info = inspection(
      'motion sample { layer machine { state idle initial { body { opacity: 0.2 } } state active { body { opacity: 0.8 } } } }',
    )
    const result = lifecycleProvenance(
      info,
      phase,
      { layers: {}, states: { machine: 'active' } },
      'body',
      'opacity',
    )

    expect(result.from?.text).toBe('0.8')
    expect(result.to?.path).toBe(
      'sample/layer/machine/state/active/target/body/property/opacity/value',
    )
    expect(result.toDeclarationPath).toBe(result.to?.path)
  })

  it('resolves implicit lifecycle endpoints to the baseline declaration', () => {
    const info = inspection('motion sample { layer base { body { opacity: 1 } } }')
    const result = lifecycleProvenance(
      info,
      'leave',
      { layers: { base: true }, states: {} },
      'body',
      'opacity',
    )

    expect(result.timingSource).toBeUndefined()
    expect(result.frameDestination).toBe('sample/leave/target/body/property/opacity')
    expect(result.from?.path).toBe('sample/layer/base/target/body/property/opacity/value')
    expect(result.to?.text).toBe('1')
  })
})

it('keeps implicit-root timing local to its property', () => {
  const source = inspection(
    'motion sample { layer base { opacity: 1; scale: 1 @tween(duration: 200) } }',
  )
  const composition = { layers: { base: true }, states: {} }
  const scale = trackProvenance(source, composition, composition, undefined, 'self', 'scale')
  const opacity = trackProvenance(source, composition, composition, undefined, 'self', 'opacity')

  expect(scale.timingSource?.path).toBe('sample/layer/base/target/self/property/scale/timing')
  expect(scale.localTiming).toBeDefined()
  expect(opacity.timingSource).toBeUndefined()
})

it('resolves grouped and repeated block timing independently through playback and inspection', () => {
  const info = inspection(`motion sample {
    @tween(duration: 100) layer base {
      opacity: 1
      @spring(stiffness: 400) self, icon { scale: 1.1 }
      @tween(duration: 200) self { rotate: 10deg }
      icon { opacity: .8 }
    }
    layer active when false { self, icon { scale: 1.2 } }
    @tween(duration: 300) enter {
      @spring(stiffness: 500) self, icon { scale: .5 }
      self, icon { opacity: 0 }
    }
  }`)
  const before = { layers: { base: true, active: false }, states: {} }
  const after = { layers: { base: true, active: true }, states: {} }
  const resolved = resolveComposition(info.definition, {}, after)
  const baseline = resolveComposition(info.definition, {}, before)
  const tracks = resolveLayerTracks(
    baseline,
    resolved,
    {},
    () => '1',
    () => {},
  )
  for (const target of ['self', 'icon']) {
    const scale = trackProvenance(info, before, after, undefined, target, 'scale')
    expect(scale.owner).toBe('active')
    expect(scale.timingSource?.text).toBe('spring(stiffness: 400)')
    expect(scale.localTiming).toBeUndefined()
    const opacity = trackProvenance(info, before, after, undefined, target, 'opacity')
    expect(opacity.timingSource?.text).toBe('tween(duration: 100)')
    expect(lifecycleProvenance(info, 'enter', before, target, 'scale').timingSource?.text).toBe(
      'spring(stiffness: 500)',
    )
    expect(lifecycleProvenance(info, 'enter', before, target, 'opacity').timingSource?.text).toBe(
      'tween(duration: 300)',
    )
  }
  expect(tracks.filter((track) => track.property === 'scale')).toHaveLength(2)
  expect(
    tracks
      .filter((track) => track.property === 'scale')
      .every((track) => track.timing?.kind === 'spring-physics'),
  ).toBe(true)
})

it('keeps a grouped state target default off undeclared common properties', () => {
  const info = inspection(`motion sample {
    @tween(duration: 100) layer machine {
      self, icon { opacity: 1; scale: 1 }
      state idle initial {}
      state active { @spring() self, icon { scale: 1.2 } }
    }
  }`)
  const selection = { layers: {}, states: { machine: 'active' } }
  for (const target of ['self', 'icon']) {
    expect(
      trackProvenance(info, selection, selection, undefined, target, 'opacity').timingSource?.text,
    ).toBe('tween(duration: 100)')
    expect(
      trackProvenance(info, selection, selection, undefined, target, 'scale').timingSource?.text,
    ).toBe('spring()')
  }
})
