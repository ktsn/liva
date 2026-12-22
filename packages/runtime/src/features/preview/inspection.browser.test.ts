import { PreviewExecution } from './preview-execution.ts'
import { createBrowserRuntimeHarness } from '../../__test__/helpers/browser-runtime.ts'
import selfFixture from '../../../../../fixtures/self-target.json'
import fixture from '../../../../../fixtures/toggle.json'
import {
  definitionRecordAddresses,
  prepareLayerProgram,
} from '../../composition/prepare-layer-program.ts'
import { evaluateLocal } from '../../evaluation/expression.ts'
import {
  loadGeneratedBundle,
  decodeBundle,
  type Definition as PropertyIRDefinition,
} from '../../model/definition.ts'
import type { RuntimeDiagnostic } from '../../execution/execution-contracts.ts'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  assembleRuntime,
  nativeEffects,
  testAppContext,
  type RuntimeAssembly,
} from '../../__test__/helpers/assembly.ts'
import type { Declaration, Definition } from '../../model/definition.ts'
import { PresenceOperation } from '../presence/presence-operation.ts'
import { BrowserExecutor } from '../../execution/browser-executor.ts'
import { MotionRuntime } from '../../execution/motion-runtime.ts'
import { installMotionFeatures } from '../../execution/motion-features.ts'
import { createPreviewFeature } from './index.ts'
import { standardFeatures } from '../../standard-features.ts'

const timing = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
const source: Definition = {
  name: 'scoped-preview',
  layers: [
    {
      name: 'base',
      timing,
      targets: [
        {
          name: 'body',
          properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.2' } }],
        },
      ],
    },
    {
      name: 'active',
      when: { kind: 'boolean', value: false },
      timing,
      targets: [
        { name: 'body', properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }] },
      ],
    },
  ],
  leave: {
    timing,
    targets: [
      {
        name: 'body',
        properties: [
          {
            name: 'opacity',
            keyframes: [
              { offset: 0, value: { kind: 'literal', value: '0.2' } },
              { offset: 1, value: { kind: 'literal', value: '0' } },
            ],
          },
        ],
      },
    ],
  },
}
const from = { layers: { base: true, active: false }, states: {} }
const to = { layers: { base: true, active: true }, states: {} }
const registrations: { assembly: RuntimeAssembly; element: HTMLElement }[] = []

function setup(definition = source, inputs: Record<string, unknown> = {}) {
  const element = document.createElement('div')
  const errors: RuntimeDiagnostic[] = []
  const assembly = assembleRuntime(definition, inputs, (diagnostic) => errors.push(diagnostic))

  document.body.append(element)
  assembly.executor.bind([['body', element]])
  registrations.push({ assembly, element })

  return { ...assembly, element, errors }
}

afterEach(() => {
  for (const { assembly, element } of registrations.splice(0)) {
    assembly.runtime.dispose()
    element.remove()
  }
})

const local = (name: string, value: number) => ({
  name,
  initializer: { kind: 'number' as const, value },
})
const variable = (name: string) => ({
  kind: 'template' as const,
  parts: [{ kind: 'reference' as const, path: [name] }],
})
const state = (name: string, value: number) => ({
  name,
  letBindings: [local(name, value)],
  targets: [{ name: 'body', properties: [{ name: 'opacity', value: variable(name) }] }],
})

function coveredTransition(properties: readonly Declaration[], advance: boolean): Definition {
  return {
    name: 'covered',
    layers: [
      {
        name: 'step',
        initialState: 'rest',
        targets: [{ name: 'body', properties }],
        states: [state('rest', 0.2), state('moving', 0.8)],
        transitions: [
          {
            from: 'rest',
            to: 'moving',
            when: { kind: 'boolean', value: advance },
            transition: {
              timing: properties.length ? undefined : timing,
              letBindings: [
                {
                  name: 'peak',
                  initializer: {
                    kind: 'binary',
                    operator: '/',
                    left: { kind: 'number', value: 1 },
                    right: { kind: 'number', value: 0 },
                  },
                },
              ],
              targets: [
                {
                  name: 'body',
                  timing,
                  timingProperties: ['opacity'],
                  properties: [
                    { name: 'opacity', keyframes: [{ offset: 0.5, value: variable('peak') }] },
                  ],
                },
              ],
            },
          },
        ],
      },
      source.layers[0],
    ],
  }
}

const reference = (name: string) => ({ kind: 'reference' as const, path: [name] })
const rotate = (value: string) => ({ name: 'rotate', value: { kind: 'literal' as const, value } })

