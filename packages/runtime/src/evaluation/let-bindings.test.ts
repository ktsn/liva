import { createEventValue, type ReactiveNotification } from './events.ts'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { evaluate } from './expression.ts'
import { LetBindingGraph, targetValues } from './let-bindings.ts'
import { controllerAddresses } from '../features/controller/controller-addresses.ts'
import { EvaluationFixture } from '../features/reactive/__test__/evaluation.ts'
import { propertyController } from '../motion/controllers.ts'
import * as functions from '../__test__/helpers/builtins.ts'
import type { ReactiveCall, ReactiveSubscription, RuntimeValue } from './reactive-value.ts'
import {
  decodeBundle,
  type Expression,
  type LetBinding,
  type Target,
  type Property,
} from '../model/definition.ts'
import cardFixture from '../../../../fixtures/card.json'

it('evaluates forward dependencies and keeps failed evaluations out of committed snapshots', () => {
  const definitions: LetBinding[] = [
    {
      name: 'result',
      initializer: {
        kind: 'binary',
        operator: '/',
        left: { kind: 'reference', path: ['doubled'] },
        right: { kind: 'reference', path: ['divisor'] },
      },
    },
    {
      name: 'doubled',
      initializer: {
        kind: 'binary',
        operator: '*',
        left: { kind: 'reference', path: ['progress'] },
        right: { kind: 'number', value: 2 },
      },
    },
    { name: 'label', initializer: { kind: 'string', value: 'ready' } },
    {
      name: 'enabled',
      initializer: { kind: 'unary', operator: '!', operand: { kind: 'boolean', value: false } },
    },
  ]
  const graph = new EvaluationFixture(definitions, { progress: 3, divisor: 2 })
  const values = graph.evaluate({ progress: 3, divisor: 2 })

  expect(values).toEqual({
    progress: 3,
    divisor: 2,
    doubled: 6,
    result: 3,
    label: 'ready',
    enabled: true,
  })
  expect(() => graph.evaluate({ ...values, progress: 4, divisor: 0 })).toThrow('finite')
  expect(values.result).toBe(3)
  expect(graph.evaluate({ ...values, progress: 5 }).result).toBe(5)
})

it('detects dependency cycles in externally supplied definitions', () => {
  const definitions: LetBinding[] = [
    { name: 'first', initializer: { kind: 'reference', path: ['second'] } },
    { name: 'second', initializer: { kind: 'reference', path: ['first'] } },
  ]

  expect(() => new EvaluationFixture(definitions, {})).toThrow('Cyclic let binding dependency')
})

it('resolves a declared target in a let initializer', () => {
  const definition = decodeBundle(JSON.stringify(cardFixture)).definitions[0]
  const inputs = targetValues(definition)
  // The card fixture declares let bindings for the drag source.
  const bindings = definition.letBindings!
  const graph = new EvaluationFixture(bindings, inputs)

  expect(graph.evaluate(inputs).movement).toMatchObject({
    active: false,
    released: false,
    offset: { x: 0, y: 0 },
  })
  expect(() => new EvaluationFixture(bindings, {})).toThrow('Unknown variable reference: body')
})

it('keeps target and drag event identities local to each Motion', () => {
  const definition = decodeBundle(JSON.stringify(cardFixture)).definitions[0]
  const firstInputs = targetValues(definition)
  const secondInputs = targetValues(definition)
  // The card fixture declares let bindings for the drag source.
  const bindings = definition.letBindings!
  const first = new EvaluationFixture(bindings, firstInputs)
  const second = new EvaluationFixture(bindings, secondInputs)
  const release: Expression = { kind: 'reference', path: ['movement', 'release'] }

  const firstRelease = evaluate(release, first.evaluate(firstInputs))
  const secondRelease = evaluate(release, second.evaluate(secondInputs))

  expect(firstInputs.body).not.toBe(secondInputs.body)
  expect(evaluate(release, first.evaluate(firstInputs))).toBe(firstRelease)
  expect(secondRelease).not.toBe(firstRelease)
})

