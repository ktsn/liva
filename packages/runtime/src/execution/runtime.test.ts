import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { Definition, LetBinding } from '../model/definition.ts'
import type { ExecutionPort, RuntimeDiagnostic } from './execution-contracts.ts'
import type { PresentationPlan } from './presentation-planner.ts'
import { planReconciliation } from './presentation-planner.ts'
import * as functions from '../__test__/helpers/builtins.ts'
import { MotionRuntime } from './motion-runtime.ts'
import { BrowserExecutor } from './browser-executor.ts'
import { evaluateCandidate } from '../features/preview/candidate-evaluation.ts'
import { resolveLayoutConfigurations } from '../features/layout/layout-resolution.ts'
import { reactiveFeature } from '../features/reactive/index.ts'
import { testAppContext } from '../__test__/helpers/assembly.ts'

const runtimes: MotionRuntime[] = []

afterEach(() => {
  for (const runtime of runtimes.splice(0)) {
    runtime.dispose()
  }
})

const definition: Definition = {
  name: 'planning-phases',
  parameters: [{ name: 'enabled', type: 'boolean' }],
  layers: [
    {
      name: 'base',
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 },
      targets: [
        {
          name: 'box',
          properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.2' } }],
        },
      ],
    },
    {
      name: 'active',
      when: { kind: 'reference', path: ['enabled'] },
      timing: { kind: 'spring-duration', durationMs: 500, bounce: 0.1 },
      targets: [
        { name: 'box', properties: [{ name: 'opacity', value: { kind: 'literal', value: '1' } }] },
      ],
    },
  ],
}

const runtimeFeatures = functions.testMotionFeatures(
  (...args) => functions.callBuiltin(...args),
  ['createResource', 'resource', 'source'],
)

function createRuntime(
  execution: ExecutionPort,
  source: Definition,
  inputs: Record<string, unknown>,
  report: (diagnostic: RuntimeDiagnostic) => void,
) {
  const browser = new BrowserExecutor(report)
  const reactive = reactiveFeature.setupApp(testAppContext(report)).setupMotion({ browser })

  return new MotionRuntime(execution, source, inputs, report, runtimeFeatures, [reactive])
}

/** A browser-free execution port whose terminal write and release change later observations. */
function setup(
  initialDefinition = definition,
  inputs: Record<string, unknown> = { enabled: false },
) {
  let displayed = 0.2
  let runtime: MotionRuntime
  const plans: PresentationPlan[] = []
  const observations: number[] = []
  const errors: RuntimeDiagnostic[] = []
  const execution: ExecutionPort = {
    bindingFacts: { suspended: false },

    freezeEnvironment() {},

    validateUpdate() {},

    present(_previous, next) {
      observations.push(displayed)
      execution.applyPlan(planReconciliation(next, execution.presentationFacts().receivers))
    },

    initialize() {},
    configureFeatures() {},
    endTransientPresentation() {},
    dispose() {},
    preparePresentation() {
      displayed = 0.4
    },
    releaseBindings() {},
    presentationFacts: () => ({
      suspended: false,
      preserveLifecycle: false,
      receivers: [{ id: 3, target: 'box' }],
      active: [],
    }),
    applyPlan: (plan) => {
      plans.push(plan)
      runtime.environment.acceptPresentation(plan.resolution)
    },
  }

  runtime = createRuntime(execution, initialDefinition, inputs, (error) => errors.push(error))
  runtimes.push(runtime)

  return { runtime, execution, plans, observations, errors }
}

