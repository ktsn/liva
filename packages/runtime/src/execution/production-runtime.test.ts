import { afterAll, expect, it, vi } from 'vite-plus/test'

const media = vi.hoisted(() => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  return query
})

afterAll(() => vi.unstubAllGlobals())

it('rejects generated definitions missing their registered playback tables', async () => {
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const { normalizeFrames } = await import('../composition/resolve.ts')
  const { evaluate, evaluateBuiltinReference, evaluateLocal, renderProperty, renderTiming } =
    await import('../evaluation/expression.ts')
  const { definitionFacts } = await import('../model/targets.ts')
  const { registerLayerProgram, selectedLayerProgram } =
    await import('../composition/compiled-layers.ts')
  const timingExpression = { kind: 'reference', path: ['timing'] } as const
  const easingExpression = { kind: 'reference', path: ['linear'] } as const
  const binding = { name: 'width', initializer: { kind: 'number', value: 1 } } as const
  const {
    definitions: [definition],
  } = loadGeneratedBundle(
    '{"schemaVersion":3,"definitions":[{"name":"live","layers":[{"name":"base","targets":[]}]}]}',
  )

  expect(() => definitionFacts(definition)).toThrow('Missing compiled Liva definition facts')
  expect(() => selectedLayerProgram(definition.layers[0])).toThrow(
    'Missing compiled Liva layer program',
  )
  expect(() => evaluate(binding.initializer, {})).toThrow('Missing generated Liva expression')
  registerLayerProgram(
    {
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
          letBindings: [binding],
        },
      ],
    },
    [],
    [],
    [],
    [
      [2, { kind: 'tween', durationMs: 20, easing: 'linear' }],
      [10, 1],
    ],
    [[(node) => evaluateBuiltinReference(node, { kind: 'easing', css: 'linear' }), [8]]],
  )
  expect(Object.isFrozen(evaluate(timingExpression, {}))).toBe(true)
  expect(evaluate(binding.initializer, {})).toBe(1)
  expect(
    renderProperty(
      {
        name: 'opacity',
        value: {
          kind: 'keyframes',
          frames: [{ offset: 1, value: { kind: 'literal', value: '1' }, easingExpression }],
        },
      },
      {},
    ),
  ).toMatchObject({ value: '1', keyframes: [{ offset: 1, value: '1', easing: 'linear' }] })
  expect(renderTiming({ timingExpression }, {})).toEqual({
    kind: 'tween',
    durationMs: 20,
    easing: 'linear',
  })
  expect(
    normalizeFrames('0', '1', [{ offset: 1, value: '1' }], {
      kind: 'tween',
      durationMs: 20,
      easing: 'linear',
    }),
  ).toEqual([
    { offset: 0, value: '0', easing: 'linear' },
    { offset: 1, value: '1', easing: 'linear' },
  ])
  expect(evaluateLocal({ kind: 'reference', path: ['width'] }, { width: 42 })).toBe(42)
  expect(() => evaluateLocal({ kind: 'reference', path: ['width'] }, {})).toThrow(
    'Unknown variable reference',
  )
})

it('reconciles live playback when reduced motion is enabled', async () => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { ResolvedMotionRuntime } = await import('./motion-runtime.ts')
  const { planReconciliation } = await import('./presentation-planner.ts')
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const { registerLayerProgram } = await import('../composition/compiled-layers.ts')
  const { prepareLayerProgram } = await import('../composition/prepare-layer-program.ts')
  const browser = new BrowserExecutor(() => {})
  const bundle = loadGeneratedBundle(
    JSON.stringify({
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
    }),
  )
  const [definition] = bundle.definitions
  registerLayerProgram(bundle, ...prepareLayerProgram(bundle.definitions))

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
          if (feature === second) throw failure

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

it('validates easing, timing and the final frame in external JSON playback', async () => {
  const { decodeBundle } = await import('../model/definition.ts')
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

  decodeBundle('{"schemaVersion":3,"definitions":[]}')
  expect(renderProperty(property, { curve: { kind: 'easing', css: 'linear' } })).toMatchObject({
    value: '1',
    keyframes: [{ offset: 1, value: '1', easing: 'linear' }],
  })
  expect(() => renderProperty(property, { curve: 'linear' })).toThrow('Expected easing value')
  expect(
    renderTiming(timing, { timing: { kind: 'tween', durationMs: 20, easing: 'linear' } }),
  ).toEqual({ kind: 'tween', durationMs: 20, easing: 'linear' })
  expect(() => renderTiming(timing, { timing: true })).toThrow('Expected timing value')
})

it('prepares binding facts and a controller-free fallback for external definitions', async () => {
  const { decodeBundle, prepareExternalDefinition } = await import('../model/definition.ts')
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

  expect(prepareExternalDefinition(definition)).toBe(definition)
  expect(definitionFacts(definition).controllers).toEqual([{ target: 'self', property }])
  expect(selectedLayerProgram(layer).normal).toEqual([['self', [[property, undefined, 0]]]])
  expect(selectedLayerProgram(layer).fallback).toEqual([['self', []]])
})