it('retains call handles for matching arguments and resolves changed target aliases on replacement', () => {
  const definitions: LetBinding[] = [
    {
      name: 'movement',
      initializer: {
        kind: 'call',
        function: 'drag',
        arguments: [{ name: 'target', value: { kind: 'reference', path: ['selected'] } }],
      },
    },
    { name: 'selected', initializer: { kind: 'reference', path: ['body'] } },
    { name: 'alias', initializer: { kind: 'reference', path: ['movement'] } },
  ]
  const variables = { body: { name: 'body' }, other: { name: 'other' } }
  const graph = new EvaluationFixture(definitions, variables)
  const first = graph.evaluate(variables)
  const retained = new EvaluationFixture(definitions, variables, graph).evaluate(variables)
  const changed = new EvaluationFixture(
    [
      definitions[0],
      { name: 'selected', initializer: { kind: 'reference', path: ['other'] } },
      definitions[2],
    ],
    variables,
    graph,
  ).evaluate(variables)

  expect(first.alias).toBe(first.movement)
  expect(retained.selected).toBe(variables.body)
  expect(changed.selected).toBe(variables.other)
  expect(typeof first.movement).toBe('object')

  if (
    typeof first.movement !== 'object' ||
    typeof retained.movement !== 'object' ||
    typeof changed.movement !== 'object'
  )
    throw new Error('Expected drag records')

  expect(retained.movement.offset).toBe(first.movement.offset)
  expect(changed.movement.offset).not.toBe(first.movement.offset)
})

function controllerTargets(
  name = 'self',
  property = 'width',
  alias = 'movement',
): Target<Property>[] {
  return [
    {
      name,
      properties: [
        {
          name: property,
          value: { kind: 'binding', expression: { kind: 'reference', path: [alias] } },
        },
      ],
    },
  ]
}

const controllerDefinitions: LetBinding[] = [
  { name: 'alias', initializer: { kind: 'reference', path: ['middle'] } },
  { name: 'middle', initializer: { kind: 'reference', path: ['movement'] } },
  { name: 'unused', initializer: { kind: 'reference', path: ['movement'] } },
  {
    name: 'movement',
    initializer: {
      kind: 'call',
      function: 'link',
      arguments: [{ name: 'input', value: { kind: 'number', value: 0 } }],
    },
  },
]

it.each([
  ['target', controllerTargets('other')],
  ['property', controllerTargets('self', 'height')],
  ['removed binding', []],
])('replaces a controller when its %s changes through forward aliases', (_name, targets) => {
  const graph = new EvaluationFixture(
    controllerDefinitions,
    {},
    undefined,
    controllerTargets('self', 'width', 'alias'),
  )
  const initial = propertyController(graph.evaluate({}).movement)

  const replacement = new EvaluationFixture(controllerDefinitions, {}, graph, targets)
  graph.dispose(replacement)

  expect(propertyController(replacement.evaluate({}).movement)).not.toBe(initial)

  replacement.dispose()
})

it('replaces an unbound call when it acquires a receiving address', () => {
  const graph = new EvaluationFixture(controllerDefinitions, {})
  const initial = propertyController(graph.evaluate({}).movement)

  const replacement = new EvaluationFixture(controllerDefinitions, {}, graph, controllerTargets())
  graph.dispose(replacement)

  expect(propertyController(replacement.evaluate({}).movement)).not.toBe(initial)

  replacement.dispose()
})

it('retains a controller when aliases and duplicate bindings still select the same address', () => {
  const graph = new EvaluationFixture(
    controllerDefinitions,
    {},
    undefined,
    controllerTargets('self', 'width', 'alias'),
  )
  const initial = propertyController(graph.evaluate({}).movement)
  const targets = [...controllerTargets(), ...controllerTargets('self', 'width', 'middle')]

  const replacement = new EvaluationFixture(controllerDefinitions, {}, graph, targets)
  graph.dispose(replacement)

  expect(propertyController(replacement.evaluate({}).movement)).toBe(initial)

  replacement.dispose()
})

afterEach(() => vi.restoreAllMocks())