describe('Runtime presentation coordination', () => {
  it('retains accepted input when an object update fails and accepts a later correction', () => {
    const inputs = { config: { enabled: false } }
    const { runtime, errors } = setup(
      {
        name: 'settings',
        parameters: [
          {
            name: 'config',
            type: { kind: 'objectType', properties: [{ name: 'enabled', type: 'boolean' }] },
          },
        ],
        layers: [
          {
            name: 'visible',
            targets: [],
            when: { kind: 'reference', path: ['config', 'enabled'] },
          },
        ],
      },
      inputs,
    )

    expect(runtime.composition.layers.visible).toBe(false)

    inputs.config.enabled = true
    runtime.updateParameters({ config: { enabled: 1 } })

    expect(errors).toMatchObject([
      { code: 'runtime.parameter', message: expect.stringContaining('config.enabled') },
    ])
    expect(runtime.environment.values().config).toEqual({ enabled: false })
    expect(runtime.composition.layers.visible).toBe(false)

    runtime.updateParameters(inputs)

    expect(runtime.composition.layers.visible).toBe(true)
  })

  it.each([false, true])(
    'compares shared object snapshots once when unbind changes values=%s',
    (changed) => {
      let reads = 0
      let flag = false
      const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
        value: {
          get flag() {
            reads++

            return flag
          },
        },
        bind: () => () => {
          flag = changed
        },
      })
      const bindings: LetBinding[] = [
        { name: 'item0', initializer: { kind: 'call', function: 'source', arguments: [] } },
      ]

      // Every level points twice at the preceding record. Expanding the tree
      // would read the same source thousands of times on each snapshot.
      for (let i = 1; i <= 12; i++) {
        bindings.push({
          name: `item${i}`,
          initializer: {
            kind: 'object',
            properties: ['left', 'right'].map((name) => ({
              name,
              value: { kind: 'reference', path: [`item${i - 1}`] },
            })),
          },
        })
      }

      const { runtime, errors } = setup(
        {
          name: 'shared',
          letBindings: bindings,
          layers: [
            {
              name: 'phase',
              initialState: 'start',
              targets: [],
              states: ['start', 'ready', 'next'].map((name) => ({ name, targets: [] })),
              transitions: ['start', 'ready'].map((from, index) => ({
                from,
                to: index === 0 ? 'ready' : 'next',
                when: { kind: 'boolean', value: true },
                transition: { targets: [] },
              })),
            },
          ],
        },
        {},
      )

      try {
        runtime.environment.clearBindings()()

        expect(runtime.composition.states.phase).toBe('ready')

        reads = 0
        runtime.environment.clearBindings()()

        expect(runtime.composition.states.phase).toBe(changed ? 'next' : 'ready')
        expect(reads).toBe(2)
        expect(errors).toEqual([])

        reads = 0
        runtime.dispose()

        expect(reads).toBeLessThanOrEqual(2)
      } finally {
        factory.mockRestore()
      }
    },
  )

  it('cancels a state timer on exit and starts a fresh deadline on rapid reentry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

    try {
      const source: Definition = {
        name: 'rest',
        parameters: [{ name: 'active', type: 'boolean' }],
        layers: [
          {
            name: 'phase',
            targets: [],
            initialState: 'waiting',
            states: [
              {
                name: 'waiting',
                targets: [],
                letBindings: [
                  {
                    name: 'timer',
                    initializer: {
                      kind: 'call',
                      function: 'timeout',
                      arguments: [{ name: 'duration', value: { kind: 'number', value: 100 } }],
                    },
                  },
                ],
              },
              { name: 'done', targets: [] },
            ],
            transitions: [
              {
                from: 'waiting',
                to: 'done',
                event: { kind: 'reference', path: ['timer', 'elapsed'] },
                when: { kind: 'boolean', value: true },
                transition: { targets: [] },
              },
              {
                from: 'waiting',
                to: 'done',
                when: { kind: 'reference', path: ['active'] },
                transition: { targets: [] },
              },
              {
                from: 'done',
                to: 'waiting',
                when: {
                  kind: 'unary',
                  operator: '!',
                  operand: { kind: 'reference', path: ['active'] },
                },
                transition: { targets: [] },
              },
            ],
          },
        ],
      }
      const { runtime, errors } = setup(source, { active: false })
      runtime.environment.clearBindings()()

      await vi.advanceTimersByTimeAsync(90)
      runtime.updateParameters({ active: true })

      expect(runtime.composition.states.phase).toBe('done')
      expect(vi.getTimerCount()).toBe(0)

      runtime.updateParameters({ active: false })
      await vi.advanceTimersByTimeAsync(99)

      expect(runtime.composition.states.phase).toBe('waiting')

      await vi.advanceTimersByTimeAsync(1)

      expect(runtime.composition.states.phase).toBe('done')
      expect(vi.getTimerCount()).toBe(0)
      expect(errors).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('consumes unmatched elapsed events and only transitions on a fresh occurrence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

    try {
      const source: Definition = {
        name: 'source-timeout',
        parameters: [
          { name: 'enabled', type: 'boolean' },
          { name: 'duration', type: 'number' },
        ],
        letBindings: [
          {
            name: 'timer',
            initializer: {
              kind: 'call',
              function: 'timeout',
              arguments: [{ name: 'duration', value: { kind: 'reference', path: ['duration'] } }],
            },
          },
        ],
        layers: [
          {
            name: 'phase',
            targets: [],
            initialState: 'waiting',
            states: [
              { name: 'waiting', targets: [] },
              { name: 'done', targets: [] },
            ],
            transitions: [
              {
                from: 'waiting',
                to: 'done',
                event: { kind: 'reference', path: ['timer', 'elapsed'] },
                when: { kind: 'reference', path: ['enabled'] },
                transition: { targets: [] },
              },
            ],
          },
        ],
      }
      const { runtime, errors } = setup(source, { enabled: false, duration: 20 })
      const reconnect = runtime.environment.clearBindings()
      reconnect()

      await vi.advanceTimersByTimeAsync(20)
      runtime.updateParameters({ enabled: true, duration: 20 })
      await vi.advanceTimersByTimeAsync(20)

      expect(runtime.composition.states.phase).toBe('waiting')

      runtime.updateParameters({ enabled: true, duration: 10 })
      await vi.advanceTimersByTimeAsync(10)

      expect(runtime.composition.states.phase).toBe('done')
      expect(errors).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('binds state-local input on reconnect and releases it on exit and disposal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

    try {
      const source: Definition = {
        name: 'local-timeout',
        layers: [
          {
            name: 'phase',
            targets: [],
            initialState: 'waiting',
            states: [
              {
                name: 'waiting',
                targets: [],
                letBindings: [
                  {
                    name: 'expired',
                    initializer: {
                      kind: 'call',
                      function: 'timeout',
                      arguments: [
                        { name: 'when', value: { kind: 'boolean', value: true } },
                        { name: 'duration', value: { kind: 'number', value: 20 } },
                      ],
                    },
                  },
                ],
              },
              { name: 'done', targets: [] },
            ],
            transitions: [
              {
                from: 'waiting',
                to: 'done',
                when: { kind: 'reference', path: ['expired'] },
                transition: { targets: [] },
              },
              {
                from: 'done',
                to: 'waiting',
                when: { kind: 'boolean', value: true },
                transition: { targets: [] },
              },
            ],
          },
        ],
      }

      const { runtime, errors } = setup(source, {})
      runtime.environment.clearBindings()()

      expect(runtime.composition.states.phase).toBe('waiting')

      await vi.advanceTimersByTimeAsync(20)

      expect(runtime.composition.states.phase).toBe('done')
      expect(vi.getTimerCount()).toBe(0)

      runtime.updateParameters({})

      expect(runtime.composition.states.phase).toBe('waiting')
      expect(vi.getTimerCount()).toBe(1)

      runtime.dispose()

      expect(vi.getTimerCount()).toBe(0)
      expect(errors).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes persistent layout without replaying an accepted directional transition', () => {
    const axes = { x: true, y: true, width: false, height: false }
    const spring = { kind: 'spring-duration', durationMs: 500, bounce: 0.1 } as const
    const instant = { kind: 'tween', durationMs: 0, easing: 'linear' } as const
    const source: Definition = {
      name: 'layout-timing',
      parameters: [{ name: 'enabled', type: 'boolean' }],
      layers: [
        {
          name: 'phase',
          initialState: 'off',
          timing: spring,
          targets: [{ name: 'box', properties: [{ kind: 'layout', name: '$layout', axes }] }],
          states: [
            { name: 'off', targets: [] },
            { name: 'on', targets: [] },
          ],
          transitions: [
            {
              from: 'off',
              to: 'on',
              when: { kind: 'reference', path: ['enabled'] },
              transition: { timing: instant, targets: [] },
            },
          ],
        },
      ],
    }
    const { runtime, plans, errors } = setup(source)

    runtime.updateParameters({ enabled: true })

    const [persistent] = resolveLayoutConfigurations(
      runtime.definition,
      runtime.environment.values(),
      runtime.composition,
    )

    expect(plans[0].resolution.layout?.[0].timing).toEqual(instant)
    expect(persistent.timing).toEqual(spring)
    expect(runtime.composition.states.phase).toBe('on')
    expect(persistent.timingSource?.transition).toBeUndefined()
    expect(errors).toEqual([])
  })

  it('requests presentation after terminal writes', () => {
    const { runtime, plans, observations, errors } = setup()

    runtime.updateParameters({ enabled: true })

    expect(plans).toHaveLength(1)
    expect(plans[0].writes).toEqual([{ receiver: 3, property: 'opacity', value: '1' }])
    expect(observations).toEqual([0.4])
    expect(runtime.composition.layers.active).toBe(true)
    expect(errors).toEqual([])

    runtime.dispose()
  })

  it('accepts composition only when execution has prepared the complete plan', () => {
    const { runtime, execution, errors } = setup()
    const before = runtime.composition
    const failure = new Error('Native effect preparation failed')
    const update = vi.fn<() => void>()
    runtime.onUpdate = update
    execution.applyPlan = (plan) => {
      expect(plan.resolution.composition.layers.active).toBe(true)
      expect(runtime.composition).toEqual(before)

      throw failure
    }

    runtime.updateParameters({ enabled: true })

    expect(runtime.composition).toEqual(before)
    expect(update).not.toHaveBeenCalled()
    expect(errors).toEqual([expect.objectContaining({ error: failure })])

    runtime.dispose()
  })

  it.each([false, true])(
    'keeps candidate resources alive through transformation, then releases them when rejected=%s',
    (reject) => {
      const { runtime } = setup()
      const failure = new Error('Candidate validation failed')
      const dispose = vi.fn<() => void>()
      const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
        value: 1,
        bind: () => () => {},
        prepareUpdate: () => ({ value: 1, commit() {}, discard() {} }),
        dispose,
      })
      const candidate: Definition = {
        name: 'candidate',
        layers: [],
        letBindings: [
          {
            name: 'resource',
            initializer: { kind: 'call', function: 'createResource', arguments: [] },
          },
        ],
      }
      const before = runtime.composition

      try {
        const evaluate = () =>
          evaluateCandidate(runtime, runtimeFeatures, candidate, (values) => {
            expect(dispose).not.toHaveBeenCalled()

            if (reject) {
              throw failure
            }

            return values.resource
          })

        let result: unknown
        let caught: unknown

        try {
          result = evaluate()
        } catch (error) {
          caught = error
        }

        expect(caught).toBe(reject ? failure : undefined)
        expect(result).toBe(reject ? undefined : 1)
        expect(dispose).toHaveBeenCalledTimes(1)
        expect(runtime.definition).toBe(definition)
        expect(runtime.composition).toEqual(before)
      } finally {
        runtime.dispose()
        factory.mockRestore()
      }
    },
  )

  it.each([false, true])(
    'propagates cleanup failure and preserves validation cause when rejected=%s',
    (reject) => {
      const { runtime, errors } = setup()
      const failure = new Error('Candidate validation failed')
      const cleanup = new Error('Candidate disposal failed')
      const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
        value: 1,
        bind: () => () => {},
        prepareUpdate: () => ({ value: 1, commit() {}, discard() {} }),
        dispose() {
          throw cleanup
        },
      })
      const candidate: Definition = {
        name: 'cleanup-candidate',
        layers: [],
        letBindings: [
          {
            name: 'resource',
            initializer: { kind: 'call', function: 'createResource', arguments: [] },
          },
        ],
      }

      try {
        const evaluate = () =>
          evaluateCandidate(runtime, runtimeFeatures, candidate, () => {
            if (reject) {
              throw failure
            }

            return 1
          })
        let caught: unknown

        try {
          evaluate()
        } catch (error) {
          caught = error
        }

        expect(caught).toEqual(
          reject
            ? new AggregateError([failure, cleanup], 'Could not discard failed call evaluation', {
                cause: failure,
              })
            : cleanup,
        )
        expect(errors).toEqual([])
      } finally {
        runtime.dispose()
        factory.mockRestore()
      }
    },
  )

  it('keeps borrowed live calls owned when candidate transformation rejects', () => {
    const dispose = vi.fn<() => void>()
    const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
      value: 1,
      bind: () => () => {},
      prepareUpdate: () => ({ value: 1, commit() {}, discard() {} }),
      dispose,
    })
    const source: Definition = {
      name: 'borrowed-candidate',
      layers: [],
      letBindings: [
        {
          name: 'resource',
          initializer: { kind: 'call', function: 'createResource', arguments: [] },
        },
      ],
    }
    const { runtime } = setup(source, {})
    const failure = new Error('Candidate rejected')

    try {
      expect(() =>
        evaluateCandidate(runtime, runtimeFeatures, source, () => {
          throw failure
        }),
      ).toThrow(failure)
      expect(factory).toHaveBeenCalledTimes(1)
      expect(dispose).not.toHaveBeenCalled()

      runtime.dispose()

      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      runtime.dispose()
      factory.mockRestore()
    }
  })

  it('finishes logical and executor teardown and preserves both call and executor failures', () => {
    const failure = new Error('Call disposal failed')
    const browserFailure = new Error('Executor disposal failed')
    const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
      value: 1,
      bind: () => () => {},
      prepareUpdate: () => ({ value: 1, commit() {}, discard() {} }),
      dispose() {
        throw failure
      },
    })
    const source: Definition = {
      name: 'teardown',
      layers: [],
      letBindings: [
        { name: 'value', initializer: { kind: 'call', function: 'resource', arguments: [] } },
      ],
    }
    const { runtime, execution } = setup(source, {})
    const dispose = vi.fn<() => void>(() => {
      throw browserFailure
    })
    execution.dispose = dispose
    runtime.onEvent = vi.fn<(name: string) => void>()
    runtime.onUpdate = vi.fn<() => void>()

    try {
      expect(() => runtime.dispose()).toThrow(
        new AggregateError([failure, browserFailure], 'Could not release resources', {
          cause: failure,
        }),
      )
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(runtime.onEvent).toBeUndefined()
      expect(runtime.onUpdate).toBeUndefined()
      expect(runtime.isDisposed).toBe(true)

      runtime.dispose()
      runtime.updateParameters({})

      expect(runtime.definition).toBe(source)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      factory.mockRestore()
    }
  })

  it.each([false, true])(
    'releases initialized calls and preserves the startup failure when cleanup fails=%s',
    (cleanupFails) => {
      const { runtime: previous, execution, errors } = setup()
      previous.dispose()

      const failure = new Error('Controller configuration failed')
      const cleanupFailure = new Error('Call cleanup failed')
      const dispose = vi.fn<() => void>(() => {
        if (cleanupFails) {
          throw cleanupFailure
        }
      })
      const factory = vi.spyOn(functions, 'callBuiltin').mockReturnValue({
        value: 1,
        bind: () => () => {},
        prepareUpdate: () => {
          throw new Error('No updates during initialization')
        },
        dispose,
      })
      execution.configureFeatures = () => {
        throw failure
      }
      const source: Definition = {
        name: 'startup-failure',
        layers: [],
        letBindings: [
          { name: 'value', initializer: { kind: 'call', function: 'source', arguments: [] } },
        ],
      }

      try {
        expect(() =>
          createRuntime(execution, source, {}, (diagnostic) => errors.push(diagnostic)),
        ).toThrow(failure)
        expect(dispose).toHaveBeenCalledTimes(1)

        const expectedErrors = cleanupFails
          ? [
              {
                code: 'runtime.initialization-cleanup',
                message: String(cleanupFailure),
                error: cleanupFailure,
              },
            ]
          : []

        expect(errors).toEqual(expectedErrors)
        expect(errors[0]?.error).toBe(cleanupFails ? cleanupFailure : undefined)
      } finally {
        factory.mockRestore()
      }
    },
  )
})

