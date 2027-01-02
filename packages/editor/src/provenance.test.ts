import assert from 'node:assert/strict'
import { resolveComposition, resolveLayerTracks } from '@liva-ui/runtime'
import { describe, expect, it } from 'vite-plus/test'
import { applyEdits, compile } from '@liva-ui/compiler'
import {
  trackProvenance,
  lifecycleProvenance,
  typedEasingText,
  typedTimingText,
} from './provenance.ts'
import { propertyAt, variableReferences } from './property.ts'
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
 layer base { @tween(duration: 200); body { opacity: 1 } }
 layer hover when false { body { opacity: 0.5 } }
 layer machine { body { scale: 1 }
  state idle initial {}
  state active { @spring(duration: 300); body { opacity: 0.8 } }
  transition idle -> active when false { @tween(duration: 100) }
  transition idle -> active when false { @tween(duration: 150) }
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
      const source = `motion sample { layer base {
        @tween()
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
      const provenance = trackProvenance(transmitted, selection, selection, [], 'self', property)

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

    const entering = trackProvenance(info, inactive, active, [], 'self', 'width')
    const leaving = trackProvenance(info, active, inactive, [], 'self', 'width')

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
      'motion sample { layer base { @tween(duration: 100); opacity: 1; self { @spring(); scale: 1 } } enter { @tween(duration: 400); opacity: 0; self { @tween(duration: 200); scale: .8 } } }',
    )
    const selection = { layers: { base: true }, states: {} }

    expect(
      trackProvenance(info, selection, selection, [], 'self', 'opacity').timingSource?.path,
    ).toBe('sample/layer/base/timing')
    expect(
      trackProvenance(info, selection, selection, [], 'self', 'scale').timingSource?.path,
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
    const result = trackProvenance(info, selection, selection, [], 'body', 'opacity')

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
    const result = trackProvenance(info, selection, selection, [], 'self', 'opacity')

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
      'state idle initial { let instant = tween(duration: 700); transition -> active when true {} }',
      true,
    ],
    [
      'state idle initial { let instant = tween(duration: 700) } transition idle -> active when true {}',
      false,
    ],
    [
      'state idle initial {} transition idle -> active when true { let instant = tween(duration: 700) }',
      true,
    ],
    [
      'state idle initial {} on pointer.release { let instant = tween(duration: 700); transition idle -> active {} }',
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
      [{ layer: 'machine', index: 0 }],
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
        layer machine {
          ${decorators.layer}
          body { ${decorators.commonTarget}; opacity: 1 ${decorators.commonProperty} }
          state idle initial {}
          state active {
            ${decorators.state}
            body { ${decorators.stateTarget}; opacity: 0.5 ${decorators.stateProperty} }
          }
          transition idle -> active when false {
            ${decorators.transition}
            body { ${decorators.transitionTarget}; opacity ~> { ${decorators.transitionProperty} } }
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
        [selected],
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
      trackProvenance(inspection(layeredSource), from, selection, [], 'body', 'opacity'),
    ).toThrow('Unknown current state in layer machine: missing')
  })

  it('resolves source locations without evaluating dynamic timing expressions', () => {
    const info = inspection(`motion sample(duration: number) {
      layer base { @tween(duration: duration); body { opacity: 1 } }
    }`)
    const composition = { layers: { base: true }, states: {} }

    const result = trackProvenance(info, composition, composition, [], 'body', 'opacity')

    expect(result.timingSource?.text).toBe('tween(duration: duration)')
  })

  it('has no source destinations when the property comes entirely from external CSS', () => {
    const info = inspection('motion empty { layer base {} }')
    const composition = { layers: { base: true }, states: {} }
    const result = trackProvenance(info, composition, composition, [], 'body', 'opacity')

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
      [],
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
      [{ layer: 'machine', index: 1 }],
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
    const result = trackProvenance(inspection(layeredSource), from, to, [], 'body', 'opacity')

    expect(result.frameDestination).toBeUndefined()
    expect(result.framesUnavailable).toContain('Select an existing transition')
    expect(result.timingDestination).toContain('/state/active/')
  })

  it('explains when state-shared timing masks a common-property override', () => {
    const result = trackProvenance(inspection(layeredSource), from, to, [], 'body', 'scale')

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
      [{ layer: 'machine', index: 0 }],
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
      [],
      'body',
      'opacity',
    )

    expect(external.from).toBeUndefined()
    expect(external.to?.text).toBe('1')
  })

  it('identifies values shared by both compositions', () => {
    const shared = trackProvenance(inspection(layeredSource), from, from, [], 'body', 'opacity')

    expect(shared.sharedValue).toBe(true)
  })

  it('maps a style track destination to its original 100% expression', () => {
    const info = inspection(
      'motion sample(amount: number) { layer base { @tween(); body { opacity ~> { 0%: 0; 100%: ${amount} } } } }',
    )
    const selection = { layers: { base: true }, states: {} }
    const result = trackProvenance(info, selection, selection, [], 'body', 'opacity')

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
      'motion sample { layer base { opacity: 1 } enter { @tween(); let instant = tween(duration: 700); opacity: 0 } leave { @tween(); opacity: 0 } }',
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
        `motion sample { layer base { body { opacity: 1 } } enter { ${shared}; body { ${target}; opacity ~> { ${property}; 0%: 0 } } } }`,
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
  const scale = trackProvenance(source, composition, composition, [], 'self', 'scale')
  const opacity = trackProvenance(source, composition, composition, [], 'self', 'opacity')

  expect(scale.timingSource?.path).toBe('sample/layer/base/target/self/property/scale/timing')
  expect(scale.localTiming).toBeDefined()
  expect(opacity.timingSource).toBeUndefined()
})

it('resolves grouped and repeated block timing independently through playback and inspection', () => {
  const info = inspection(`motion sample {
    layer base {
      @tween(duration: 100)
      opacity: 1
      self, icon { @spring(stiffness: 400); scale: 1.1 }
      self { @tween(duration: 200); rotate: 10deg }
      icon { opacity: .8 }
    }
    layer active when false { self, icon { scale: 1.2 } }
    enter {
      @tween(duration: 300)
      self, icon { @spring(stiffness: 500); scale: .5 }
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
    const scale = trackProvenance(info, before, after, [], target, 'scale')
    expect(scale.owner).toBe('active')
    expect(scale.timingSource?.text).toBe('spring(stiffness: 400)')
    expect(scale.localTiming).toBeUndefined()
    const opacity = trackProvenance(info, before, after, [], target, 'opacity')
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
    layer machine {
      @tween(duration: 100)
      self, icon { opacity: 1; scale: 1 }
      state idle initial {}
      state active { self, icon { @spring(); scale: 1.2 } }
    }
  }`)
  const selection = { layers: {}, states: { machine: 'active' } }
  for (const target of ['self', 'icon']) {
    expect(
      trackProvenance(info, selection, selection, [], target, 'opacity').timingSource?.text,
    ).toBe('tween(duration: 100)')
    expect(
      trackProvenance(info, selection, selection, [], target, 'scale').timingSource?.text,
    ).toBe('spring()')
  }
})

describe('playhead source editing', () => {
  const style = { layers: { base: true }, states: {} }
  const original = 'motion sample { layer base { @tween(duration: 4000); body { opacity: 1 } } }'

  function at(source: string, time: number, offset?: number) {
    const info = inspection(source)
    const resolved = resolveComposition(info.definition, {}, style)
    const [track] = compositionTimelineTracks(resolved, resolved)
    return propertyAt(
      track,
      trackProvenance(info, style, style, [], 'body', 'opacity'),
      time,
      offset,
    )
  }

  it('updates one shared declaration, then creates endpoints and edits a new middle frame', () => {
    const fixed = applyEdits(original, at(original, 2000).change('0.5')).source
    expect(fixed).toBe(original.replace('opacity: 1', 'opacity: 0.5'))

    const endpoints = applyEdits(fixed, at(fixed, 2000).toggle('0.5')).source
    expect(at(endpoints, 2000).frame).toBeUndefined()
    expect(at(endpoints, 2000)).toMatchObject({ previous: 0, next: 4000 })

    const middle = applyEdits(endpoints, at(endpoints, 2000).change('0.8')).source
    expect([0, 2000, 4000].map((time) => at(middle, time).evaluated)).toEqual(['0.5', '0.8', '0.5'])
    const changed = applyEdits(middle, at(middle, 2000).change('0.75')).source
    expect(at(changed, 2000).evaluated).toBe('0.75')

    const removed = applyEdits(changed, at(changed, 2000).toggle('0.75')).source
    expect(at(removed, 2000).frame).toBeUndefined()
    expect(at(removed, 5000).change('0')).toEqual([])
    expect(at(original.replace('4000', '0'), 0).toggle('1')).toEqual([])
  })

  it('keeps equal state declarations separate and inserts frames only in the chosen direction', () => {
    const source =
      'motion sample { layer machine { @tween(duration: 800); state idle initial { body { opacity: 1 } } state active { body { opacity: 1 } } transition idle -> active when false {}; transition active -> idle when false {} } }'
    const info = inspection(source)
    const start = { layers: {}, states: { machine: 'idle' } }
    const end = { layers: {}, states: { machine: 'active' } }
    const selected = [{ layer: 'machine', index: 0 }]
    const provenance = trackProvenance(info, start, end, selected, 'body', 'opacity')
    const [track] = compositionTimelineTracks(
      resolveComposition(info.definition, {}, start),
      resolveComposition(info.definition, {}, end),
    )
    const first = propertyAt(track, provenance, 0)
    expect(first.fixed).toBe(false)
    expect(applyEdits(source, first.change('0.4')).source).toBe(
      source.replace('opacity: 1', 'opacity: 0.4'),
    )
    expect(applyEdits(source, first.toggle('1')).source).toContain('0%: 1')
    expect(applyEdits(source, propertyAt(track, provenance, 400).toggle('0.7')).source).toContain(
      '50%: 0.7',
    )

    const common = source.replace(
      'state idle initial { body { opacity: 1 } } state active { body { opacity: 1 } }',
      'body { opacity: 1 } state idle initial {} state active {}',
    )
    const shared = trackProvenance(inspection(common), start, end, selected, 'body', 'opacity')
    const both = applyEdits(common, propertyAt(track, shared, 400).toggle('1')).source
    expect(both).toContain('0%: 1')
    expect(both).toContain('100%: 1')
    expect(both).toContain('transition active -> idle when false')
  })

  it('keeps coincident instant frames addressable by selection', () => {
    const source = original
      .replace('@tween(duration: 4000)', '@instant')
      .replace('opacity: 1', 'opacity ~> { 0%: 0; 100%: 1 }')
    expect(at(source, 0, 0).evaluated).toBe('0')
    expect(at(source, 0, 1).evaluated).toBe('1')
    expect(at(source, 0, 1).toggle('1')).toEqual([])
    expect(applyEdits(source, at(source, 0, 1).change('0.7')).source).toContain('0%: 0; 100%: 0.7')
  })

  it('recognizes a key after the source percentage round trip at 404 ms', () => {
    const endpoints = applyEdits(original, at(original, 404).toggle('1')).source
    const middle = applyEdits(endpoints, at(endpoints, 404).change('0.3')).source
    expect(at(middle, 404)).toMatchObject({ evaluated: '0.3', previous: 0, next: 4000 })
    expect(at(middle, 404).change('0.2')[0].op).toBe('set')
    expect(at(middle, 405).change('0.2')[0].op).toBe('addFrame')
  })

  it('protects lexical references when inserting endpoints under a shadowing declaration', () => {
    const source =
      'motion sample { let amount = 0.5; layer machine { @tween(duration: 800); body { opacity: ${amount} } state idle initial {} state active {} transition idle -> active when false { let amount = 0.8 } } }'
    const info = inspection(source)
    const start = { layers: {}, states: { machine: 'idle' } }
    const end = { layers: {}, states: { machine: 'active' } }
    const selected = [{ layer: 'machine', index: 0 }]
    const provenance = trackProvenance(info, start, end, selected, 'body', 'opacity')
    const track = {
      path: 'body/opacity',
      property: 'opacity',
      target: 'body',
      duration: 800,
      frames: [],
      explicit: [],
      toValue: '0.5',
    }
    const point = propertyAt(track, provenance, 400)
    expect(point.shadowed).toBe(true)
    const references = (text: string) =>
      variableReferences(info.fields, provenance.frameDestination!, text)
    expect(references('${"}" == amount}').has('amount')).toBe(true)
    expect(references('${"amount"}').size).toBe(0)
    expect(references('${math.fn(amount /* label */ : math.amount)}').size).toBe(0)
    expect(references('${math.fn(amount: amount)}').has('amount')).toBe(true)
    expect(references('${amount.member}').has('amount')).toBe(true)
    expect(references('${.5 * amount}').has('amount')).toBe(true)

    const fractional = trackProvenance(
      inspection(source.replace('${amount}', '${.5 * amount}')),
      start,
      end,
      selected,
      'body',
      'opacity',
    )
    expect(propertyAt(track, fractional, 400).toggle('0.25')).toEqual([])

    expect(references('${1} ${amount').has('amount')).toBe(true)
    expect(references("${'amount'}").size).toBe(0)
    expect(variableReferences(info.fields, provenance.frameDestination!, '${1}').size).toBe(0)
    expect(point.toggle('0.5')).toEqual([])
    expect([
      ...variableReferences(info.fields, provenance.frameDestination!, '${amount}').values(),
    ]).toEqual(['sample/layer/machine/transition/0/let/amount/value'])
    expect([
      ...variableReferences(info.fields, provenance.frameDestination!, '${amount-x}amount'),
    ]).toEqual([])
    expect([
      ...variableReferences(info.fields, provenance.frameDestination!, '${other}px amount'),
    ]).toEqual([])

    const safe = trackProvenance(
      inspection(source.replace('let amount = 0.8', 'let other = 0.8')),
      start,
      end,
      selected,
      'body',
      'opacity',
    )
    expect(
      propertyAt(track, safe, 400)
        .toggle('0.5')
        .map((edit) => 'value' in edit && edit.value),
    ).toEqual(['${amount}', '${amount}'])
  })

  it('maps variable initializers without rewriting CSS templates or adjacent scopes', () => {
    const source =
      'motion sample { let amount = 1; layer base { let factor = 0.5; body { opacity: ${amount * factor} } } }'
    const result = applyEdits(source, [
      { op: 'set', path: 'sample/let/amount/value', value: '0.8' },
      { op: 'set', path: 'sample/layer/base/let/factor/value', value: '0.25' },
    ])
    expect(result.source).toBe(
      source.replace('amount = 1', 'amount = 0.8').replace('factor = 0.5', 'factor = 0.25'),
    )
  })
})