it('recomputes ordinary function results only when their argument values change', () => {
  const invoke = vi
    .spyOn(functions, 'callBuiltin')
    .mockImplementation((_name, args) => Number(args.value) * 2)
  const definitions: LetBinding[] = [
    {
      name: 'result',
      initializer: {
        kind: 'call',
        function: 'double',
        arguments: [
          {
            name: 'value',
            value: {
              kind: 'call',
              function: 'double',
              arguments: [{ name: 'value', value: { kind: 'reference', path: ['progress'] } }],
            },
          },
        ],
      },
    },
  ]
  const graph = new EvaluationFixture(definitions, { progress: 3 })

  expect(graph.evaluate({ progress: 3 }).result).toBe(12)
  expect(graph.evaluate({ progress: 3, unrelated: 9 }).result).toBe(12)
  expect(invoke).toHaveBeenCalledTimes(2)

  expect(graph.evaluate({ progress: 4 }).result).toBe(16)
  expect(invoke).toHaveBeenCalledTimes(4)
})

it('reads retained subscriptions and recomputes dependent ordinary calls', () => {
  let current = 3
  let notify: ((value: RuntimeValue) => void) | undefined
  const cleanup = vi.fn<() => void>()
  const bind = vi.fn<ReactiveSubscription['bind']>((_targets, update) => {
    notify = update
    return cleanup
  })
  const subscription: ReactiveSubscription = {
    get value() {
      return current
    },
    bind,
  }
  const invoke = vi
    .spyOn(functions, 'callBuiltin')
    .mockImplementation((name, args) =>
      name === 'observe' ? subscription : { value: Number(args.value) * 2 },
    )
  const graph = new EvaluationFixture(
    [
      {
        name: 'result',
        initializer: {
          kind: 'call',
          function: 'record',
          arguments: [
            {
              name: 'value',
              value: {
                kind: 'call',
                function: 'observe',
                arguments: [],
              },
            },
          ],
        },
      },
    ],
    {},
  )
  let values = graph.evaluate({})
  const cleanups = graph.bind(new Map(), () => {
    values = graph.evaluate({})
  })

  expect(values.result).toEqual({ value: 6 })
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(bind).toHaveBeenCalledTimes(1)

  current = 5
  notify?.(current)
  expect(values.result).toEqual({ value: 10 })
  expect(invoke.mock.calls.map(([name]) => name)).toEqual(['observe', 'record', 'record'])
  expect(bind).toHaveBeenCalledTimes(1)

  for (const dispose of cleanups) dispose()
  expect(cleanup).toHaveBeenCalledTimes(1)
})

it('switches between ordinary values and subscriptions based on each returned result', () => {
  const cleanup = vi.fn<() => void>()
  const bind = vi.fn<ReactiveSubscription['bind']>(() => cleanup)
  const invoke = vi
    .spyOn(functions, 'callBuiltin')
    .mockImplementation((_name, args) => (args.enabled ? { value: 7, bind } : 2))
  const graph = new EvaluationFixture(
    [
      {
        name: 'result',
        initializer: {
          kind: 'call',
          function: 'choose',
          arguments: [{ name: 'enabled', value: { kind: 'reference', path: ['enabled'] } }],
        },
      },
    ],
    { enabled: false },
  )
  const cleanups = graph.bind(new Map(), () => {})

  expect(graph.evaluate({ enabled: false }).result).toBe(2)
  expect(bind).not.toHaveBeenCalled()
  expect(graph.evaluate({ enabled: true }).result).toBe(7)
  expect(bind).toHaveBeenCalledTimes(1)
  expect(graph.evaluate({ enabled: true }).result).toBe(7)
  expect(invoke).toHaveBeenCalledTimes(2)

  expect(graph.evaluate({ enabled: false }).result).toBe(2)
  expect(cleanup).toHaveBeenCalledTimes(1)

  for (const dispose of cleanups) dispose()
  expect(cleanup).toHaveBeenCalledTimes(1)
})

