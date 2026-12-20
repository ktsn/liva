import {
  assembleRuntime,
  nativeEffects,
  type RuntimeAssembly,
} from '../__test__/helpers/assembly.ts'
import { capturePresence } from '../__test__/helpers/presence.ts'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { Definition, Expression } from '../model/definition.ts'
import type { ReactiveSubscription, RuntimeValue } from '../evaluation/reactive-value.ts'
import { createEventValue, type ReactiveNotification } from '../evaluation/events.ts'
import { PresenceOperation } from '../features/presence/presence-operation.ts'
import type { RuntimeDiagnostic } from './execution-contracts.ts'
import { springMotion } from '../features/spring/property-motion.ts'
const sourceState = vi.hoisted<{ source?: ReactiveSubscription }>(() => ({}))

vi.mock('../__test__/helpers/builtins.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../__test__/helpers/builtins.ts')>()

  return {
    ...original,
    callBuiltin: (name: string, args: Readonly<Record<string, RuntimeValue>>) =>
      name === 'testSource' && sourceState.source
        ? sourceState.source
        : original.callBuiltin(name, args),
  }
})

const reference = (...path: string[]): Expression => ({ kind: 'reference', path })
const withReleaseProjection: (definition: Definition) => Definition = (definition) => ({
  ...definition,
  layers: definition.layers.map((layer) => ({
    ...layer,
    transitions: layer.transitions?.map((transition, index) =>
      index === 0
        ? {
            ...transition,
            when: {
              kind: 'binary',
              operator: '>=',
              left: {
                kind: 'binary',
                operator: '+',
                left: reference('movement', 'value', 'x'),
                right: {
                  kind: 'binary',
                  operator: '*',
                  left: reference('movement', 'velocity', 'x'),
                  right: { kind: 'number', value: 200 },
                },
              },
              right: { kind: 'number', value: 80 },
            },
          }
        : transition,
    ),
  })),
})

const instances: RuntimeAssembly[] = []
const elements: HTMLElement[] = []

function setup(
  transform: (definition: Definition) => Definition = (definition) => definition,
  inputs: Record<string, unknown> = {},
) {
  const release = createEventValue()
  const other = createEventValue()
  let current: RuntimeValue = { active: false, offset: 0, release, other }
  let notify: ((value: RuntimeValue, notification?: ReactiveNotification) => void) | undefined
  const source: ReactiveSubscription = {
    get value() {
      return current
    },
    bind(_targets, publish) {
      notify = publish

      return () => {
        notify = undefined
      }
    },
  }
  sourceState.source = source
  const definition: Definition = {
    name: 'events',
    events: [
      {
        name: 'crossed',
        when: {
          kind: 'binary',
          operator: '>=',
          left: reference('pointer', 'offset'),
          right: { kind: 'number', value: 80 },
        },
      },
    ],
    letBindings: [
      { name: 'pointer', initializer: { kind: 'call', function: 'testSource', arguments: [] } },
      {
        name: 'movement',
        initializer: {
          kind: 'call',
          function: 'link',
          arguments: [
            { name: 'input', value: reference('pointer', 'offset') },
            { name: 'component', value: { kind: 'string', value: 'x' } },
          ],
        },
      },
    ],
    layers: [
      {
        name: 'position',
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: 'translate',
                value: {
                  kind: 'literal',
                  value: '0px 0px',
                },
                timing: { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 },
              },
            ],
          },
        ],
        initialState: 'closed',
        states: [
          { name: 'closed', targets: [] },
          {
            name: 'open',
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: 'translate',
                    value: {
                      kind: 'literal',
                      value: '120px 0px',
                    },
                  },
                ],
              },
            ],
          },
          { name: 'next', targets: [] },
        ],
        transitions: [
          {
            from: 'closed',
            to: 'open',
            event: reference('pointer', 'release'),
            when: {
              kind: 'binary',
              operator: '>=',
              left: reference('movement', 'value', 'x'),
              right: { kind: 'number', value: 80 },
            },
            transition: { targets: [] },
          },
          {
            from: 'open',
            to: 'next',
            event: reference('pointer', 'release'),
            when: { kind: 'boolean', value: true },
            transition: { targets: [] },
          },
        ],
      },
      {
        name: 'dragging',
        when: reference('pointer', 'active'),
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: 'translate',
                value: {
                  kind: 'binding',
                  expression: reference('movement'),
                },
              },
            ],
          },
        ],
      },
    ],
  }
  const element = document.createElement('div')
  element.style.cssText = 'width:100px;height:50px;translate:0px 0px;'
  document.body.append(element)
  elements.push(element)
  const errors: RuntimeDiagnostic[] = []
  const instance = assembleRuntime(transform(definition), inputs, (error) => errors.push(error))
  instances.push(instance)
  instance.executor.bind([['self', element]])

  function update(active: boolean, offset: number, event = false) {
    current = Object.freeze({ active, offset, release, other })
    notify?.(current, {
      time: performance.now(),
      snapshots: new Map([[source, current]]),
      event: event ? release : undefined,
    })
  }

  return { instance, element, errors, update, release, other }
}