const eventDefinition: Definition = {
  name: 'event',
  parameters: [{ name: 'ready', type: 'boolean' }],
  layers: [{ name: 'idle', targets: [] }],
  events: [{ name: 'dismiss', when: { kind: 'reference', path: ['ready'] } }],
}

function createEventRuntime(ready: boolean, source = eventDefinition) {
  return setup(source, { ready }).runtime
}

describe('conditional event edges', () => {
  it.each([
    { initial: false, values: [false, true, true, false, true], counts: [0, 1, 1, 1, 2] },
    { initial: true, values: [true, false, true, true, false, true], counts: [0, 0, 1, 1, 1, 2] },
  ])(
    'emits only rising edges when the initial condition is $initial',
    ({ initial, values, counts }) => {
      const runtime = createEventRuntime(initial)
      const emitted: string[] = []
      runtime.onEvent = (name) => emitted.push(name)

      const observed = values.map((ready) => {
        runtime.updateParameters({ ready })
        return emitted.length
      })

      expect(observed).toEqual(counts)
      expect(emitted).toEqual(['dismiss', 'dismiss'])
      expect(runtime.composition).toEqual({ layers: { idle: true }, states: {} })
    },
  )

  it('tracks sibling Motion runtimes independently', () => {
    const first = createEventRuntime(false)
    const second = createEventRuntime(false)
    const emitted: string[] = []
    first.onEvent = (name) => emitted.push('first:' + name)
    second.onEvent = (name) => emitted.push('second:' + name)

    first.updateParameters({ ready: true })
    second.updateParameters({ ready: true })
    first.updateParameters({ ready: true })
    second.updateParameters({ ready: true })

    expect(emitted).toEqual(['first:dismiss', 'second:dismiss'])
  })

  it('tracks multiple conditions independently without changing visual state', () => {
    const runtime = createEventRuntime(true, {
      ...eventDefinition,
      events: [
        ...eventDefinition.events!,
        {
          name: 'reset',
          when: { kind: 'unary', operator: '!', operand: { kind: 'reference', path: ['ready'] } },
        },
      ],
    })
    const emitted: string[] = []
    runtime.onEvent = (name) => emitted.push(name)

    runtime.updateParameters({ ready: false })
    runtime.updateParameters({ ready: false })
    runtime.updateParameters({ ready: true })

    expect(emitted).toEqual(['reset', 'dismiss'])
    expect(runtime.composition).toEqual({ layers: { idle: true }, states: {} })
  })
})