it('keeps subscription call sites distinct as logical branches become inactive', () => {
  let firstValue = false
  const firstCleanup = vi.fn<() => void>()
  const secondCleanup = vi.fn<() => void>()
  const firstBind = vi.fn<ReactiveSubscription['bind']>(() => firstCleanup)
  const secondBind = vi.fn<ReactiveSubscription['bind']>(() => secondCleanup)
  const invoke = vi.spyOn(functions, 'callBuiltin').mockImplementation((name) =>
    name === 'first'
      ? {
          get value() {
            return firstValue
          },
          bind: firstBind,
        }
      : { value: true, bind: secondBind },
  )
  const graph = new EvaluationFixture(
    [
      {
        name: 'result',
        initializer: {
          kind: 'binary',
          operator: '||',
          left: {
            kind: 'binary',
            operator: '&&',
            left: { kind: 'reference', path: ['enabled'] },
            right: { kind: 'call', function: 'first', arguments: [] },
          },
          right: { kind: 'call', function: 'second', arguments: [] },
        },
      },
    ],
    { enabled: true },
  )
  const cleanups = graph.bind(new Map(), () => {})

  firstValue = true
  expect(graph.evaluate({ enabled: true }).result).toBe(true)
  expect(secondCleanup).toHaveBeenCalledTimes(1)
  expect(firstCleanup).not.toHaveBeenCalled()

  expect(graph.evaluate({ enabled: false }).result).toBe(true)
  expect(firstCleanup).toHaveBeenCalledTimes(1)
  expect(invoke.mock.calls.map(([name]) => name)).toEqual(['first', 'second', 'second'])
  expect(secondBind).toHaveBeenCalledTimes(2)

  for (const dispose of cleanups) dispose()
  expect(secondCleanup).toHaveBeenCalledTimes(2)
})

it('does not commit ordinary call caches when a later initializer fails', () => {
  const invoke = vi.spyOn(functions, 'callBuiltin').mockImplementation((_name, args) => args.value)
  const graph = new EvaluationFixture(
    [
      {
        name: 'value',
        initializer: {
          kind: 'call',
          function: 'identity',
          arguments: [{ name: 'value', value: { kind: 'reference', path: ['input'] } }],
        },
      },
      {
        name: 'ratio',
        initializer: {
          kind: 'binary',
          operator: '/',
          left: { kind: 'reference', path: ['value'] },
          right: { kind: 'reference', path: ['divisor'] },
        },
      },
    ],
    { input: 2, divisor: 1 },
  )

  expect(() => graph.evaluate({ input: 3, divisor: 0 })).toThrow('finite')
  expect(graph.evaluate({ input: 2, divisor: 1 }).ratio).toBe(2)
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(graph.evaluate({ input: 3, divisor: 1 }).ratio).toBe(3)
  expect(invoke).toHaveBeenCalledTimes(3)
})

it('rolls back newly bound subscriptions when a later subscription cannot bind', () => {
  const active = new Set<string>()

  vi.spyOn(functions, 'callBuiltin').mockImplementation((name) => ({
    value: true,
    bind() {
      if (name === 'failing') throw new Error('Binding failed')

      active.add(name)
      return () => active.delete(name)
    },
  }))

  const definitions: LetBinding[] = ['first', 'failing'].map((name) => ({
    name: `${name}Value`,
    initializer: {
      kind: 'binary',
      operator: '&&',
      left: { kind: 'reference', path: ['enabled'] },
      right: { kind: 'call', function: name, arguments: [] },
    },
  }))
  const graph = new EvaluationFixture(definitions, { enabled: false })
  const cleanups = graph.bind(new Map(), () => {})

  expect(() => graph.evaluate({ enabled: true })).toThrow('Binding failed')
  expect(active.size).toBe(0)
  expect(graph.evaluate({ enabled: false })).toMatchObject({
    firstValue: false,
    failingValue: false,
  })

  for (const cleanup of cleanups) cleanup()
})

it('keeps the current binding active when an older binding is disposed twice', () => {
  const graph = new EvaluationFixture([], {})
  const [oldCleanup] = graph.bind(new Map(), () => {})
  const [currentCleanup] = graph.bind(new Map(), () => {})

  oldCleanup()
  oldCleanup()

  expect(graph.evaluate({ value: 1 })).toEqual({ value: 1 })

  currentCleanup()
  currentCleanup()
})

