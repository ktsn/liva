import { afterAll, expect, it, vi } from 'vite-plus/test'
import type { CallExpression, DefinitionBundle } from '../model/definition.ts'

const media = vi.hoisted(() => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  return query
})

afterAll(() => vi.unstubAllGlobals())

it('rejects incomplete generated playback tables before returning a bundle', async () => {
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const { prepareLayerProgram } = await import('../composition/prepare-layer-program.ts')
  const source: DefinitionBundle = {
    schemaVersion: 3,
    definitions: [
      {
        name: 'live',
        layers: [{ name: 'base', targets: [] }],
        letBindings: [{ name: 'width', initializer: { kind: 'number', value: 1 } }],
      },
    ],
  }
  const [layers, bindings, facts] = prepareLayerProgram(source.definitions)
  const json = JSON.stringify(source)

  expect(() => loadGeneratedBundle(json, layers, bindings, [])).toThrow(
    'Missing compiled Liva definition facts',
  )
  expect(() => loadGeneratedBundle(json, [], bindings, facts)).toThrow(
    'Missing compiled Liva layer program',
  )
  expect(() => loadGeneratedBundle(json, layers, [], facts)).toThrow(
    'Missing compiled Liva let program',
  )
  expect(() => loadGeneratedBundle(json, layers, bindings, facts)).toThrow(
    'Missing generated Liva expression',
  )
  expect(() => loadGeneratedBundle(json, layers, bindings, facts, [[999, 1]])).toThrow(
    'Invalid compiled Liva record address: 999',
  )
  expect(() => loadGeneratedBundle(json, layers, [[1, []]], facts)).toThrow(
    'Invalid compiled Liva let program',
  )
})

it('retires the exact nested calls evaluated by a generated transient scope', async () => {
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const { definitionRecordAddresses, prepareLayerProgram } =
    await import('../composition/prepare-layer-program.ts')
  const { LetBindingGraph, evaluateLocals } = await import('../evaluation/let-bindings.ts')
  const { evaluateReactive } = await import('../evaluation/expression.ts')
  const inner: CallExpression = { kind: 'call', function: 'source', arguments: [] }
  const outer: CallExpression = {
    kind: 'call',
    function: 'observe',
    arguments: [{ name: 'input', value: inner }],
  }
  const definitions = [
    {
      name: 'live',
      layers: [],
      enter: { letBindings: [{ name: 'value', initializer: outer }], targets: [] },
    },
  ]
  const records = definitionRecordAddresses(definitions)
  const [layers, bindings, facts] = prepareLayerProgram(definitions, records)
  const json = JSON.stringify({ schemaVersion: 3, definitions })

  expect(() => loadGeneratedBundle(json, layers, [], facts)).toThrow(
    'Missing compiled Liva let program',
  )

  const bundle = loadGeneratedBundle(
    json,
    layers,
    bindings,
    facts,
    [],
    [[evaluateReactive, [records.get(inner)!, records.get(outer)!]]],
  )
  const invoked: CallExpression[] = []
  const retired: CallExpression[] = []
  const graph = new LetBindingGraph([])

  graph.evaluate(
    {},
    {
      invokeAt: (call) => invoked.push(call),
      retire: (call) => retired.push(call),
    },
    (values) => evaluateLocals(values, bundle.definitions[0].enter!.letBindings, true),
  )

  expect(invoked.map((call) => call.function)).toEqual(['source', 'observe'])
  expect(retired).toHaveLength(invoked.length)
  for (const call of invoked) {
    expect(retired).toContain(call)
  }
})