function controlledRotation(
  sibling: boolean,
  mode: 'fallback' | 'attached' | 'missing' = 'fallback',
): Definition {
  const trigger = reference('active')
  const opacity = (value: string) =>
    sibling ? [{ name: 'opacity', value: { kind: 'literal' as const, value } }] : []
  const rest = [rotate(mode === 'attached' ? '20deg' : 'x 20deg'), ...opacity('0.2')]
  const moving = mode === 'missing' ? [] : [rotate('x 80deg'), ...opacity('0.8')]

  // Negative duration makes evaluation of an obscured transition observable.
  const tween = {
    name: 'rotationTiming',
    initializer: {
      kind: 'call',
      function: 'tween',
      arguments: [
        { name: 'duration', value: { kind: 'number', value: mode === 'fallback' ? 1000 : -1 } },
        { name: 'easing', value: reference('linear') },
      ],
    },
  } as const

  const definition: Definition = {
    name: 'rotation',
    parameters: [{ name: 'active', type: 'boolean' }],
    letBindings: [
      {
        name: 'rotation',
        initializer: {
          kind: 'call',
          function: 'link',
          arguments: [{ name: 'input', value: { kind: 'number', value: 0 } }],
        },
      },
    ],
    layers: [
      {
        name: 'step',
        initialState: 'rest',
        targets: [],
        states: [
          { name: 'rest', targets: [{ name: 'body', properties: rest }] },
          { name: 'moving', targets: [{ name: 'body', properties: moving }] },
        ],
        transitions: [
          {
            from: 'rest',
            to: 'moving',
            when: trigger,
            transition: {
              letBindings: [tween],
              targets: [
                {
                  name: 'body',
                  properties: [
                    { name: 'rotate', timingExpression: reference('rotationTiming') },
                    ...(sibling ? [{ name: 'opacity', timing }] : []),
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        name: 'control',
        when: trigger,
        letBindings: [{ name: 'alias', initializer: reference('rotation') }],
        targets: [
          {
            name: 'body',
            properties: [
              {
                name: 'rotate',
                value: { kind: 'binding', expression: reference('alias') },
              },
            ],
          },
        ],
      },
    ],
  }

  return decodeBundle(JSON.stringify({ schemaVersion: 3, definitions: [definition] }))
    .definitions[0]
}

describe('scoped preview operations', () => {
  it('inspects an inactive generated state without replacing the live local values', () => {
    const states = [state('rest', 0.2), state('moving', 0.8)]
    const definitions = [
      { name: 'walk', layers: [{ name: 'step', initialState: 'rest', targets: [], states }] },
    ]
    const records = definitionRecordAddresses(definitions)
    const bundle = loadGeneratedBundle(
      JSON.stringify({ schemaVersion: 3, definitions }),
      ...prepareLayerProgram(definitions, records),
      states.map(({ letBindings }) => [
        records.get(letBindings[0].initializer)!,
        letBindings[0].initializer.value,
      ]),
      [
        [
          evaluateLocal,
          states.map(({ targets }) => records.get(targets[0].properties[0].value.parts[0])!),
        ],
      ],
    )
    const { inspection, element } = setup(bundle.definitions[0])

    const selected = inspection.inspectComposition({
      layers: {},
      states: { step: 'moving' },
    })

    expect(selected.presentation.targets[0].properties[0].value).toBe('0.8')
    expect(element.style.opacity).toBe('0.2')
  })

  it('samples new interaction locals from the preview receiver and leaves live subscriptions intact', () => {
    const input = {
      kind: 'call',
      function: 'interaction',
      arguments: [{ name: 'target', value: { kind: 'reference', path: ['self'] } }],
    } as const
    const layers: Definition['layers'] = ['base', 'active'].map((name) => ({
      name,
      when: { kind: 'boolean', value: name === 'base' },
      letBindings: [{ name, initializer: { ...input } }],
      targets: [
        {
          name: 'self',
          properties: [
            {
              name: '--focus',
              value: { kind: 'template', parts: [{ kind: 'reference', path: [name, 'focus'] }] },
            },
          ],
        },
      ],
    }))
    const element = document.createElement('button')
    document.body.append(element)
    const assembly = assembleRuntime({ name: 'focused', layers })
    registrations.push({ assembly, element })
    assembly.executor.bind([['self', element]])

    element.focus()

    expect(element.style.getPropertyValue('--focus')).toBe('true')

    const selected = assembly.inspection.inspectComposition(to)

    expect(selected.presentation.targets[0].properties[0].value).toBe('true')

    const preview = assembly.inspection.previewComposition(from, to)
    preview.end()
    element.blur()

    expect(element.style.getPropertyValue('--focus')).toBe('false')
  })

  const coveredCases = [
    ['nothing', []],
    ['scale', [{ name: 'scale', value: { kind: 'literal', value: '1' } }]],
    [
      'layout',
      [
        {
          kind: 'layout',
          name: '$layout',
          axes: { x: true, y: true, width: false, height: false },
        },
      ],
    ],
  ] as const

  it.each(coveredCases)(
    'skips covered transition locals during initial selection and binding when the layer still owns %s',
    (_, properties) => {
      const { runtime, errors } = setup(coveredTransition(properties, true))

      expect(runtime.composition.states.step).toBe('moving')
      expect(errors).toEqual([])
    },
  )

  it.each(coveredCases)(
    'skips covered transition locals in preview when the layer still owns %s',
    (_, properties) => {
      const { inspection, element, errors } = setup(coveredTransition(properties, false))
      const rest = { states: { step: 'rest' }, layers: { base: true } }
      const moving = { states: { step: 'moving' }, layers: { base: true } }
      const transition = [{ layer: 'step', index: 0 }]

      const selected = inspection.inspectComposition(moving, rest, transition)
      const preview = inspection.previewComposition(rest, moving, transition)
      preview.seek(500)

      expect(selected.transitions.size).toBe(0)
      expect(getComputedStyle(element).opacity).toBe('0.2')
      expect(errors).toEqual([])

      preview.end()
    },
  )

  it.each([true, false])(
    'previews the directional tween restored by a controller fallback (sibling: %s)',
    (sibling) => {
      const { inspection, element } = setup(controlledRotation(sibling), { active: false })
      const rest = { states: { step: 'rest' }, layers: { control: false } }
      const moving = { states: { step: 'moving' }, layers: { control: true } }
      const transition = [{ layer: 'step', index: 0 }]

      const selected = inspection.inspectComposition(moving, rest, transition)
      const preview = inspection.previewComposition(rest, moving, transition)
      preview.seek(500)

      expect(getComputedStyle(element).rotate).toBe('x 50deg')
      expect(selected.transitions.get('step')?.transition.targets[0].properties).toContainEqual(
        expect.objectContaining({ name: 'rotate', timing }),
      )

      preview.end()

      expect(element.style.rotate).toBe('x 20deg')
    },
  )

  it('previews a self-transition to the fallback of a new state controller', () => {
    const { runtime, inspection, element } = setup({
      name: 'rotation',
      layers: [
        {
          name: 'step',
          initialState: 'rest',
          targets: [{ name: 'body', properties: [rotate('80deg')] }],
          states: [
            {
              name: 'rest',
              letBindings: [
                {
                  name: 'spin',
                  initializer: {
                    kind: 'call',
                    function: 'link',
                    arguments: [{ name: 'input', value: { kind: 'number', value: 0 } }],
                  },
                },
              ],
              targets: [
                {
                  name: 'body',
                  properties: [
                    { name: 'rotate', value: { kind: 'binding', expression: reference('spin') } },
                  ],
                },
              ],
            },
          ],
          transitions: [
            {
              from: 'rest',
              to: 'rest',
              when: { kind: 'boolean', value: false },
              transition: {
                targets: [{ name: 'body', properties: [{ name: 'rotate', timing }] }],
              },
            },
          ],
        },
      ],
    })
    const current = runtime.composition
    const transition = [{ layer: 'step', index: 0 }]

    expect(getComputedStyle(element).rotate).toBe('0deg')

    const selected = inspection.inspectComposition(current, current, transition)
    const preview = inspection.previewComposition(current, current, transition)
    preview.seek(500)

    expect.soft(selected.transitions.has('step')).toBe(true)
    expect(getComputedStyle(element).rotate).toBe('40deg')

    preview.end()

    expect(getComputedStyle(element).rotate).toBe('0deg')
  })

  it.each([true, false])(
    'plays the directional tween restored by a controller fallback (sibling: %s)',
    (sibling) => {
      const { runtime, executor, element } = setup(controlledRotation(sibling), { active: false })

      runtime.updateParameters({ active: true })

      for (const animation of nativeEffects(executor)) {
        animation.pause()
        animation.currentTime = 500
      }

      expect(getComputedStyle(element).rotate).toBe('x 50deg')
    },
  )

  it('plays a common rotation tween when scoped leave blocks control on another receiver', () => {
    const definition = controlledRotation(false)
    const [step, control] = definition.layers
    const { executor, element, runtime, capturePresence, errors } = setup(
      {
        ...definition,
        layers: [
          {
            ...step,
            targets: [{ name: 'body', properties: [rotate('80deg')] }],
            states: [
              { name: 'rest', targets: [{ name: 'body', properties: [rotate('20deg')] }] },
              { name: 'moving', targets: control.targets, letBindings: control.letBindings },
            ],
          },
        ],
        leave: {
          timing,
          targets: [
            {
              name: 'body',
              properties: [
                {
                  name: 'rotate',
                  keyframes: [{ offset: 1, value: { kind: 'literal', value: '200deg' } }],
                },
              ],
            },
          ],
        },
      },
      { active: false },
    )
    const other = document.createElement('div')
    document.body.append(other)

    executor.bind([
      ['body', element],
      ['body', other],
    ])

    const leave = new PresenceOperation([capturePresence('leave', ['body'], { element })], 'leave')

    try {
      leave.initialize()
      leave.play()
      runtime.updateParameters({ active: true })

      for (const animation of nativeEffects(executor)) {
        animation.pause()
        animation.currentTime = 500
      }

      expect(getComputedStyle(other).rotate).toBe('50deg')
      expect(getComputedStyle(element).rotate).toBe('110deg')
      expect(errors).toEqual([])
    } finally {
      leave.cancel('owner-teardown')
      other.remove()
    }
  })

  it('keeps a covered transition inactive before the controller has a receiver', () => {
    const { runtime, errors } = setup(controlledRotation(false, 'attached'), { active: true })

    expect(runtime.composition.states.step).toBe('moving')
    expect(errors).toEqual([])
  })

  it.each(['attached', 'missing'] as const)(
    'skips invalid locals when no ordinary rotation can play (%s)',
    (mode) => {
      const { inspection, runtime, element, errors } = setup(controlledRotation(false, mode), {
        active: false,
      })
      const rest = { states: { step: 'rest' }, layers: { control: false } }
      const moving = { states: { step: 'moving' }, layers: { control: true } }

      const selected = inspection.inspectComposition(moving, rest, [{ layer: 'step', index: 0 }])
      runtime.updateParameters({ active: true })

      expect(selected.transitions.size).toBe(0)
      expect(runtime.composition).toEqual(moving)
      expect(getComputedStyle(element).rotate).toBe(mode === 'attached' ? '20deg' : 'none')
      expect(errors.map((error) => error.code)).toEqual(
        mode === 'attached' ? [] : ['runtime.controller'],
      )
    },
  )

  it('inspects layout-only timing without exposing a CSS transition', () => {
    const { inspection } = setup({
      name: 'layout-only',
      layers: [
        {
          name: 'step',
          initialState: 'rest',
          targets: [
            {
              name: 'body',
              properties: [
                {
                  kind: 'layout',
                  name: '$layout',
                  axes: { x: true, y: true, width: false, height: false },
                },
              ],
            },
          ],
          states: [
            { name: 'rest', targets: [] },
            { name: 'moving', targets: [] },
          ],
          transitions: [
            {
              from: 'rest',
              to: 'moving',
              when: { kind: 'boolean', value: false },
              transition: { timing, targets: [] },
            },
          ],
        },
      ],
    })

    const selected = inspection.inspectComposition(
      { states: { step: 'moving' }, layers: {} },
      { states: { step: 'rest' }, layers: {} },
      [{ layer: 'step', index: 0 }],
    )

    expect(selected.transitions.size).toBe(0)
    expect(selected.layout?.[0]).toMatchObject({
      timing,
      timingSource: { layer: 'step', transition: 0 },
    })
  })

  it('renders selected state, source, handler and track locals in inspection and preview', () => {
    const candidate: Definition = {
      name: 'scoped',
      layers: [
        {
          name: 'step',
          initialState: 'rest',
          targets: [],
          states: [state('rest', 0.2), state('moving', 0.8)],
          transitions: [
            {
              from: 'rest',
              to: 'moving',
              when: { kind: 'boolean', value: false },
              letBindings: [local('pulse', 0.4)],
              transition: {
                timing,
                letBindings: [
                  {
                    name: 'peak',
                    initializer: {
                      kind: 'binary',
                      operator: '+',
                      left: { kind: 'reference', path: ['rest'] },
                      right: { kind: 'reference', path: ['pulse'] },
                    },
                  },
                ],
                targets: [
                  {
                    name: 'body',
                    properties: [
                      { name: 'opacity', keyframes: [{ offset: 0.5, value: variable('peak') }] },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
      enter: {
        timing,
        letBindings: [local('start', 0.1)],
        targets: [
          {
            name: 'body',
            properties: [{ name: 'opacity', keyframes: [{ offset: 0, value: variable('start') }] }],
          },
        ],
      },
    }
    const { inspection, element, errors } = setup(candidate)
    const rest = { states: { step: 'rest' }, layers: {} }
    const moving = { states: { step: 'moving' }, layers: {} }
    const transition = [{ layer: 'step', index: 0 }]

    const selected = inspection.inspectComposition(moving, rest, transition)
    const lifecycle = inspection.inspectLifecycle('enter', rest)

    expect(selected.presentation.targets[0].properties[0].value).toBe('0.8')
    expect(lifecycle.transition?.targets[0].properties[0].keyframes?.[0].value).toEqual({
      kind: 'literal',
      value: '0.1',
    })

    const preview = inspection.previewComposition(rest, moving, transition)
    preview.seek(500)
    expect(getComputedStyle(element).opacity).toBe('0.6')

    preview.end()

    expect(element.style.opacity).toBe('0.2')
    expect(errors).toEqual([])
  })

  it('resolves the fallback of a candidate controller without installing live bindings', () => {
    const browser = new BrowserExecutor(console.warn)
    const candidate: Definition = {
      ...source,
      letBindings: [
        {
          name: 'movement',
          initializer: {
            kind: 'call',
            function: 'link',
            arguments: [
              { name: 'input', value: { kind: 'number', value: 20 } },
              { name: 'component', value: { kind: 'string', value: 'x' } },
            ],
          },
        },
      ],
      layers: [
        {
          name: 'base',
          timing,
          targets: [
            {
              name: 'body',
              properties: [{ name: 'translate', value: { kind: 'literal', value: '5px' } }],
            },
          ],
        },
        {
          name: 'controlled',
          timing,
          targets: [
            {
              name: 'body',
              properties: [
                {
                  name: 'translate',
                  value: { kind: 'binding', expression: { kind: 'reference', path: ['movement'] } },
                },
              ],
            },
          ],
        },
      ],
    }
    const features = [createPreviewFeature(standardFeatures)]
    const app = testAppContext()
    const hooks = installMotionFeatures(browser, features, (feature) => feature.setupApp?.(app))
    const runtime = new MotionRuntime(browser, source, {}, console.warn, features, hooks)
    const element = document.createElement('div')
    document.body.append(element)

    try {
      browser.attach(runtime.environment)
      browser.bind([['body', element]])
      const [preview] = hooks
      const inspection = preview.inspect?.(runtime)

      if (!inspection) {
        throw new Error('Expected the preview feature to provide inspection')
      }

      const result = inspection.inspectComposition(
        { layers: { base: true, controlled: true }, states: {} },
        undefined,
        [],
        candidate,
      )

      expect(result.presentation.targets[0].properties).toMatchObject([
        { name: 'translate', value: '5px', owner: 'base' },
      ])
      expect(element.style.translate).toBe('')
      expect(element.style.opacity).toBe('0.2')
    } finally {
      runtime.dispose()
      element.remove()
    }
  })

  it('starts paused at zero, seeks both ways and ignores non-finite positions', async () => {
    const { inspection, executor, element } = setup()
    const preview = inspection.previewComposition(from, to)

    await Promise.all(nativeEffects(executor).map((effect) => effect.ready))

    expect(
      nativeEffects(executor).every(
        (effect) => effect.playState === 'paused' && effect.currentTime === 0,
      ),
    ).toBe(true)

    preview.seek(750)
    expect(getComputedStyle(element).opacity).toBe('0.8')

    preview.seek(250)
    expect(getComputedStyle(element).opacity).toBe('0.4')

    preview.seek(NaN)
    preview.seek(Infinity)
    expect(getComputedStyle(element).opacity).toBe('0.4')

    preview.seek(-100)
    expect(getComputedStyle(element).opacity).toBe('0.2')

    preview.end()
    preview.seek(800)
    preview.end()

    expect(nativeEffects(executor)).toEqual([])
    expect(element.style.opacity).toBe('0.2')
  })

  it('prevents a stale handle from seeking or restoring a replacement preview', () => {
    const { inspection, executor, element } = setup()
    const previous = inspection.previewComposition(from, to)
    const current = inspection.previewComposition(to, from)

    current.seek(250)
    previous.seek(900)
    previous.end()

    expect(getComputedStyle(element).opacity).toBe('0.8')
    expect(nativeEffects(executor)).toHaveLength(1)

    current.end()

    expect(element.style.opacity).toBe('0.2')
    expect(nativeEffects(executor)).toEqual([])
  })

  it('does not scrub retained live leave and expires its handle on disposal', async () => {
    const { runtime, inspection, executor, element, capturePresence } = setup()
    const leave = new PresenceOperation([capturePresence('leave', ['body'])], 'leave')
    leave.play()
    const effect = nativeEffects(executor)[0]
    effect.pause()
    effect.currentTime = 100

    const preview = inspection.previewComposition(from, to)
    preview.seek(750)

    expect(effect.currentTime).toBe(100)
    // The paused leave supplies 0.18 as the displayed start: 0.18 + (1 - 0.18) * 0.75.
    expect(getComputedStyle(element).opacity).toBe('0.795')

    runtime.dispose()
    preview.seek(200)
    preview.end()

    expect(effect.currentTime).toBe(100)
    expect(leave.isFinished).toBe(false)

    leave.cancel('owner-teardown')

    await expect(leave.finished).resolves.toBe('owner-teardown')
  })

  it('preserves native preparation failure and reports a separate restoration failure', () => {
    const { inspection, executor, element, errors } = setup()
    const failure = new Error('Native preparation failed')
    const cleanup = new Error('Restoration failed')
    const prepare = vi.spyOn(window, 'KeyframeEffect').mockImplementationOnce(function () {
      throw failure
    })
    const restore = vi
      .spyOn(PreviewExecution.prototype, 'abortPreview')
      .mockImplementationOnce(() => {
        throw cleanup
      })
    let caught: unknown

    try {
      inspection.previewComposition(from, to)
    } catch (error) {
      caught = error
    }

    expect(caught).toEqual(new Error('Could not prepare composition preview', { cause: failure }))
    expect(errors.map(({ code, error }) => ({ code, error }))).toEqual([
      { code: 'runtime.preview-cleanup', error: cleanup },
      { code: 'runtime.preview', error: caught },
    ])
    prepare.mockRestore()
    restore.mockRestore()

    executor.endTransientPresentation()

    expect(element.style.opacity).toBe('0.2')
    expect(nativeEffects(executor)).toEqual([])
  })

  it('issues an empty preview handle with the same termination contract', () => {
    const { inspection, executor, element } = setup({ name: 'empty', layers: [] })
    const preview = inspection.previewComposition(
      { layers: {}, states: {} },
      { layers: {}, states: {} },
    )

    preview.seek(100)

    expect(nativeEffects(executor)).toEqual([])
    expect(element.style.opacity).toBe('')

    preview.end()
    expect(element.style.opacity).toBe('')
  })
})

const partialTransitionTargets = (scale: string, opacity: string) => [
  {
    name: 'self',
    properties: [
      { name: 'scale', value: { kind: 'literal' as const, value: scale } },
      { name: 'opacity', value: { kind: 'literal' as const, value: opacity } },
    ],
  },
  {
    name: 'body',
    properties: [{ name: 'opacity', value: { kind: 'literal' as const, value: opacity } }],
  },
]

describe('composition and lifecycle previews', () => {
  const definition = decodeBundle(JSON.stringify(fixture)).definitions[0]
  const harness = createBrowserRuntimeHarness()

  function setupBrowserRuntime(
    def = definition,
    inputs: Record<string, unknown> = def.parameters?.some((parameter) => parameter.name === 'mode')
      ? { mode: 'off' }
      : {},
  ) {
    return harness.setup(def, inputs)
  }

  afterEach(() => harness.dispose())

  it.each(['body only', 'shared', 'property'])(
    'keeps visible %s timing when another target’s timing is covered',
    (provider) => {
      const timingExpression = {
        kind: 'call',
        function: 'tween',
        arguments: [{ name: 'duration', value: { kind: 'reference', path: ['wait'] } }],
      } as const
      const self =
        provider === 'property'
          ? {
              name: 'self',
              properties: [
                { name: 'opacity', timingExpression },
                { name: 'scale', timing },
              ],
            }
          : {
              name: 'self',
              timingExpression,
              timingProperties: ['opacity'],
              properties: [{ name: 'opacity' }],
            }
      const { assembly, targets, errors } = setupBrowserRuntime(
        {
          name: 'partial',
          parameters: [{ name: 'go', type: 'boolean' }],
          layers: [
            {
              name: 'step',
              initialState: 'rest',
              targets: [],
              states: [
                { name: 'rest', targets: partialTransitionTargets('1', '0') },
                { name: 'moving', targets: partialTransitionTargets('2', '1') },
              ],
              transitions: [
                {
                  from: 'rest',
                  to: 'moving',
                  when: { kind: 'reference', path: ['go'] },
                  transition: {
                    letBindings: [local('wait', -1)],
                    timing: provider === 'shared' ? timing : undefined,
                    targets: [self, { name: 'body', properties: [{ name: 'opacity', timing }] }],
                  },
                },
              ],
            },
            {
              name: 'cover',
              targets: [
                {
                  name: 'self',
                  properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.3' } }],
                },
              ],
            },
          ],
        },
        { go: false },
      )
      const { runtime, inspection } = assembly
      const before = runtime.composition

      runtime.updateParameters({ go: true })

      expect(errors).toEqual([])
      expect(runtime.composition.states.step).toBe('moving')

      const selected = [{ layer: 'step', index: 0 }]
      const inspected = inspection.inspectComposition(runtime.composition, before, selected)
      const tracks = inspected.transitions.get('step')!.transition.targets

      expect(tracks.map((target) => target.name)).toEqual(
        provider === 'property' ? ['self', 'body'] : ['body'],
      )

      const preview = inspection.previewComposition(before, runtime.composition, selected)
      preview.seek(500)

      const root = getComputedStyle(targets.get('self')!)

      expect(root.opacity).toBe('0.3')
      expect(root.scale).toBe(provider === 'body only' ? '2' : '1.5')
      expect(getComputedStyle(targets.get('body')!).opacity).toBe('0.5')
      expect(errors).toEqual([])

      preview.end()
    },
  )

  it('previews distinct properties through self and an alias of the same element', async () => {
    const tween = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
    const previewDefinition: PropertyIRDefinition = {
      name: 'alias-preview',
      layers: [
        {
          name: 'base',
          timing: tween,
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '0' } }],
            },
            {
              name: 'alias',
              properties: [{ name: 'width', value: { kind: 'literal', value: '10px' } }],
            },
          ],
        },
        {
          name: 'active',
          when: { kind: 'boolean', value: false },
          timing: tween,
          targets: [
            {
              name: 'self',
              properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }],
            },
            {
              name: 'alias',
              properties: [{ name: 'width', value: { kind: 'literal', value: '30px' } }],
            },
          ],
        },
      ],
    }
    const { assembly, targets, errors } = setupBrowserRuntime(previewDefinition)
    const root = targets.get('self')!
    assembly.executor.bind([
      ['self', root],
      ['alias', root],
    ])

    assembly.inspection.previewComposition(
      { layers: { base: true, active: false }, states: {} },
      { layers: { base: true, active: true }, states: {} },
    )

    await Promise.all(nativeEffects(assembly.executor).map((animation) => animation.ready))

    for (const animation of nativeEffects(assembly.executor)) {
      animation.currentTime = 500
    }

    expect(nativeEffects(assembly.executor)).toHaveLength(2)
    expect(getComputedStyle(root).opacity).toBe('0.5')
    expect(getComputedStyle(root).width).toBe('20px')
    expect(errors).toEqual([])

    assembly.executor.endTransientPresentation()

    expect(root.style.opacity).toBe('0')
    expect(root.style.width).toBe('10px')
  })

  it('uses each alias target cascade when expanding overlapping preview properties', async () => {
    const tween = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
    const previewDefinition: PropertyIRDefinition = {
      name: 'alias-ownership',
      layers: [
        {
          name: 'base',
          timing: tween,
          targets: [
            {
              name: 'self',
              properties: [
                { name: 'inset', value: { kind: 'literal', value: '0px' } },
                { name: 'left', value: { kind: 'literal', value: '20px' } },
              ],
            },
            {
              name: 'alias',
              properties: [{ name: 'inset', value: { kind: 'literal', value: '0px' } }],
            },
          ],
        },
        {
          name: 'active',
          when: { kind: 'boolean', value: false },
          timing: tween,
          targets: [
            {
              name: 'alias',
              properties: [{ name: 'inset', value: { kind: 'literal', value: '10px' } }],
            },
          ],
        },
      ],
    }
    const { assembly, targets, errors } = setupBrowserRuntime(previewDefinition)
    const root = targets.get('self')!
    root.style.position = 'relative'
    assembly.executor.bind([
      ['self', root],
      ['alias', root],
    ])

    assembly.inspection.previewComposition(
      { layers: { base: true, active: false }, states: {} },
      { layers: { base: true, active: true }, states: {} },
    )

    await Promise.all(nativeEffects(assembly.executor).map((animation) => animation.ready))

    for (const animation of nativeEffects(assembly.executor)) {
      animation.currentTime = 500
    }

    expect(nativeEffects(assembly.executor)).toHaveLength(8)
    expect(getComputedStyle(root).left).toBe('5px')
    expect(errors).toEqual([])

    assembly.executor.endTransientPresentation()
  })

  it.each(['enter', 'leave'] as const)(
    'does not observe unused ordinary addresses during %s previews',
    async (phase) => {
      const previewDefinition: PropertyIRDefinition = {
        name: 'lifecycle-observations',
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'box',
                properties: [
                  { name: 'width', value: { kind: 'literal', value: '10px' } },
                  { name: 'height', value: { kind: 'literal', value: '20px' } },
                  { name: 'opacity', value: { kind: 'literal', value: '1' } },
                ],
              },
              {
                name: 'unrelated',
                properties: [
                  { name: 'width', value: { kind: 'literal', value: '30px' } },
                  { name: 'height', value: { kind: 'literal', value: '40px' } },
                ],
              },
            ],
          },
        ],
        [phase]: {
          timing: { kind: 'tween', durationMs: 200, easing: 'linear' },
          targets: [
            {
              name: 'box',
              properties: [
                {
                  name: 'opacity',
                  keyframes: [
                    { offset: phase === 'enter' ? 0 : 1, value: { kind: 'literal', value: '0' } },
                  ],
                },
              ],
            },
          ],
        },
      }
      const { assembly, targets, errors } = setupBrowserRuntime(previewDefinition)
      const element = targets.get('box')
      const unrelated = targets.get('unrelated')

      expect(element).toBeDefined()
      expect(unrelated).toBeDefined()

      const observe = vi.spyOn(window, 'getComputedStyle')
      let reads: number
      let unrelatedReads: number

      try {
        assembly.inspection.previewLifecycle(phase)
        reads = observe.mock.calls.length
        unrelatedReads = observe.mock.calls.filter(([receiver]) => receiver === unrelated).length
      } finally {
        observe.mockRestore()
      }

      await Promise.all(nativeEffects(assembly.executor).map((animation) => animation.ready))

      for (const animation of nativeEffects(assembly.executor)) {
        animation.currentTime = 100
      }

      // Only the phase's opacity can need a displayed snapshot; ordinary lengths
      // and the target without phase tracks require no writing-context observation.
      expect(reads).toBeLessThanOrEqual(1)
      expect(unrelatedReads).toBe(0)
      expect(getComputedStyle(element!).opacity).toBe('0.5')
      expect(errors).toEqual([])

      assembly.executor.endTransientPresentation()
    },
  )

  it('scrubs canonical preview tracks with the same overlapping-property ownership as playback', async () => {
    const tween = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
    const previewDefinition: PropertyIRDefinition = {
      name: 'canonical-preview',
      layers: [
        {
          name: 'base',
          timing: tween,
          targets: [
            {
              name: 'box',
              properties: [
                { name: 'inset', value: { kind: 'literal', value: '0px' } },
                { name: 'left', value: { kind: 'literal', value: '20px' } },
              ],
            },
          ],
        },
        {
          name: 'active',
          when: { kind: 'boolean', value: false },
          timing: tween,
          targets: [
            {
              name: 'box',
              properties: [{ name: 'inset', value: { kind: 'literal', value: '10px' } }],
            },
          ],
        },
      ],
    }
    const { assembly, targets, errors } = setupBrowserRuntime(previewDefinition)
    const element = targets.get('box')

    expect(element).toBeDefined()

    assembly.inspection.previewComposition(
      { layers: { base: true, active: false }, states: {} },
      { layers: { base: true, active: true }, states: {} },
    )
    await Promise.all(nativeEffects(assembly.executor).map((animation) => animation.ready))

    for (const animation of nativeEffects(assembly.executor)) {
      animation.currentTime = 500
    }

    expect(nativeEffects(assembly.executor)).toHaveLength(4)
    expect(getComputedStyle(element!).left).toBe('15px')
    expect(getComputedStyle(element!).right).toBe('5px')

    assembly.executor.endTransientPresentation()

    expect(element!.style.left).toBe('20px')
    expect(nativeEffects(assembly.executor)).toEqual([])
    expect(errors).toEqual([])
  })

  it('scrubs compiled self lifecycle timing without leaking to shorthand endpoints', () => {
    const previewDefinition = decodeBundle(JSON.stringify(selfFixture)).definitions[0]
    const { assembly, targets } = setupBrowserRuntime(previewDefinition, { active: false })
    const root = targets.get('self')

    expect(root).toBeDefined()

    assembly.inspection.previewLifecycle('enter', {
      layers: { base: true, interaction: false },
      states: {},
    })

    for (const animation of nativeEffects(assembly.executor)) {
      animation.currentTime = 100
    }

    // Default tween easing is ease, so use actual effect timings rather than assume linear interpolation.
    expect(
      nativeEffects(assembly.executor)
        .map((animation) => Number(animation.effect?.getTiming().duration))
        .toSorted((a, b) => a - b),
    ).toEqual([200, 400])
    expect(Number(getComputedStyle(root!).opacity)).toBeGreaterThan(0)
    expect(Number(getComputedStyle(root!).scale)).toBeGreaterThan(0.8)

    assembly.executor.endTransientPresentation()

    expect(getComputedStyle(root!).opacity).toBe('1')
    expect(getComputedStyle(root!).scale).toBe('1')
  })

  it.each(['enter', 'leave'] as const)(
    'scrubs %s templates on repeated targets and restores the application composition',
    (phase) => {
      const def = {
        name: 'panel',
        parameters: [{ name: 'opacity', type: 'number' as const }],
        layers: [
          {
            name: 'idle',
            targets: [
              {
                name: 'body',
                properties: [
                  {
                    name: 'opacity',
                    value: {
                      kind: 'literal',
                      value: '1',
                    },
                  },
                ],
              },
            ],
          },
        ],
        [phase]: {
          timing: { kind: 'tween' as const, durationMs: 200, easing: 'linear' },
          targets: [
            {
              name: 'body',
              properties: [
                {
                  name: 'opacity',
                  keyframes: [
                    {
                      offset: phase === 'enter' ? 0 : 1,
                      value: {
                        kind: 'template' as const,
                        parts: [{ kind: 'reference' as const, path: ['opacity'] }],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      } satisfies PropertyIRDefinition
      const { assembly, targets, errors } = setupBrowserRuntime(def, { opacity: 0.2 })
      const second = document.createElement('div')
      harness.append(second)
      assembly.executor.bind([
        ['body', targets.get('body')!],
        ['body', second],
      ])

      const preview = assembly.inspection.previewLifecycle(phase)
      expect(nativeEffects(assembly.executor)).toHaveLength(2)

      for (const animation of nativeEffects(assembly.executor)) {
        animation.currentTime = 100
      }

      for (const element of [targets.get('body')!, second]) {
        expect(Number(getComputedStyle(element).opacity)).toBeCloseTo(0.6)
        expect(element.isConnected).toBe(true)
      }

      preview.end()

      expect(nativeEffects(assembly.executor)).toHaveLength(0)
      expect(getComputedStyle(second).opacity).toBe('1')
      expect(errors).toEqual([])

      const composition = assembly.runtime.composition
      const recorded = assembly.inspection.previewComposition(
        composition,
        composition,
        [],
        def,
        phase,
        [
          {
            target: 'body',
            property: 'opacity',
            component: 'opacity',
            index: 1,
            value: phase === 'enter' ? '0.2' : '1',
          },
        ],
      )
      recorded.seek(100)

      expect(getComputedStyle(targets.get('body')!).opacity).toBe('1')
      expect(Number(getComputedStyle(second).opacity)).toBeCloseTo(0.6)
      recorded.end()

      assembly.runtime.dispose()
      expect(() => assembly.inspection.previewLifecycle(phase)).toThrow('mounted')
    },
  )
})

it('replays a rebased leave from the interrupted sample even with an explicit start', () => {
  const { inspection, element, runtime } = setup()
  const composition = runtime.composition
  const preview = inspection.previewComposition(composition, composition, [], source, 'leave', [
    { target: 'body', property: 'opacity', component: 'opacity', index: 0, value: '0.6' },
  ])

  expect(getComputedStyle(element).opacity).toBe('0.6')
  preview.seek(500)
  expect(getComputedStyle(element).opacity).toBe('0.3')
  preview.end()
})

it('preserves distinct starts in both native and expanded logical shorthands', () => {
  const definition: Definition = {
    name: 'offsets',
    layers: [
      {
        name: 'base',
        timing,
        targets: [
          {
            name: 'body',
            properties: ['margin-inline', 'inset-inline'].map((name) => ({
              name,
              value: { kind: 'literal', value: '0px' },
            })),
          },
        ],
      },
    ],
  }
  const { inspection, element, runtime } = setup(definition)
  element.style.position = 'absolute'

  const composition = runtime.composition
  const preview = inspection.previewComposition(
    composition,
    composition,
    [],
    definition,
    undefined,
    [
      {
        target: 'body',
        property: 'margin-inline',
        component: 'margin-inline',
        index: 0,
        value: '10px 20px',
      },
      { target: 'body', property: 'inset-inline', component: 'left', index: 0, value: '12px' },
      { target: 'body', property: 'inset-inline', component: 'right', index: 0, value: '24px' },
    ],
  )

  preview.seek(500)
  const style = getComputedStyle(element)
  expect(style.marginLeft).toBe('5px')
  expect(style.marginRight).toBe('10px')
  expect(style.left).toBe('6px')
  expect(style.right).toBe('12px')
  preview.end()
})