it('resolves later declarations before invoking a shadowed function name', () => {
  const invoke = vi.spyOn(functions, 'callBuiltin')
  const definitions: LetBinding[] = [
    { name: 'value', initializer: { kind: 'call', function: 'drag', arguments: [] } },
    { name: 'drag', initializer: { kind: 'number', value: 1 } },
  ]

  expect(() => new EvaluationFixture(definitions, {})).toThrow('Value is not callable: drag')
  expect(invoke).not.toHaveBeenCalled()
})

function eventGraphWithCommitNotifications() {
  const event = createEventValue()
  let value: RuntimeValue = { event, offset: 0 }
  let publish: Parameters<ReactiveSubscription['bind']>[1] | undefined
  const source: ReactiveCall = {
    get value() {
      return value
    },
    bind(_targets, update) {
      publish = update

      return () => {
        publish = undefined
      }
    },
    prepareUpdate(args) {
      return {
        value: { event, offset: args.offset },
        discard() {},
        commit() {
          for (const offset of [1, 2]) {
            value = { event, offset }
            publish?.(value, { time: offset * 10, event, snapshots: new Map([[source, value]]) })
          }
        },
      }
    },
    dispose() {},
  }
  vi.spyOn(functions, 'callBuiltin').mockReturnValue(source)
  const graph = new EvaluationFixture(
    [
      {
        name: 'source',
        initializer: {
          kind: 'call',
          function: 'eventSource',
          arguments: [{ name: 'offset', value: { kind: 'reference', path: ['offset'] } }],
        },
      },
    ],
    { offset: 0 },
  )
  const notifications: ReactiveNotification[] = []
  const observe = (notification?: ReactiveNotification) => {
    if (notification) notifications.push(notification)
  }
  let cleanups = graph.bind(new Map(), observe)

  function unbind() {
    for (const cleanup of cleanups) cleanup()

    cleanups = []
  }

  return {
    graph,
    event,
    source,
    notifications,
    unbind,
    rebind() {
      unbind()
      cleanups = graph.bind(new Map(), observe)
    },
    publish(offset: number) {
      value = { event, offset }
      publish?.(value, { time: offset * 10, event, snapshots: new Map([[source, value]]) })
    },
    dispose() {
      unbind()
      graph.dispose()
    },
  }
}

function eventSnapshots(binding: ReturnType<typeof eventGraphWithCommitNotifications>) {
  return binding.notifications.map((notification) => notification.snapshots.get(binding.source))
}

it.each(['deliver', 'unbind'] as const)(
  'serializes distinct occurrences published during commit and suppresses obsolete delivery: %s',
  async (mode) => {
    const binding = eventGraphWithCommitNotifications()

    binding.graph.evaluate({ offset: 1 })

    expect(binding.notifications).toEqual([])

    if (mode === 'unbind') binding.unbind()

    await Promise.resolve()

    const offsets = mode === 'deliver' ? [1, 2] : []

    expect(eventSnapshots(binding)).toEqual(
      offsets.map((offset) => ({ event: binding.event, offset })),
    )

    binding.dispose()
  },
)

it.each(['deliver', 'rebind', 'dispose'] as const)(
  'keeps later occurrences behind commit-time events with binding lifecycle=%s',
  async (mode) => {
    const binding = eventGraphWithCommitNotifications()
    binding.graph.evaluate({ offset: 1 })

    if (mode === 'rebind') binding.rebind()
    if (mode === 'dispose') binding.dispose()

    binding.publish(3)

    await Promise.resolve()
    await Promise.resolve()

    const offsets = mode === 'deliver' ? [1, 2, 3] : mode === 'rebind' ? [3] : []

    expect(eventSnapshots(binding)).toEqual(
      offsets.map((offset) => ({ event: binding.event, offset })),
    )

    binding.dispose()
  },
)

