import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  BrowserExecutor,
  MotionRuntime,
  decodeBundle,
  definitionRecords,
  evaluateBuiltinReference,
  evaluateLocal,
  evaluatedArguments,
  evaluateReactive,
  evaluateScalar,
  finite,
  loadGeneratedBundle,
  resolveComposition,
  resolveLayerTracks,
  type Definition,
  type Expression,
  type RuntimeDiagnostic,
} from '@liva-ui/runtime'
import {
  evaluate,
  standardFeatures,
  standardFeatureScope,
  withBuiltins,
} from '@liva-ui/runtime/internal'
import { installMotionFeatures } from '@liva-ui/runtime'
import { evaluateCandidate } from '@liva-ui/runtime/features/preview'
import { emitFeatures } from './features.ts'
import { compile } from '@liva-ui/compiler/internal'
import { emitLayerProgram } from './layer-program.ts'
import { staticTiming } from './static-timing.ts'

function loadProgram(json: string, tables: string) {
  const loaded: ReturnType<typeof loadGeneratedBundle>[] = []
  const globals = Object.fromEntries(
    standardFeatures.map((feature) => [`${feature.id}Feature`, feature]),
  )

  runInNewContext(`loadGeneratedBundle(json,${tables})`, {
    ...globals,
    json,
    loadGeneratedBundle: (...args: Parameters<typeof loadGeneratedBundle>) => {
      loaded.push(loadGeneratedBundle(...args))
    },
    evaluateLocal,
    evaluateBuiltinReference,
    evaluatedArguments,
    evaluateReactive,
    evaluateScalar,
    finite,
  })

  return loaded[0]
}

function mathPrograms(expression: string) {
  const { definitions, diagnostics } = compile(
    `motion calculate(x: number) { layer base { scale: \${${expression}} } }`,
    true,
  )

  expect(diagnostics).toEqual([])

  const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
  const json = JSON.stringify({ schemaVersion: 3, definitions })
  const bundle = loadProgram(json, tables)

  return [bundle.definitions[0], definitions[0]]
}

function renderScale(definition: Definition) {
  const selection = { layers: { base: true }, states: {} }
  const resolved = resolveComposition(definition, { x: 3 }, selection)

  return resolved.presentation.targets[0].properties[0].value
}

function sampleMotion(source: string, inputs: Record<string, unknown> = {}) {
  const { definitions, diagnostics } = compile(source, false)

  expect(diagnostics).toEqual([])

  const folded = staticTiming(definitions)
  const features = emitFeatures(definitions, folded)

  expect(features.imports).toContain('import { randomFeature } from "liva:runtime/features/random"')

  const { tables } = emitLayerProgram(definitions, folded)!
  const json = JSON.stringify({ schemaVersion: 3, definitions })
  const [definition] = loadProgram(json, tables).definitions
  const report = vi.fn<(diagnostic: RuntimeDiagnostic) => void>()
  const executor = new BrowserExecutor(report)
  const hooks = installMotionFeatures(executor, standardFeatures, (feature) =>
    feature.setupApp?.({ roots: new Map(), reconcile: () => {}, report }),
  )
  const runtime = new MotionRuntime(executor, definition, inputs, report, standardFeatures, hooks)

  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  executor.attach(runtime.environment)

  return { runtime, executor, report, preview: definitions[0] }
}