it('keeps folded values and evaluator implementations with their own generated bundle', async () => {
  const { isCssProperty, loadGeneratedBundle } = await import('../model/definition.ts')
  const { definitionRecords } = await import('../composition/compiled-layers.ts')
  const { prepareLayerProgram } = await import('../composition/prepare-layer-program.ts')
  const { evaluate, evaluateBuiltinReference, renderProperty, renderTiming } =
    await import('../evaluation/expression.ts')
  const timingExpression = { kind: 'reference', path: ['timing'] } as const
  const easingExpression = { kind: 'reference', path: ['easing'] } as const
  const initializer = { kind: 'number', value: 1 } as const
  const source: DefinitionBundle = {
    schemaVersion: 3,
    definitions: [
      {
        name: 'base',
        layers: [
          {
            name: 'base',
            timingExpression,
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'opacity',
                    value: {
                      kind: 'keyframes',
                      frames: [
                        {
                          offset: 1,
                          value: { kind: 'literal', value: '1' },
                          easingExpression,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
        letBindings: [{ name: 'width', initializer }],
      },
    ],
  }
  const records = definitionRecords(source.definitions)
  const tables = prepareLayerProgram(source.definitions)
  const json = JSON.stringify(source)

  const load = (durationMs: number, width: number, css: string) =>
    loadGeneratedBundle(
      json,
      ...tables,
      [
        [records.indexOf(timingExpression), { kind: 'tween', durationMs, easing: 'linear' }],
        [records.indexOf(initializer), width],
      ],
      [
        [
          (node) => evaluateBuiltinReference(node, { kind: 'easing', css }),
          [records.indexOf(easingExpression)],
        ],
      ],
    )
  const first = load(20, 1, 'linear')
  const second = load(60, 2, 'ease')

  for (const [bundle, durationMs, width, easing] of [
    [first, 20, 1, 'linear'],
    [second, 60, 2, 'ease'],
  ] as const) {
    const [definition] = bundle.definitions
    const [layer] = definition.layers

    expect(Object.isFrozen(evaluate(layer.timingExpression!, {}))).toBe(true)
    expect(evaluate(definition.letBindings![0].initializer, {})).toBe(width)
    expect(renderProperty(layer.targets[0].properties.filter(isCssProperty)[0], {})).toMatchObject({
      value: '1',
      keyframes: [{ offset: 1, value: '1', easing }],
    })
    expect(renderTiming(layer, {})).toEqual({ kind: 'tween', durationMs, easing: 'linear' })
    expect(JSON.stringify(bundle)).toBe(json)
  }
})

it('evaluates generated local references and normalizes rendered frames', async () => {
  const { normalizeFrames } = await import('../composition/resolve.ts')
  const { evaluate, evaluateLocal } = await import('../evaluation/expression.ts')

  expect(() => evaluate({ kind: 'number', value: 1 }, {})).toThrow(
    'Missing generated Liva expression',
  )
  expect(
    normalizeFrames(
      '0',
      '1',
      [{ offset: 1, value: '1' }],
      {
        kind: 'tween',
        durationMs: 20,
        easing: 'linear',
      },
      false,
    ),
  ).toEqual([
    { offset: 0, value: '0', easing: 'linear' },
    { offset: 1, value: '1', easing: 'linear' },
  ])
  expect(evaluateLocal({ kind: 'reference', path: ['width'] }, { width: 42 })).toBe(42)
  expect(() => evaluateLocal({ kind: 'reference', path: ['width'] }, {})).toThrow(
    'Unknown variable reference',
  )
})

it.each([
  ['generated', 'standalone'],
  ['standalone', 'generated'],
] as const)('keeps %s playback isolated from %s playback', async (first, second) => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { MotionRuntime } = await import('./motion-runtime.ts')
  const { decodeBundle, loadGeneratedBundle } = await import('../model/definition.ts')
  const { definitionRecords } = await import('../composition/compiled-layers.ts')
  const { prepareLayerProgram } = await import('../composition/prepare-layer-program.ts')
  const { evaluate } = await import('../evaluation/expression.ts')
  const initializer = { kind: 'reference', path: ['answer'] } as const
  const definitions = [
    { name: 'values', layers: [], letBindings: [{ name: 'result', initializer }] },
  ]
  const json = JSON.stringify({ schemaVersion: 3, definitions })
  const runtime = new Map<string, InstanceType<typeof MotionRuntime>>()

  try {
    for (const mode of [first, second]) {
      const {
        definitions: [definition],
      } =
        mode === 'generated'
          ? loadGeneratedBundle(json, ...prepareLayerProgram(definitions), [
              [definitionRecords(definitions).indexOf(initializer), 7],
            ])
          : decodeBundle(json)
      const executor = new BrowserExecutor(() => {})
      const instance = new MotionRuntime(executor, definition, {}, () => {}, [
        { id: 'answer', scope: () => ({ constants: { answer: 3 } }) },
      ])
      executor.attach(instance.environment)
      runtime.set(mode, instance)
    }

    const generated = runtime.get('generated')!.environment.values()
    const standalone = runtime.get('standalone')!.environment.values()

    expect(generated.result).toBe(7)
    expect(standalone.result).toBe(3)
    expect(evaluate(initializer, standalone)).toBe(3)
    expect(() => evaluate(initializer, generated)).toThrow('Missing generated Liva expression')
  } finally {
    for (const instance of runtime.values()) {
      instance.dispose()
    }
  }
})

it('reconciles live playback when reduced motion is enabled', async () => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { ResolvedMotionRuntime } = await import('./motion-runtime.ts')
  const { planReconciliation } = await import('./presentation-planner.ts')
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const { prepareLayerProgram } = await import('../composition/prepare-layer-program.ts')
  const browser = new BrowserExecutor(() => {})
  const source: DefinitionBundle = {
    schemaVersion: 3,
    definitions: [
      {
        name: 'live',
        parameters: [{ name: 'input', type: 'number' }],
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'self',
                properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.5' } }],
              },
            ],
          },
        ],
      },
    ],
  }
  const bundle = loadGeneratedBundle(
    JSON.stringify(source),
    ...prepareLayerProgram(source.definitions),
  )
  const [definition] = bundle.definitions

  expect(Object.isFrozen(definition.layers[0].targets[0].properties[0])).toBe(true)
  const runtime = new ResolvedMotionRuntime(browser, definition, { input: 2 }, () => {})
  browser.attach(runtime.environment)

  browser.applyPlan(planReconciliation(browser.layerResolution, []))
  const applyPlan = vi.spyOn(browser, 'applyPlan')
  media.matches = true
  media.dispatchEvent(new Event('change'))
  expect(applyPlan).toHaveBeenCalledWith(
    expect.objectContaining({ resetMotion: true, mode: 'live' }),
  )
  runtime.dispose()
  media.matches = false
})