it.each([
  'initial bind',
  'evaluation',
  'evaluation with pending event',
  'rebind with pending event',
] as const)('discards events from failed subscription work during %s', async (phase) => {
  const event = createEventValue()
  const failure = new Error('Rejected candidate binding')
  let bindingAttempt = 0
  let publishOrdinary: (() => void) | undefined
  vi.spyOn(functions, 'callBuiltin').mockImplementation((name, args) => {
    const revision = Number(args.revision)
    const value = { event, revision }
    const source: ReactiveSubscription = {
      value,
      bind(_targets, publish) {
        if (name === 'first') bindingAttempt++

        if (name === 'first' && revision === 0 && bindingAttempt === 1) {
          publishOrdinary = () => publish(value)
        }

        if (
          name === 'second' &&
          (revision === 1 || (phase === 'rebind with pending event' && bindingAttempt === 2))
        )
          throw failure

        if (name === 'first' && (revision === 1 || phase.includes('pending event'))) {
          publish(value, {
            time: (bindingAttempt - 1 + revision) * 10,
            event,
            snapshots: new Map([[source, value]]),
          })
        }

        return () => {}
      },
    }
    return source
  })
  const definitions: LetBinding[] = ['first', 'second'].map((name) => ({
    name: `observed${name}`,
    initializer: {
      kind: 'call',
      function: name,
      arguments: [{ name: 'revision', value: { kind: 'reference', path: ['revision'] } }],
    },
  }))
  const graph = new EvaluationFixture(definitions, { revision: phase === 'initial bind' ? 1 : 0 })
  const received: ReactiveNotification[] = []
  let ordinaryUpdates = 0
  const observe = (notification?: ReactiveNotification) => {
    if (notification) received.push(notification)
    else ordinaryUpdates++
  }

  if (phase !== 'initial bind') graph.bind(new Map(), observe)
  if (phase.includes('pending event')) publishOrdinary?.()

  const attempt =
    phase === 'initial bind' || phase === 'rebind with pending event'
      ? () => graph.bind(new Map(), observe)
      : () => graph.evaluate({ revision: 1 })

  expect(attempt).toThrow(failure)

  await Promise.resolve()
  await Promise.resolve()

  const expectedTimes = phase.includes('pending event') ? [0] : []

  expect(received.map((notification) => notification.time)).toEqual(expectedTimes)
  expect(ordinaryUpdates).toBe(phase.includes('pending event') ? 1 : 0)

  graph.dispose()
})

it('analyzes call sites without evaluation and uses only the operations supplied to each evaluation', () => {
  const builtin = vi.spyOn(functions, 'callBuiltin')
  const graph = new LetBindingGraph([
    {
      name: 'sample',
      initializer: {
        kind: 'call',
        function: 'sampleBuiltin',
        arguments: [],
      },
    },
  ])
  const first = { invoke: vi.fn<() => number>(() => 3) }
  const second = { invoke: vi.fn<() => number>(() => 7) }

  expect(builtin).not.toHaveBeenCalled()

  const value = graph.evaluate({}, first, (values) => Number(values.sample) * 2)
  const next = graph.evaluate({}, second)

  expect(value).toBe(6)
  expect(next.sample).toBe(7)
  expect(first.invoke).toHaveBeenCalledExactlyOnceWith('sample', 0, 'sampleBuiltin', {})
  expect(second.invoke).toHaveBeenCalledExactlyOnceWith('sample', 0, 'sampleBuiltin', {})
  expect(builtin).not.toHaveBeenCalled()
})