describe('generated playback program', () => {
  it('evaluates scoped declarations on generated state entry, dependency updates and rollback', () => {
    const { definitions, diagnostics } = compile(
      `motion walk(scale: number, jumping: boolean) {
      let baseHeight = 10
      layer step {
        let height = baseHeight * factor
        let factor = scale
        state grounded initial { scale: \${height} }
        state airborne {
          let jumpHeight = height / scale
          scale: \${jumpHeight}
          transition -> grounded when !jumping
        }
        transition grounded -> airborne when jumping
      }
    }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    const [definition] = loadProgram(json, tables).definitions
    const errors: unknown[] = []
    const report = (error: unknown) => errors.push(error)
    const executor = new BrowserExecutor(report)
    const runtime = new MotionRuntime(executor, definition, { scale: 2, jumping: false }, report)
    executor.attach(runtime.environment)
    const current = () => executor.layerResolution.presentation.targets[0].properties[0].value

    expect(current()).toBe('20')

    runtime.updateParameters({ scale: 0, jumping: true })

    expect(runtime.composition.states.step).toBe('grounded')
    expect(current()).toBe('20')
    expect(errors).toMatchObject([{ code: 'runtime.expression' }])

    runtime.updateParameters({ scale: 3, jumping: true })
    expect(current()).toBe('10')

    runtime.updateParameters({ scale: 4, jumping: false })
    expect(current()).toBe('40')

    runtime.dispose()
  })

  it('delivers the same aliased property event in generated and standalone motions', () => {
    const { definitions, diagnostics } = compile(
      `motion step {
        let done = (self.opacity.finished)
        layer phase {
          opacity: 1
          state moving initial {
            let alias = done
            on (alias) {
              event landed
              transition -> idle
            }
          }
          state idle {}
        }
      }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    const bundle = loadProgram(json, tables)

    for (const definition of [definitions[0], bundle.definitions[0]]) {
      const errors: unknown[] = []
      const report = (error: unknown) => errors.push(error)
      const executor = new BrowserExecutor(report)
      const runtime = new MotionRuntime(executor, definition, {}, report)
      const events: string[] = []
      runtime.onEvent = (name) => events.push(name)
      executor.attach(runtime.environment)

      const event = runtime.environment.values().done
      expect(event).toBeDefined()

      runtime.environment.notify({ event, time: 0, snapshots: new Map() })

      expect(runtime.composition.states.phase).toBe('idle')
      expect(events).toEqual(['landed'])
      expect(errors).toEqual([])

      runtime.dispose()
    }
  })

  describe('math in generated playback and editor previews', () => {
    it.each([
      ['math.abs(value: -x)', 3],
      ['math.min(a: x, b: 2)', 2],
      ['math.max(a: 1, b: x)', 3],
      ['math.clamp(value: x, min: 1, max: 2)', 2],
      ['math.clamp(value: x, min: 4, max: 4)', 4],
      ['math.clamp(value: x, min: 5, max: 2)', 5],
      ['math.floor(value: -1.2)', -2],
      ['math.ceil(value: -1.2)', -1],
      ['math.round(value: -1.5)', -1],
      ['math.sqrt(value: x * x)', 3],
      ['math.hypot(y: 4, x: x)', 5],
      ['math.sin(angle: math.pi / 2)', 1],
      ['math.cos(angle: math.pi)', -1],
      ['math.tan(angle: math.pi / 4)', Math.tan(Math.PI / 4)],
      ['math.atan2(x: x, y: x)', Math.PI / 4],
      ['math.atan2(y: x, x: -x)', (3 * Math.PI) / 4],
      ['math.atan2(y: -x, x: -x)', (-3 * Math.PI) / 4],
      ['math.atan2(y: -x, x: x)', -Math.PI / 4],
    ] as const)('renders %s', (expression, expected) => {
      for (const definition of mathPrograms(expression)) {
        expect(renderScale(definition)).toBe(String(expected))
      }
    })

    it('rejects non-finite intermediate results', () => {
      for (const definition of mathPrograms('math.sqrt(value: -x) == 1')) {
        expect(() => renderScale(definition)).toThrow('Expression result must be finite')
      }
    })
  })

  for (const mode of ['generated', 'standalone']) {
    it.each([
      ['let', 'motion keep { let link = hold(); layer base { translate := link } }'],
      ['parameter', 'motion keep(link: number) { layer base { translate := hold() } }'],
    ])(`keeps hold calls distinct from a %s named link in ${mode} playback`, (kind, source) => {
      const { definitions, diagnostics } = compile(source, false)

      expect(diagnostics).toEqual([])

      const json = JSON.stringify({ schemaVersion: 3, definitions })
      const bundle =
        mode === 'generated'
          ? loadProgram(json, emitLayerProgram(definitions, staticTiming(definitions))!.tables)
          : decodeBundle(json)
      const [binding] = bundle.definitions[0].letBindings!
      const inputs: Record<string, number> = kind === 'parameter' ? { link: 42 } : {}
      const values = mode === 'generated' ? inputs : withBuiltins(inputs, standardFeatureScope)

      const controller = evaluate(binding.initializer, values, (call, scope) => {
        const result = standardFeatureScope.reactive[call.function](evaluatedArguments(call, scope))

        if (
          typeof result !== 'object' ||
          !('dispose' in result) ||
          typeof result.dispose !== 'function'
        ) {
          throw new Error('Expected a controller')
        }

        try {
          return result.value
        } finally {
          result.dispose()
        }
      })

      expect(controller).toMatchObject({ value: { x: 0, y: 0, z: 0 }, attached: false })
    })
  }

  it('evaluates nested object literals in generated and standalone expressions', () => {
    const { definitions, diagnostics } = compile(
      `motion card(input: number) {
        let config = { property: "value", nested: { input, amount: input * 2 }, __proto__: true }
        let selected = config.property
        layer base { opacity: \${config.nested.amount} }
      }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })

    for (const generated of [false, true]) {
      const bundle = generated ? loadProgram(json, tables) : decodeBundle(json)
      const [config, selected] = bundle.definitions[0].letBindings!
      const inputs = { input: 3 }
      const record = evaluate(config.initializer, generated ? inputs : withBuiltins(inputs, {}))
      const values = { config: record }

      expect(record).toEqual({
        property: 'value',
        nested: { input: 3, amount: 6 },
        ['__proto__']: true,
      })
      expect(evaluate(selected.initializer, generated ? values : withBuiltins(values, {}))).toBe(
        'value',
      )
    }
  })

  it('reads nested object parameters in generated object properties and call arguments', () => {
    const { definitions, diagnostics } = compile(
      `motion card(options: { offset: { x: number }, enabled: boolean }) {
        let config = { distance: options.offset.x * 2, enabled: options.enabled }
        let timing = tween(duration: config.distance)
        layer base { opacity: 1 }
      }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    const [config, timing] = loadProgram(json, tables).definitions[0].letBindings!

    const record = evaluate(config.initializer, { options: { offset: { x: 3 }, enabled: true } })

    expect(record).toEqual({ distance: 6, enabled: true })
    expect(evaluate(timing.initializer, { config: record })).toMatchObject({ durationMs: 6 })
  })

  it('evaluates serialized event sources and optional guards from the release snapshot', () => {
    const { definitions, diagnostics } = compile(
      `motion card {
        let pointer = drag(target: self)
        layer base {
          on pointer.release {
            let dx = pointer.offset.x
            event moved when dx > 0
          }
        }
      }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    const [layer] = loadProgram(json, tables).definitions[0].layers
    const occurrence = layer.occurrences?.[0]
    const binding = occurrence?.letBindings?.[0]

    if (!occurrence?.when || !binding) {
      throw new Error('Expected a guarded notification with a local binding')
    }

    const release = {}

    expect(evaluate(occurrence.event, { pointer: { release } })).toBe(release)

    for (const x of [0, 1]) {
      const dx = evaluate(binding.initializer, { pointer: { offset: { x } } })

      expect(evaluate(occurrence.when, { [binding.name]: dx })).toBe(x > 0)
    }
  })

  describe('math.random', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    })

    it('preserves independent call sites, inclusive endpoints and shared reads in a preview', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(1 - Number.EPSILON)
        .mockReturnValueOnce(1 - Number.EPSILON)
        .mockReturnValueOnce(0)
      const { runtime, preview } = sampleMotion(`motion sample {
        let low = math.random()
        let high = math.random()
        let first = math.random(min: 8, max: 12)
        let second = math.random(min: 8, max: 12)
        let combined = first + first + second
        layer base { opacity: \${low + high} }
      }`)

      expect(runtime.environment.values()).toMatchObject({
        low: 0,
        high: 1,
        first: 12,
        second: 8,
        combined: 32,
      })
      expect(
        evaluateCandidate(runtime, standardFeatures, preview, (values) => values.combined),
      ).toBe(32)
      expect(draw).toHaveBeenCalledTimes(4)

      runtime.dispose()
    })

    it('draws independent inline samples on entry, including inside a short-circuit expression', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValue(1 - Number.EPSILON)
      const { runtime, executor } = sampleMotion(
        `motion sample(enabled: boolean) {
        let active = enabled && math.random() == 0
        layer base { translate: \${math.random() + math.random()}px }
      }`,
        { enabled: false },
      )

      expect(draw).toHaveBeenCalledTimes(3)
      expect(executor.layerResolution.presentation.targets[0].properties[0].value).toBe('2px')

      runtime.updateParameters({ enabled: true })

      expect(runtime.environment.values().active).toBe(true)
      expect(draw).toHaveBeenCalledTimes(3)

      runtime.dispose()
    })

    it('samples finite interior values even when subtracting the endpoints would overflow', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.25)
      const { runtime } = sampleMotion(
        `motion sample(limit: number) {
        let value = math.random(min: -limit, max: limit)
        layer base { opacity: 1 }
      }`,
        { limit: Number.MAX_VALUE },
      )

      // Normalized [-1, 1] samples differ by at most one 32-bit step from the source quantile.
      const normalized = Number(runtime.environment.values().value) / Number.MAX_VALUE

      expect(Math.abs(normalized + 0.5)).toBeLessThan(2 / (2 ** 32 - 1))

      runtime.dispose()
    })

    it('shares one sample across event and transition guards and draws again on the next release', () => {
      const draw = vi.spyOn(Math, 'random').mockReturnValue(0)
      const { runtime, report } = sampleMotion(`motion sample {
        let pointer = drag(target: self)
        let release = pointer.release
        layer step {
          state ready initial {}
          state jumping {}
          on release {
            let height = math.random()
            event stepTaken when height == 0 && math.random() == 0
            transition ready -> jumping when height == 0 && math.random() == 0
          }
        }
      }`)
      const notify = vi.fn<(name: string) => void>()
      runtime.onEvent = notify

      const release = () =>
        runtime.environment.notify({
          event: runtime.environment.values().release,
          time: performance.now(),
          snapshots: new Map(),
        })

      expect(draw).not.toHaveBeenCalled()

      release()

      expect(report).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledExactlyOnceWith('stepTaken')
      expect(runtime.composition.states.step).toBe('jumping')
      expect(draw).toHaveBeenCalledTimes(3)

      draw.mockReturnValue(1 - Number.EPSILON)
      release()

      expect(notify).toHaveBeenCalledTimes(1)
      expect(draw).toHaveBeenCalledTimes(6)

      runtime.dispose()
    })

    it('returns the minimum for equal and reversed bounds', () => {
      const { runtime } = sampleMotion(`motion sample {
        let equal = math.random(min: 3, max: 3)
        let reversed = math.random(min: 9, max: 2)
        layer base { opacity: 1 }
      }`)

      expect(runtime.environment.values()).toMatchObject({ equal: 3, reversed: 9 })

      runtime.dispose()
    })

    it('reuses the active state sample when inspecting an equivalent candidate', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValue(1 - Number.EPSILON)
      const { runtime, executor, preview } = sampleMotion(`motion sample {
        layer step {
          state airborne initial {
            let height = math.random(min: 8, max: 12)
            translate: 0 \${height}px
          }
        }
      }`)

      const candidate = evaluateCandidate(runtime, standardFeatures, preview, (values) =>
        resolveComposition(preview, values, runtime.composition),
      )

      expect(candidate.presentation.targets[0].properties[0].value).toBe(
        executor.layerResolution.presentation.targets[0].properties[0].value,
      )
      expect(draw).toHaveBeenCalledTimes(1)

      runtime.dispose()
    })

    it('discards a changed sample if the same update fails validation', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValue(1 - Number.EPSILON)
      const inputs = { bound: 10, divisor: 1 }
      const { runtime, report } = sampleMotion(
        `motion sample(bound: number, divisor: number) {
        let height = math.random(min: 8, max: bound)
        let result = height / divisor
        layer base { scale: \${result} }
      }`,
        inputs,
      )

      runtime.updateParameters({ bound: 20, divisor: 0 })

      expect(report).toHaveBeenCalledTimes(1)
      expect(runtime.environment.values().result).toBe(8)

      runtime.updateParameters(inputs)

      expect(draw).toHaveBeenCalledTimes(2)
      expect(runtime.environment.values().result).toBe(8)

      runtime.dispose()
    })

    it('keeps calls at the same relative offset in different timing decorators independent', () => {
      const draw = vi.spyOn(Math, 'random').mockReturnValue(0)
      const { runtime, executor } = sampleMotion(`motion sample {
        layer base {
          opacity: 1 @tween(duration: math.random(min: 100, max: 200))
          scale: 2 @tween(duration: math.random(min: 500, max: 600))
        }
      }`)

      expect(executor.layerResolution.presentation.targets[0].properties).toMatchObject([
        { name: 'opacity', timing: { durationMs: 100 } },
        { name: 'scale', timing: { durationMs: 500 } },
      ])
      expect(draw).toHaveBeenCalledTimes(2)

      runtime.dispose()
    })

    it('resamples only the reentered state in a preview and captures its old transition inputs', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValue(1 - Number.EPSILON)
      const { runtime, executor, preview } = sampleMotion(
        `motion cycle(reset: boolean) {
          layer phase {
            state idle initial {
              let size = math.random(min: 1, max: 2)
              scale: \${size}
              @tween(duration: size * 100)
              transition -> idle when reset
            }
          }
          layer other {
            state still initial { opacity: \${math.random()} }
          }
        }`,
        { reset: false },
      )
      const current = runtime.composition
      const selected = [{ layer: 'phase', index: 0 }]
      const { before, after } = evaluateCandidate(runtime, standardFeatures, preview, (values) => ({
        before: resolveComposition(preview, values, current),
        after: resolveComposition(preview, values, current, current, selected),
      }))

      expect(executor.layerResolution.presentation).toMatchObject(before.presentation)
      expect(after.presentation.targets[0].properties).toMatchObject([
        { name: 'scale', value: '2' },
        { name: 'opacity', value: '0' },
      ])
      expect(after.transitions.get('phase')?.transition.timing).toMatchObject({ durationMs: 100 })
      expect(draw).toHaveBeenCalledTimes(3)

      runtime.dispose()
    })

    it.each([
      [
        'layer',
        '',
        '@tween(duration: math.random(min: 1 / offset, max: 1000)) transition idle -> moving when go',
      ],
      [
        'property',
        'scale: 1',
        'transition idle -> moving when go { @tween(duration: math.random(min: 1 / offset, max: 1000)) opacity ~> {} }',
      ],
    ])(
      'skips a covered random duration on a %s in live and preview playback',
      (_, common, transition) => {
        const draw = vi.spyOn(Math, 'random')
        const { runtime, preview, report } = sampleMotion(
          `motion step(go: boolean, offset: number) {
          layer phase {
            state idle initial { opacity: 0 }
            state moving { opacity: 1 }
            ${common}
            ${transition}
          }
          layer overlay { opacity: 0.5 }
        }`,
          { go: false, offset: 0 },
        )
        const before = runtime.composition

        runtime.updateParameters({ go: true, offset: 0 })

        expect(report).not.toHaveBeenCalled()
        expect(runtime.composition.states.phase).toBe('moving')

        const after = evaluateCandidate(runtime, standardFeatures, preview, (values) =>
          resolveComposition(preview, values, runtime.composition, before, [
            { layer: 'phase', index: 0 },
          ]),
        )

        expect(after.transitions.has('phase')).toBe(false)
        expect(draw).not.toHaveBeenCalled()

        runtime.dispose()
      },
    )

    it('keeps a sampled target timing without exposing a covered target in preview', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0)
      const { runtime, preview, report } = sampleMotion(
        `motion step(go: boolean, wait: number) {
          layer phase {
            state idle initial { scale: 1; opacity: 0; body { opacity: 0 } }
            state moving { scale: 2; opacity: 1; body { opacity: 1 } }
            transition idle -> moving when go {
              @tween(duration: wait) self { opacity ~> {} }
              @tween(duration: math.random(min: 100, max: 200)) body { opacity ~> {} }
            }
          }
          layer overlay { opacity: 0.5 }
        }`,
        { go: false, wait: -1 },
      )
      const before = runtime.composition

      runtime.updateParameters({ go: true, wait: -1 })

      expect(report).not.toHaveBeenCalled()
      expect(runtime.composition.states.phase).toBe('moving')

      const candidate = evaluateCandidate(runtime, standardFeatures, preview, (values) => {
        const previous = resolveComposition(preview, values, before)
        const after = resolveComposition(preview, values, runtime.composition, before, [
          { layer: 'phase', index: 0 },
        ])
        const tracks = resolveLayerTracks(
          previous,
          after,
          values,
          () => '0',
          () => {},
        )

        return { targets: after.transitions.get('phase')?.transition.targets, tracks }
      })

      expect(candidate.targets).toMatchObject([{ name: 'body' }])
      expect(candidate.tracks).toMatchObject([
        { target: 'body', property: 'opacity', timing: { durationMs: 100 } },
      ])

      runtime.dispose()
    })

    it('preserves the layout timing source of a reentered preview state', () => {
      const { runtime, preview } = sampleMotion(
        `motion cycle(reset: boolean) {
          layer phase {
            state idle initial {
              let duration = math.random(min: 100, max: 200)
              $layout: position
              @tween(duration: duration)
              transition -> idle when reset
            }
          }
        }`,
        { reset: false },
      )
      const current = runtime.composition

      const after = evaluateCandidate(runtime, standardFeatures, preview, (values) =>
        resolveComposition(preview, values, current, current, [{ layer: 'phase', index: 0 }]),
      )

      expect(after.layout?.[0].timingSource).toMatchObject({ layer: 'phase', transition: 0 })

      runtime.dispose()
    })

    it('ignores the hidden timing of a reentered preview state', () => {
      const { runtime, preview } = sampleMotion(
        `motion cycle(reset: boolean, divisor: number) {
          layer phase {
            state idle initial {
              let size = math.random(min: 1, max: 2)
              scale: \${size}
              @tween(duration: size / divisor)
              transition -> idle when reset
            }
          }
          layer overlay { scale: 3 }
        }`,
        { reset: false, divisor: 0 },
      )
      const current = runtime.composition

      const after = evaluateCandidate(runtime, standardFeatures, preview, (values) =>
        resolveComposition(preview, values, current, current, [{ layer: 'phase', index: 0 }]),
      )

      expect(after.transitions.has('phase')).toBe(false)
      expect(after.presentation.targets[0].properties[0].value).toBe('3')

      runtime.dispose()
    })

    it('redraws on an explicit self-transition and keeps that sample on later updates', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValue(1 - Number.EPSILON)
      const { runtime, executor, report } = sampleMotion(
        `motion cycle(reset: boolean) {
        layer phase {
          state idle initial {
            scale: \${math.random(min: 1, max: 2)}
            transition -> idle when reset
          }
        }
      }`,
        { reset: false },
      )
      const value = () => executor.layerResolution.presentation.targets[0].properties[0].value

      expect(value()).toBe('1')

      for (const reset of [true, false, false]) {
        runtime.updateParameters({ reset })

        expect(value()).toBe('2')
        expect(draw).toHaveBeenCalledTimes(2)
      }

      expect(report).not.toHaveBeenCalled()

      runtime.dispose()
    })

    it('evaluates an inline controller with the sample from its enclosing state', () => {
      const draw = vi.spyOn(Math, 'random').mockReturnValue(0)
      const { runtime, report } = sampleMotion(`motion sample {
        layer phase {
          state idle initial { width := link(input: math.random()) }
        }
      }`)

      expect(draw).toHaveBeenCalledTimes(1)

      runtime.updateParameters({})

      expect(report).not.toHaveBeenCalled()
      expect(draw).toHaveBeenCalledTimes(1)

      runtime.dispose()
    })

    it('draws on state entry and bound changes, preserving samples across scale changes', () => {
      const draw = vi
        .spyOn(Math, 'random')
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(1 - Number.EPSILON)
        .mockReturnValueOnce(0)
      const inputs = { jump: true, scale: 1, bound: 12 }
      const { runtime, executor, report } = sampleMotion(
        `motion walk(jump: boolean, scale: number, bound: number) {
        layer step {
          state grounded initial {}
          state airborne {
            let height = math.random(min: 8, max: bound)
            let adjusted = height * scale
            translate: 0 \${adjusted}px
          }
          transition grounded -> airborne when jump
          transition airborne -> grounded when !jump
        }
      }`,
        inputs,
      )
      const position = () => executor.layerResolution.presentation.targets[0].properties[0].value

      expect(position()).toBe('0 8px')

      runtime.updateParameters({ ...inputs, scale: 2 })

      expect(position()).toBe('0 16px')
      expect(draw).toHaveBeenCalledTimes(1)

      runtime.updateParameters({ ...inputs, bound: 20 })

      expect(position()).toBe('0 20px')

      runtime.updateParameters({ ...inputs, bound: 20, jump: false })
      runtime.updateParameters({ ...inputs, bound: 20 })

      expect(report).not.toHaveBeenCalled()
      expect(position()).toBe('0 8px')
      expect(draw).toHaveBeenCalledTimes(3)

      runtime.dispose()
    })
  })

  it('omits a program when there are no definitions', () => {
    expect(emitLayerProgram([], new Map())).toBeUndefined()
  })

  it('loads declaration, expression and let records into a frozen bundle', () => {
    const authored = `motion fade(enabled: boolean, duration: number) {
      let ready = timer.elapsed
      let timer = timeout(duration: 10)
      @tween(duration: duration, easing: linear)
      layer base {
        $layout: position
        opacity: 1
      }
      layer active {
        state off initial { opacity: 0 }
        state on { opacity: 1 }
        on ready { transition off -> on when enabled }
      }
    }`
    const { definitions, diagnostics } = compile(authored, false)
    expect(diagnostics).toEqual([])
    const folded = staticTiming(definitions)
    const emitted = emitLayerProgram(definitions, folded)!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    decodeBundle(json)
    const bundle = loadProgram(json, emitted.tables)
    const records = definitionRecords(bundle.definitions)
    expect(records).toContain(bundle.definitions[0].layers[1].states![1])
    expect(emitted.tables).toContain('evaluateLocal')
    expect(emitted.tables).toContain('evaluateReactive')
    expect(emitted.tables).toContain('evaluateBuiltinReference')
    expect(emitted.tables).toContain('tweenFeature.scope()')
    expect(Object.isFrozen(records.at(-1))).toBe(true)
  })

  it('omits evaluator bodies below folded timing expressions', () => {
    const { definitions, diagnostics } = compile(
      `motion fade {
      @tween(duration: 20 * 5, easing: linear)
      layer base { opacity: 1 }
    }`,
      false,
    )
    expect(diagnostics).toEqual([])
    const program = emitLayerProgram(definitions, staticTiming(definitions))!
    expect(program.tables).toContain('"durationMs":100')
    expect(program.tables).not.toMatch(
      /tweenFeature|Number\(evaluateScalar|evaluateBuiltinReference/,
    )
  })

  it('keeps live and folded timing siblings aligned across definitions', () => {
    const { definitions, diagnostics } = compile(
      `motion first(input: number) {
      @tween(duration: 20 * 5, easing: linear)
      layer fixed { opacity: 1 }
      @tween(duration: input + 2)
      layer live { scale: 2 }
    }
    motion second(input: number) {
      @tween(duration: input + 3)
      layer live { opacity: 1 }
      @tween(duration: 30 * 5, easing: linear)
      layer fixed { scale: 2 }
    }`,
      false,
    )

    expect(diagnostics).toEqual([])

    const { tables } = emitLayerProgram(definitions, staticTiming(definitions))!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    const bundle = loadProgram(json, tables)

    const durations = bundle.definitions.map(({ layers }) =>
      layers.map(({ timingExpression }) => evaluate(timingExpression!, { input: 10 })),
    )

    expect(durations).toMatchObject([
      [{ durationMs: 100 }, { durationMs: 12 }],
      [{ durationMs: 13 }, { durationMs: 150 }],
    ])
    expect(tables).not.toMatch(/evaluateBuiltinReference|\*Number/)
  })

  it('emits live operators without folding motion inputs', () => {
    const left = { kind: 'reference', path: ['input'] } as const
    const right = { kind: 'number', value: 2 } as const
    const binary = [
      '&&',
      '||',
      '==',
      '===',
      '!=',
      '!==',
      '<',
      '<=',
      '>',
      '>=',
      '+',
      '-',
      '*',
      '/',
      '%',
    ]
    const expressions: Expression[] = [
      ...binary.map((operator): Expression => ({ kind: 'binary', operator, left, right })),
      ...['+', '-'].map((operator): Expression => ({ kind: 'unary', operator, operand: left })),
    ]
    const definition: Definition = {
      name: 'operators',
      parameters: [{ name: 'input', type: 'number' }],
      letBindings: expressions.map((initializer, index) => ({
        name: `value${index}`,
        initializer,
      })),
      layers: [],
    }
    const program = emitLayerProgram([definition], new Map())!.tables
    expect(program).toContain('finite(-evaluateScalar')
    expect(program).toContain('finite(+evaluateScalar')
    expect(program).toContain('!==evaluateScalar')
    expect(program).toContain('&&evaluateScalar')
    expect(program).toContain('%Number')
    expect(() =>
      emitLayerProgram(
        [
          {
            ...definition,
            letBindings: [
              { name: 'unsupported', initializer: { kind: 'binary', operator: '**', left, right } },
            ],
          },
        ],
        new Map(),
      ),
    ).toThrow('Unsupported generated expression operator: **')
  })

  it('folds signed constant timing and retains timings that depend on local names', () => {
    const { definitions, diagnostics } = compile(
      `motion signed(input: number) {
      @tween(duration: -(-120))
      layer fixed { opacity: 1 }
      @tween(duration: input * 2)
      layer dynamic { scale: 1 }
      @tween(duration: 2 * input)
      layer dynamicRight { scale: 2 }
    }`,
      false,
    )
    expect(diagnostics).toEqual([])
    const folded = staticTiming(definitions)
    expect(folded.get(definitions[0].layers[0].timingExpression!)).toMatchObject({
      durationMs: 120,
    })
    expect(folded.has(definitions[0].layers[1].timingExpression!)).toBe(false)
    expect(folded.has(definitions[0].layers[2].timingExpression!)).toBe(false)
    const nonTiming: Definition = {
      name: 'nonTiming',
      layers: [{ name: 'base', timingExpression: { kind: 'number', value: 42 }, targets: [] }],
    }
    expect(staticTiming([nonTiming]).size).toBe(0)
  })
})