it('disposes a prepared feature when a later feature fails during installation', async () => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { installPreparedMotionFeatures } = await import('./motion-features.ts')
  const browser = new BrowserExecutor(() => {})
  const failure = new Error('Motion setup failed')
  const dispose = vi.fn<() => void>()
  const first = { id: 'first' }
  const second = { id: 'second' }

  try {
    expect(() =>
      installPreparedMotionFeatures(browser, [first, second], (feature) => ({
        setupMotion() {
          if (feature === second) {
            throw failure
          }

          return { dispose }
        },
      })),
    ).toThrow(failure)
    expect(dispose).not.toHaveBeenCalled()
  } finally {
    browser.dispose()
  }

  expect(dispose).toHaveBeenCalledTimes(1)
})

it('validates easing, timing and the final frame in standalone playback', async () => {
  const { withBuiltins } = await import('../evaluation/interpreter.ts')
  const { renderProperty, renderTiming } = await import('../evaluation/expression.ts')
  const value = { kind: 'literal', value: '1' } as const
  const easing = { kind: 'reference', path: ['curve'] } as const
  const property = {
    name: 'opacity',
    value: {
      kind: 'keyframes',
      frames: [{ value, offset: 1, easingExpression: easing }],
    },
  } as const
  const timing = { timingExpression: { kind: 'reference', path: ['timing'] } } as const

  expect(
    renderProperty(property, withBuiltins({ curve: { kind: 'easing', css: 'linear' } }, {})),
  ).toMatchObject({
    value: '1',
    keyframes: [{ offset: 1, value: '1', easing: 'linear' }],
  })
  expect(() => renderProperty(property, withBuiltins({ curve: 'linear' }, {}))).toThrow(
    'Expected easing value',
  )
  expect(
    renderTiming(
      timing,
      withBuiltins({ timing: { kind: 'tween', durationMs: 20, easing: 'linear' } }, {}),
    ),
  ).toEqual({ kind: 'tween', durationMs: 20, easing: 'linear' })
  expect(() => renderTiming(timing, withBuiltins({ timing: true }, {}))).toThrow(
    'Expected timing value',
  )
})

it('prepares binding facts and a controller-free fallback for external definitions', async () => {
  const { decodeBundle } = await import('../model/definition.ts')
  const { definitionFacts } = await import('../model/targets.ts')
  const { selectedLayerProgram } = await import('../composition/compiled-layers.ts')
  const property = {
    name: 'translate',
    value: {
      kind: 'binding',
      expression: {
        kind: 'call',
        function: 'link',
        arguments: [{ name: 'input', value: { kind: 'number', value: 0 } }],
      },
    },
  }
  const bundle = decodeBundle(
    JSON.stringify({
      schemaVersion: 3,
      definitions: [
        {
          name: 'follow',
          layers: [{ name: 'active', targets: [{ name: 'self', properties: [property] }] }],
        },
      ],
    }),
  )
  const [definition] = bundle.definitions
  const [layer] = definition.layers

  expect(definitionFacts(definition).controllers).toEqual([{ target: 'self', property }])
  expect(selectedLayerProgram(layer).normal).toEqual([['self', [[property, undefined, 0]]]])
  expect(selectedLayerProgram(layer).fallback).toEqual([['self', []]])
})
