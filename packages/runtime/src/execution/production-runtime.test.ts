import { afterAll, expect, it, vi } from 'vite-plus/test'
import { testAppContext } from '../__test__/helpers/assembly.ts'

const media = vi.hoisted(() => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('LIVA_EDITOR_RUNTIME', false)
  vi.stubGlobal('matchMedia', () => query)
  return query
})

afterAll(() => vi.unstubAllGlobals())

it('rejects generated definitions missing the programs required for playback', async () => {
  const { selectedLayerProgram, selectedLetProgram, registerLayerProgram } =
    await import('../composition/compiled-layers.ts')
  const { definitionFacts } = await import('../model/targets.ts')
  const { evaluate, evaluateLocal } = await import('../evaluation/expression.ts')
  const binding = { name: 'width', initializer: { kind: 'number', value: 1 } } as const

  expect(selectedLetProgram([])).toEqual([])
  expect(() => selectedLetProgram([binding])).toThrow('Missing compiled Liva let program')
  expect(() => selectedLayerProgram({ name: 'base', targets: [] })).toThrow(
    'Missing compiled Liva layer program',
  )
  expect(() => definitionFacts({ name: 'base', layers: [] })).toThrow(
    'Missing compiled Liva definition facts',
  )
  expect(() => evaluate(binding.initializer, {})).toThrow('Missing generated Liva expression')
  registerLayerProgram(
    {
      schemaVersion: 3,
      definitions: [{ name: 'base', layers: [], letBindings: [binding] }],
    },
    [],
    [],
    [],
    [[2, 1]],
  )
  expect(evaluate(binding.initializer, {})).toBe(1)
  expect(() => evaluateLocal({ kind: 'reference', path: ['width'] }, {})).toThrow(
    'Unknown variable reference',
  )
})

it('omits candidate hooks while executing live playback and reactive evaluation', async () => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { MotionRuntime } = await import('./motion-runtime.ts')
  const { controllerFeature } = await import('../features/controller/index.ts')
  const { reactiveFeature } = await import('../features/reactive/index.ts')
  const { LetBindingGraph } = await import('../evaluation/let-bindings.ts')
  const { featureScope } = await import('./motion-features.ts')
  const { planReconciliation } = await import('./presentation-planner.ts')
  const { decodeBundle, prepareExternalDefinition } = await import('../model/definition.ts')
  const { resolveLayers } = await import('../composition/layers.ts')
  const browser = new BrowserExecutor(() => {})
  const context = testAppContext()
  const controllers = controllerFeature.setupApp(context).setupMotion({ browser })
  const reactive = reactiveFeature.setupApp(context).setupMotion({ browser })
  const graph = new LetBindingGraph([], () => {
    throw new Error('Unexpected candidate address lookup')
  })

  expect(graph.compatibleBindings(graph)).toEqual([])
  expect(controllerFeature.resolveCandidatePresentation).toBeUndefined()
  expect(controllerFeature.bindingAddresses).toBeUndefined()
  expect(controllers.onPreviewChanged).toBeUndefined()
  expect(reactiveFeature.evaluateCandidate).toBeUndefined()
  const scope = featureScope([])
  const evaluator = reactive.createEvaluation({ graph, scope })
  expect(evaluator.evaluateCandidate).toBeUndefined()
  expect(evaluator.evaluate({ input: 1 }, (values) => values.input)).toBe(1)
  evaluator.dispose()

  const {
    definitions: [definition],
  } = decodeBundle(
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
  expect(Object.isFrozen(definition.layers[0].targets[0].properties[0])).toBe(true)
  expect(prepareExternalDefinition(definition)).toBe(definition)
  expect(resolveLayers(definition, { input: 2 }).presentation.targets[0].properties[0].value).toBe(
    '0.5',
  )
  const manual = { name: 'manual', layers: [] }
  expect(prepareExternalDefinition(manual)).toBe(manual)
  const runtime = new MotionRuntime(
    browser,
    definition,
    { input: 2 },
    () => {},
    [controllerFeature, reactiveFeature],
    [reactive],
  )
  browser.attach(runtime.environment)
  const previewChanged = vi.fn<(enabled: boolean) => void>()
  browser.installHooks([{ onPreviewChanged: previewChanged }])
  browser.setPreviewMode(true)
  expect(previewChanged).not.toHaveBeenCalled()
  expect(runtime.evaluateCandidate(definition, (values) => values.input)).toBe(2)
  expect(runtime.layout).toEqual([])
  expect(browser.presentationLayers(browser.layerResolution, browser.layerResolution, {})).toEqual(
    [],
  )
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

it('keeps link input live when preview is requested in the production runtime', async () => {
  const { link } = await import('../features/link/link.ts')
  const { propertyController } = await import('../motion/controllers.ts')
  const call = link({ input: 10 })
  const controller = propertyController(call.value)

  controller.setPreview(true)
  call.prepareUpdate({ input: 20 }).commit()
  expect(call.value).toMatchObject({ value: 20 })
  expect(controller.render('translate', call.value)).toBeUndefined()
  call.dispose()
})