describe('event lifecycle', () => {
  it('drops listener input queued before synchronous disposal', async () => {
    const { runtime, plans, errors } = setup(eventDefinition, { ready: false })
    runtime.onEvent = () => runtime.updateParameters({ ready: false })

    runtime.updateParameters({ ready: true })
    runtime.dispose()

    await Promise.resolve()

    expect(plans).toHaveLength(1)
    expect(errors).toEqual([])
  })

  it('does not emit after disposal', () => {
    const runtime = createEventRuntime(false)
    const emitted: string[] = []
    runtime.onEvent = (name) => emitted.push(name)

    runtime.dispose()
    runtime.updateParameters({ ready: true })

    expect(emitted).toEqual([])
    expect(runtime.onEvent).toBeUndefined()
  })
})

describe('composition snapshots', () => {
  const layered: Definition = {
    ...eventDefinition,

    layers: [
      { name: 'visible', when: { kind: 'reference', path: ['ready'] }, targets: [] },
      {
        name: 'history',
        targets: [],
        initialState: 'idle',
        states: [
          { name: 'idle', targets: [] },
          { name: 'done', targets: [] },
        ],
        transitions: [
          {
            from: 'idle',
            to: 'done',
            when: { kind: 'reference', path: ['ready'] },
            transition: { targets: [] },
          },
        ],
      },
    ],
  }

  it('reads retained machine history and current ordinary layer activation', () => {
    const runtime = createEventRuntime(false, layered)

    expect(runtime.composition).toEqual({
      layers: { visible: false },
      states: { history: 'idle' },
    })

    runtime.updateParameters({ ready: true })
    runtime.updateParameters({ ready: false })

    expect(runtime.composition).toEqual({
      layers: { visible: false },
      states: { history: 'done' },
    })
  })

  it('isolates returned snapshots and runtimes', () => {
    const first = createEventRuntime(true, layered)
    const second = createEventRuntime(false, layered)
    const snapshot = first.composition

    expect(snapshot).toBeDefined()

    Object.assign(snapshot.layers, { visible: false })
    Object.assign(snapshot.states, { history: 'idle' })

    expect(first.composition).toEqual({
      layers: { visible: true },
      states: { history: 'done' },
    })
    expect(second.composition).toEqual({
      layers: { visible: false },
      states: { history: 'idle' },
    })
  })
})