it('evaluates object fields with forward dependencies and nested reactive calls', () => {
  const bindings: LetBinding[] = [
    { name: 'selected', initializer: { kind: 'reference', path: ['config', 'value'] } },
    {
      name: 'config',
      initializer: {
        kind: 'object',
        properties: [
          { name: 'value', value: { kind: 'reference', path: ['later'] } },
          { name: '__proto__', value: { kind: 'string', value: 'own' } },
          {
            name: 'nested',
            value: {
              kind: 'object',
              properties: [
                {
                  name: 'ui',
                  value: {
                    kind: 'call',
                    function: 'interaction',
                    arguments: [{ name: 'target', value: { kind: 'reference', path: ['self'] } }],
                  },
                },
              ],
            },
          },
        ],
      },
    },
    { name: 'later', initializer: { kind: 'reference', path: ['input'] } },
  ]
  const inputs = { input: 'value', self: { name: 'self' } }
  const graph = new EvaluationFixture(bindings, inputs)
  try {
    const first = graph.evaluate(inputs)
    const second = graph.evaluate({ ...inputs, input: 'changed' })
    expect(first.selected).toBe('value')
    expect(second.selected).toBe('changed')
    expect(first.config).toHaveProperty('__proto__', 'own')
    expect(Object.isFrozen(first.config)).toBe(true)
    expect(first.config).toHaveProperty('nested.ui.hover', false)
    expect(first.config).toHaveProperty('value', 'value')
  } finally {
    graph.dispose()
  }
  expect(
    () =>
      new LetBindingGraph([
        {
          name: 'loop',
          initializer: {
            kind: 'object',
            properties: [{ name: 'again', value: { kind: 'reference', path: ['loop'] } }],
          },
        },
      ]),
  ).toThrow('Cyclic let binding dependency')
})

const siblingControllerBindings = (swap: boolean): LetBinding[] => [
  { name: 'first', initializer: { kind: 'reference', path: ['alias', swap ? 'b' : 'a'] } },
  { name: 'second', initializer: { kind: 'reference', path: ['alias', swap ? 'a' : 'b'] } },
  { name: 'alias', initializer: { kind: 'reference', path: ['config', 'nested'] } },
  {
    name: 'config',
    initializer: {
      kind: 'object',
      properties: [
        {
          name: 'nested',
          value: {
            kind: 'object',
            properties: [
              { name: 'a', value: { kind: 'reference', path: ['a'] } },
              { name: 'b', value: { kind: 'reference', path: ['b'] } },
            ],
          },
        },
      ],
    },
  },
  ...['a', 'b'].map((name): LetBinding => ({
    name,
    initializer: {
      kind: 'call',
      function: 'link',
      arguments: [{ name: 'input', value: { kind: 'number', value: 0 } }],
    },
  })),
]

it('tracks selected sibling controllers through nested object and forward aliases', () => {
  const targets = [
    ...controllerTargets('self', 'width', 'first'),
    ...controllerTargets('self', 'height', 'second'),
  ]
  const graph = new EvaluationFixture(siblingControllerBindings(false), {}, undefined, targets)
  const first = graph.evaluate({})
  const unchanged = new EvaluationFixture(siblingControllerBindings(false), {}, graph, targets)
  graph.dispose(unchanged)
  const retained = unchanged.evaluate({})
  expect(propertyController(retained.a)).toBe(propertyController(first.a))
  expect(propertyController(retained.b)).toBe(propertyController(first.b))
  const swapped = new EvaluationFixture(siblingControllerBindings(true), {}, unchanged, targets)
  unchanged.dispose(swapped)
  const changed = swapped.evaluate({})
  expect(propertyController(changed.a)).not.toBe(propertyController(first.a))
  expect(propertyController(changed.b)).not.toBe(propertyController(first.b))
  expect(swapped.graph.addresses.get('a')).toBe(
    JSON.stringify([JSON.stringify(['self', 'height'])]),
  )
  expect(swapped.graph.addresses.get('b')).toBe(JSON.stringify([JSON.stringify(['self', 'width'])]))
  swapped.dispose()
})

it('does not spread unresolved member attachments to unrelated object properties', () => {
  const graph = new LetBindingGraph(
    [
      {
        name: 'config',
        initializer: {
          kind: 'object',
          properties: [{ name: 'a', value: { kind: 'reference', path: ['external'] } }],
        },
      },
    ],
    (nodes) =>
      controllerAddresses(nodes, [
        {
          name: 'self',
          properties: [
            {
              name: 'width',
              value: {
                kind: 'binding',
                expression: { kind: 'reference', path: ['config', 'missing'] },
              },
            },
            {
              name: 'height',
              value: { kind: 'binding', expression: { kind: 'reference', path: ['external'] } },
            },
          ],
        },
      ]),
  )

  expect(graph.addresses.get('external')).toBe(JSON.stringify([JSON.stringify(['self', 'height'])]))
})