function setupOccurrences() {
  const event = reference('pointer', 'release')

  return setup((definition) => {
    const [position, dragging] = definition.layers
    const far = definition.events?.[0].when

    if (!far) {
      throw new Error('Expected a distance guard')
    }

    return {
      ...definition,
      events: [],
      layers: [
        {
          ...position,
          occurrences: [
            { event, name: 'released' },
            { event, name: 'started', state: 'closed' },
            { event, name: 'far', when: far },
          ],
        },
        dragging,
      ],
    }
  })
}

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.runtime.dispose()
  }

  for (const element of elements.splice(0)) {
    element.remove()
  }

  sourceState.source = undefined
})

describe('event snapshot transactions', () => {
  it('dispatches each occurrence against its snapshot after committing state and starting playback', async () => {
    const { instance, element, errors, update } = setupOccurrences()
    const received: string[] = []
    let runningAtDispatch = 0

    instance.runtime.onEvent = (name) => {
      received.push(`${name}:${instance.runtime.composition.states.position}`)

      if (received.length === 1) {
        runningAtDispatch = element.getAnimations().length
        update(false, 0, true)
        update(false, 90, true)
      }
    }

    update(true, 0)
    update(false, 100, true)

    expect(runningAtDispatch).toBe(1)
    expect(received).toEqual(['released:open', 'started:open', 'far:open'])

    await Promise.resolve()
    await Promise.resolve()

    expect(received.slice(3)).toEqual(['released:next', 'released:next', 'far:next'])
    expect(errors).toEqual([])
  })

  it('reads focus from the receiver when creating each handler scope', () => {
    const { instance, element, update, errors } = setup((definition) => ({
      ...definition,
      events: [],
      layers: [
        {
          ...definition.layers[0],
          occurrences: [
            {
              name: 'focused',
              event: reference('pointer', 'release'),
              letBindings: [
                {
                  name: 'ui',
                  initializer: {
                    kind: 'call',
                    function: 'interaction',
                    arguments: [{ name: 'target', value: reference('self') }],
                  },
                },
              ],
              when: reference('ui', 'focus'),
            },
          ],
        },
        definition.layers[1],
      ],
    }))
    const received: string[] = []
    instance.runtime.onEvent = (name) => received.push(name)
    element.tabIndex = 0

    update(false, 0, true)

    expect(received).toEqual([])

    element.focus()
    update(false, 0, true)

    expect(received).toEqual(['focused'])

    element.blur()
    update(false, 0, true)

    expect(received).toEqual(['focused'])
    expect(errors).toEqual([])
  })

  it('shares handler locals with transitions and evaluates them afresh on a later release', () => {
    const { instance, errors, update } = setup((definition) => {
      const [position, dragging] = definition.layers
      const first = position.transitions?.[0]

      if (!first) {
        throw new Error('Expected a release transition')
      }

      const event = reference('pointer', 'release')
      const letBindings = [{ name: 'distanceReached', initializer: first.when }]
      const when = reference('distanceReached')

      return {
        ...definition,
        events: [],
        layers: [
          {
            ...position,
            transitions: [{ ...first, letBindings, when }],
            occurrences: [{ name: 'opened', event, state: 'closed', letBindings, when }],
          },
          dragging,
        ],
      }
    })
    const events: string[] = []
    instance.runtime.onEvent = (name) => events.push(name)

    update(true, 0)
    update(false, 20, true)

    expect(instance.runtime.composition.states.position).toBe('closed')
    expect(events).toEqual([])

    update(true, 0)
    update(false, 100, true)

    expect(instance.runtime.composition.states.position).toBe('open')
    expect(events).toEqual(['opened'])
    expect(errors).toEqual([])
  })

  it('keeps simultaneous occurrences distinct and skips handlers in inactive layers', async () => {
    const { instance, update, errors, release, other } = setup((definition) => ({
      ...definition,
      events: [],
      layers: [
        ...definition.layers,
        {
          name: 'logging',
          targets: [],
          occurrences: [
            { event: reference('pointer', 'release'), name: 'observed' },
            { event: reference('pointer', 'other'), name: 'other' },
          ],
        },
        {
          name: 'inactive',
          when: { kind: 'boolean', value: false },
          targets: [],
          occurrences: [{ event: reference('pointer', 'release'), name: 'hidden' }],
        },
      ],
    }))
    const events: string[] = []
    const time = performance.now()
    const notify = (event: RuntimeValue) =>
      instance.runtime.environment.notify({
        event,
        time,
        snapshots: new Map(),
      })

    instance.runtime.onEvent = (name) => {
      events.push(name)

      if (events.length === 1) {
        notify(other)
        notify(release)
      }
    }

    update(false, 0, true)
    await Promise.resolve()

    expect(events).toEqual(['observed', 'other'])

    await Promise.resolve()

    expect(events).toEqual(['observed', 'other', 'observed'])
    expect(errors).toEqual([])
  })

  it('defers listener parameter updates until all matching notifications have observed the same committed state', async () => {
    const { instance, errors, update } = setup(
      (definition) => {
        const position = definition.layers[0]
        const event = reference('pointer', 'release')

        return {
          ...definition,
          events: [],
          parameters: [{ name: 'reset', type: 'boolean' }],
          layers: [
            {
              ...position,
              occurrences: [
                { event, name: 'first' },
                { event, name: 'second' },
              ],
              transitions: [
                ...(position.transitions ?? []),
                {
                  from: 'open',
                  to: 'closed',
                  when: reference('reset'),
                  transition: { targets: [] },
                },
              ],
            },
            ...definition.layers.slice(1),
          ],
        }
      },
      { reset: false },
    )
    const states: string[] = []

    instance.runtime.onEvent = (name) => {
      if (name === 'first') {
        instance.runtime.updateParameters({ reset: true })
      }

      states.push(instance.runtime.composition.states.position)
    }

    update(true, 0)
    update(false, 100, true)

    expect(states).toEqual(['open', 'open'])

    await Promise.resolve()

    expect(instance.runtime.composition.states.position).toBe('closed')
    expect(errors).toEqual([])
  })

  it('drops canceled generations before selection and ignores stale playback after disposal', async () => {
    const { instance, errors, update, release } = setupOccurrences()
    const received: string[] = []
    let current = true
    const notify = () =>
      instance.runtime.environment.notify({
        event: release,
        snapshots: new Map(),
        time: performance.now(),
        isCurrent: () => current,
      })

    instance.runtime.onEvent = (name) => {
      received.push(name)

      if (name === 'released') {
        notify()
        current = false
      }
    }

    update(false, 0, true)
    await Promise.resolve()

    expect(received).toEqual(['released', 'started'])

    instance.runtime.dispose()
    current = true
    notify()

    expect(errors).toEqual([])
    expect(received).toEqual(['released', 'started'])
  })

  it('discards remaining messages after a listener replaces the binding', () => {
    const { instance, errors, update } = setupOccurrences()
    const received: string[] = []

    instance.runtime.onEvent = (name) => {
      received.push(name)
      instance.executor.bind([])
    }

    update(false, 0, true)

    expect(received).toEqual(['released'])
    expect(instance.runtime.composition.states.position).toBe('closed')
    expect(errors).toEqual([])
  })

  it('starts a fresh event chain after an input reaches the occurrence limit', async () => {
    const { instance, errors, update } = setupOccurrences()
    let releases = 0

    instance.runtime.onEvent = (name) => {
      if (name === 'released' && ++releases === 1) {
        for (let i = 0; i < 98; i++) {
          update(false, 0, true)
        }

        // The 100th release commits the state that the next input transitions from.
        update(true, 0)
        update(false, 100, true)
      }
    }

    update(false, 0, true)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

    expect(releases).toBe(100)
    expect(instance.runtime.composition.states.position).toBe('open')
    expect(errors).toEqual([])

    update(false, 0, true)

    expect(releases).toBe(101)
    expect(instance.runtime.composition.states.position).toBe('next')
    expect(errors).toEqual([])
  })

  it('bounds reentrant occurrence chains and accepts later external input', async () => {
    const { instance, errors, update } = setupOccurrences()
    let count = 0

    instance.runtime.onEvent = (name) => {
      if (name === 'released' && ++count < 110) {
        update(false, 0, true)

        if (count === 100) {
          update(false, 0, true)
        }
      }
    }

    update(false, 0, true)
    await new Promise<void>((resolve) => setTimeout(resolve))

    expect(count).toBe(100)
    expect(errors).toEqual([expect.objectContaining({ code: 'runtime.event-limit' })])
    expect(instance.runtime.composition.states.position).toBe('closed')

    instance.runtime.onEvent = undefined
    update(true, 0)
    update(false, 100, true)

    expect(instance.runtime.composition.states.position).toBe('open')
  })

  it('keeps the accepted composition visible to source events when preview ends', () => {
    const { instance, errors, update } = setup()
    const before = instance.runtime.composition
    const seen: boolean[] = []

    instance.inspection.previewComposition(before, before)
    instance.runtime.onEvent = () => seen.push(instance.runtime.composition.layers.dragging)
    update(true, 90)

    expect(seen).toEqual([false])
    expect(instance.runtime.composition.layers.dragging).toBe(true)
    expect(errors).toEqual([])
  })

  it('rejects invalid source presentation inside the transaction when preview ends', () => {
    const { instance, errors, update } = setup((definition) => ({
      ...definition,
      layers: definition.layers.map((layer, index) =>
        index === 0
          ? {
              ...layer,
              targets: layer.targets.map((target) => ({
                ...target,
                properties: [
                  ...target.properties,
                  {
                    name: '--checked',
                    value: {
                      kind: 'template',
                      parts: [
                        {
                          kind: 'binary',
                          operator: '/',
                          left: { kind: 'number', value: 1 },
                          right: {
                            kind: 'binary',
                            operator: '-',
                            left: { kind: 'number', value: 100 },
                            right: reference('pointer', 'offset'),
                          },
                        },
                      ],
                    },
                  },
                ],
              })),
            }
          : layer,
      ),
    }))
    const before = instance.runtime.composition
    const events: string[] = []

    instance.inspection.previewComposition(before, before)
    instance.runtime.onEvent = (event) => events.push(event)

    expect(() => update(true, 100)).not.toThrow()
    expect(instance.runtime.composition).toEqual(before)
    expect(events).toEqual([])
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'runtime.expression',
        message: 'Error: Expression result must be finite',
      }),
    ])

    update(true, 90)

    expect(events).toEqual(['crossed'])
    expect(instance.runtime.composition.layers.dragging).toBe(true)
  })

  it('preserves the first controller input delta when a source notification ends preview', () => {
    const { instance, element, errors, update } = setup()

    update(true, 0)
    update(true, 20)
    instance.inspection.previewComposition(
      instance.runtime.composition,
      instance.runtime.composition,
    )
    update(true, 30)

    expect(getComputedStyle(element).translate).toBe('30px')
    expect(errors).toEqual([])
  })

  it('rejects invalid active presence before accepting source calls, events, or state history', async () => {
    const { instance, element, errors, update } = setup((definition) => ({
      ...definition,
      layers: definition.layers.map((layer, index) =>
        index === 0
          ? {
              ...layer,
              targets: layer.targets.map((target) => ({
                ...target,
                properties: [
                  ...target.properties,
                  { name: 'color', value: { kind: 'literal', value: 'red' } },
                ],
              })),
            }
          : layer,
      ),
      enter: {
        timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
        targets: [
          {
            name: 'self',
            properties: [
              {
                name: 'color',
                keyframes: [
                  {
                    offset: 0,
                    value: {
                      kind: 'template',
                      parts: [
                        'rgb(',
                        {
                          kind: 'binary',
                          operator: '/',
                          left: { kind: 'number', value: 1 },
                          right: {
                            kind: 'binary',
                            operator: '-',
                            left: { kind: 'number', value: 100 },
                            right: reference('pointer', 'offset'),
                          },
                        },
                        ', 0, 0)',
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    }))

    update(true, 0)

    const session = new PresenceOperation(capturePresence(instance, 'enter', ['self']), 'enter')

    session.initialize()
    session.play()

    const original = element.getAnimations()[0]

    original.pause()
    original.currentTime = 0

    const events: string[] = []

    instance.runtime.onEvent = (event) =>
      events.push(`${event}:${instance.runtime.composition.states.position}`)

    try {
      update(false, 100, true)

      expect(instance.runtime.composition.states.position).toBe('closed')
      expect(events).toEqual([])
      expect(element.getAnimations()).toContain(original)
      expect(errors).toEqual([
        expect.objectContaining({
          code: 'runtime.expression',
          message: 'Error: Expression result must be finite',
        }),
      ])

      update(false, 90, true)

      expect(instance.runtime.composition.states.position).toBe('open')
      expect(events).toEqual(['crossed:closed'])
      expect(session.isFinished).toBe(false)

      for (const animation of element.getAnimations()) {
        animation.finish()
      }

      expect(await session.finished).toBe('completed')
    } finally {
      session.cancel('owner-teardown')
    }
  })

  it('keeps newer synchronous occurrences behind already deferred occurrences', async () => {
    const { instance, update, errors } = setup((definition) => {
      const position = definition.layers[0]

      if (!position.states || !position.transitions) {
        throw new Error('Expected a stateful layer')
      }

      return {
        ...definition,
        layers: [
          {
            ...position,
            states: [...position.states, { name: 'other', targets: [] }],
            transitions: [
              position.transitions[0],
              {
                ...position.transitions[1],
                when: {
                  kind: 'binary',
                  operator: '==',
                  left: reference('pointer', 'offset'),
                  right: { kind: 'number', value: 0 },
                },
              },
              {
                ...position.transitions[1],
                to: 'other',
                when: {
                  kind: 'binary',
                  operator: '>=',
                  left: reference('pointer', 'offset'),
                  right: { kind: 'number', value: 80 },
                },
              },
            ],
          },
          ...definition.layers.slice(1),
        ],
      }
    })
    instance.runtime.onEvent = () => update(false, 0, true)
    update(true, 0)

    update(false, 100, true)
    update(false, 100, true)

    expect(instance.runtime.composition.states.position).toBe('open')

    await Promise.resolve()
    await Promise.resolve()

    expect(instance.runtime.composition.states.position).toBe('next')
    expect(errors).toEqual([])
  })

  it('discards occurrences queued before a later synchronous disposal', async () => {
    const { instance, element, update, errors } = setup()
    instance.runtime.onEvent = () => update(false, 0, true)
    update(true, 0)
    update(false, 100, true)

    expect(instance.runtime.composition.states.position).toBe('open')
    instance.runtime.dispose()
    await Promise.resolve()
    await Promise.resolve()

    expect(instance.runtime.composition.states.position).toBe('open')
    expect(element.getAnimations()).toHaveLength(0)
    expect(errors).toEqual([])
  })

  it.each(['deliver', 'replace', 'dispose'] as const)(
    'queues reentrant occurrences separately and drops obsolete sessions: %s',
    async (mode) => {
      const { instance, element, update, errors } = setup()
      let calls = 0
      const during: string[] = []
      instance.runtime.onEvent = () => {
        calls++
        update(false, 0, true)
        update(false, 0, true)
        instance.runtime.updateParameters({})

        during.push(instance.runtime.composition.states.position)

        if (mode === 'replace') {
          instance.executor.bind([])
        }

        if (mode === 'dispose') {
          instance.runtime.dispose()
        }
      }
      update(true, 0)

      update(false, 100, true)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      expect(calls).toBe(1)
      expect(during).toEqual(['closed'])
      expect(instance.runtime.composition.states.position).toBe(
        mode === 'deliver' ? 'next' : 'closed',
      )
      expect(element.getAnimations()).toHaveLength(mode === 'deliver' ? 1 : 0)
      expect(errors).toEqual([])
    },
  )

  it('uses final input before release guards and processes one transition per occurrence', async () => {
    const { instance, element, errors, update } = setup()
    update(true, 0)
    update(true, 50)

    update(false, 100, true)

    expect(instance.runtime.composition.states.position).toBe('open')
    const animation = nativeEffects(instance.executor)[0]

    if (!(animation?.effect instanceof KeyframeEffect)) {
      throw new Error('Expected return spring')
    }

    expect(String(animation.effect.getKeyframes()[0].translate)).toMatch(/^100px(?: |$)/)

    animation.finish()
    await animation.finished
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

    expect(instance.runtime.composition.states.position).toBe('open')
    expect(parseFloat(getComputedStyle(element).translate)).toBe(120)

    update(true, 0)
    update(false, 0, true)

    expect(instance.runtime.composition.states.position).toBe('next')
    expect(errors).toEqual([])
  })

  it.each([
    { name: 'fast flick', moves: [[110, 20]], time: 120, input: 20, state: 'open' },
    { name: 'stationary hold', moves: [[110, 20]], time: 200, input: 20, state: 'closed' },
    { name: 'terminal displacement', moves: [[110, 20]], time: 120, input: 70, state: 'open' },
    {
      name: 'direction reversal',
      moves: [
        [110, 20],
        [120, 15],
      ],
      time: 130,
      input: 15,
      state: 'closed',
    },
    { name: 'same-time movement', moves: [[100, 20]], time: 100, input: 20, state: 'closed' },
  ])('routes release using input history for $name without frame samples', (sample) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const { instance, errors, update } = setup(withReleaseProjection)
    update(true, 0)

    for (const [time, input] of sample.moves) {
      clock.mockReturnValue(time)
      update(true, input)
    }

    clock.mockReturnValue(sample.time)
    update(false, sample.input, true)

    expect(instance.runtime.composition.states.position).toBe(sample.state)
    expect(errors).toEqual([])

    clock.mockRestore()
  })

  it.each([
    { scope: 'motion', terminal: 20, velocity: 2 },
    { scope: 'state', terminal: 50, velocity: 3 },
  ])(
    'starts the release spring with the $scope controller derivative without frame samples',
    ({ scope, terminal, velocity }) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
      const { instance, element, errors, update } = setup((source) => {
        const definition = withReleaseProjection(source)

        if (scope === 'motion') {
          return definition
        }

        // Only the closed state owns the controller. It must still receive the
        // release sample as the open state takes over the same property.
        const [position, dragging] = definition.layers

        return {
          ...definition,
          letBindings: definition.letBindings?.slice(0, 1),
          layers: [
            {
              ...position,
              states: position.states?.map((state) =>
                state.name === 'closed'
                  ? {
                      ...state,
                      letBindings: definition.letBindings?.slice(1),
                      targets: dragging.targets,
                    }
                  : state,
              ),
            },
          ],
        }
      })

      update(true, 0)
      clock.mockReturnValue(110)
      update(true, 20)
      clock.mockReturnValue(120)

      update(false, terminal, true)
      const animation = nativeEffects(instance.executor)[0]

      if (!(animation?.effect instanceof KeyframeEffect)) {
        throw new Error('Expected momentum spring')
      }

      const expected = springMotion(
        { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 },
        [terminal],
        [120],
        [velocity],
      )
      // Sample at an authored frame boundary, excluding WAAPI's linear approximation
      // between frames from the assertion about the inherited initial velocity.
      const sampleTime = animation.effect.getKeyframes()[1].computedOffset * expected.durationMs

      animation.pause()
      animation.currentTime = sampleTime

      expect(parseFloat(getComputedStyle(element).translate)).toBeCloseTo(
        expected.sample(sampleTime).value[0],
        3,
      )
      expect(errors).toEqual([])

      clock.mockRestore()
    },
  )

  it.each([
    { name: 'half', input: -10, releaseTime: 120, state: 'half' },
    { name: 'expanded', input: -20, releaseTime: 120, state: 'expanded' },
    { name: 'held near closed', input: -10, releaseTime: 200, state: 'closed' },
  ])('routes a vertical bottom sheet to $state for $name', (sample) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    const { instance, errors, update } = setup((definition) => {
      const projected: Expression = {
        kind: 'binary',
        operator: '+',
        left: reference('movement', 'value', 'y'),
        right: {
          kind: 'binary',
          operator: '*',
          left: reference('movement', 'velocity', 'y'),
          right: { kind: 'number', value: 200 },
        },
      }
      const below = (value: number): Expression => ({
        kind: 'binary',
        operator: '<',
        left: projected,
        right: { kind: 'number', value },
      })
      const atLeast = (value: number): Expression => ({
        kind: 'binary',
        operator: '>=',
        left: projected,
        right: { kind: 'number', value },
      })
      const destinations = [
        { to: 'expanded', when: below(100) },
        {
          to: 'half',
          when: {
            kind: 'binary',
            operator: '&&',
            left: atLeast(100),
            right: below(300),
          } as Expression,
        },
        { to: 'closed', when: atLeast(300) },
      ]

      return {
        ...definition,
        letBindings: definition.letBindings?.map((binding) => ({
          ...binding,
          initializer:
            binding.name === 'movement'
              ? {
                  kind: 'call',
                  function: 'link',
                  arguments: [
                    { name: 'input', value: reference('pointer', 'offset') },
                    { name: 'component', value: { kind: 'string', value: 'y' } },
                  ],
                }
              : binding.initializer,
        })),
        layers: definition.layers.map((layer) =>
          layer.name !== 'position'
            ? layer
            : {
                ...layer,
                targets: [
                  {
                    name: 'self',
                    properties: [
                      {
                        name: 'translate',
                        value: {
                          kind: 'literal',
                          value: '0px 400px',
                        },
                        timing: { kind: 'spring-physics', stiffness: 300, damping: 25, mass: 1 },
                      },
                    ],
                  },
                ],
                states: [
                  { name: 'closed', targets: [] },
                  {
                    name: 'half',
                    targets: [
                      {
                        name: 'self',
                        properties: [
                          {
                            name: 'translate',
                            value: {
                              kind: 'literal',
                              value: '0px 200px',
                            },
                          },
                        ],
                      },
                    ],
                  },
                  {
                    name: 'expanded',
                    targets: [
                      {
                        name: 'self',
                        properties: [
                          {
                            name: 'translate',
                            value: {
                              kind: 'literal',
                              value: '0px 0px',
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
                transitions: ['closed', 'half', 'expanded'].flatMap((from) =>
                  destinations.map((destination) => ({
                    from,
                    ...destination,
                    event: reference('pointer', 'release'),
                    transition: { targets: [] },
                  })),
                ),
              },
        ),
      }
    })
    update(true, 0)
    clock.mockReturnValue(110)
    update(true, sample.input)
    clock.mockReturnValue(sample.releaseTime)

    update(false, sample.input, true)

    expect(instance.runtime.composition.states.position).toBe(sample.state)
    expect(errors).toEqual([])

    clock.mockRestore()
  })

  it('never retries an occurrence that matched no guard on later property updates', async () => {
    const { instance, update, errors } = setup()
    update(true, 0)
    update(true, 20)

    update(false, 20, true)

    expect(instance.runtime.composition.states.position).toBe('closed')

    update(false, 200)
    await Promise.resolve()

    expect(instance.runtime.composition.states.position).toBe('closed')
    expect(errors).toEqual([])
  })
})
