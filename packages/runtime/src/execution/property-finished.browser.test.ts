import { afterEach, assert, describe, expect, it, vi } from 'vite-plus/test'
import { createBrowserRuntimeHarness } from '../__test__/helpers/browser-runtime.ts'
import { decodeProperty } from '../motion/property-codec.ts'
import type { CssValue, PropertyValue, Timing } from '../model/definition.ts'

const harness = createBrowserRuntimeHarness()
const tween = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
const instant = { ...tween, durationMs: 0 }
const spring = { kind: 'spring-duration', durationMs: 300, bounce: 0.2 } as const
const endpoint: PropertyValue = { kind: 'template', parts: [{ kind: 'reference', path: ['end'] }] }

afterEach(() => harness.dispose())

function pixels(name: string): CssValue {
  return { kind: 'template', parts: [{ kind: 'reference', path: [name] }, 'px'] }
}

function setup(timing: Timing, value: PropertyValue = endpoint, end = 1) {
  const { assembly, targets, errors } = harness.setup(
    {
      name: 'step',
      parameters: [
        { name: 'moving', type: 'boolean' },
        { name: 'end', type: 'number' },
        { name: 'unrelated', type: 'number' },
      ],
      layers: [
        {
          name: 'phase',
          targets: [],
          initialState: 'idle',
          states: [
            {
              name: 'idle',
              targets: [
                {
                  name: 'self',
                  properties: [{ name: 'opacity', value: { kind: 'literal', value: '0.2' } }],
                },
              ],
            },
            {
              name: 'moving',
              letBindings: [{ name: 'height', initializer: { kind: 'number', value: 1 } }],
              targets: [{ name: 'self', properties: [{ name: 'opacity', timing, value }] }],
            },
            {
              name: 'landed',
              targets: [{ name: 'self', properties: [{ name: 'opacity', value: endpoint }] }],
            },
          ],
          occurrences: [
            {
              name: 'arrived',
              event: { kind: 'reference', path: ['self', 'opacity', 'finished'] },
            },
          ],
          transitions: [
            {
              from: 'idle',
              to: 'moving',
              when: { kind: 'reference', path: ['moving'] },
              transition: { targets: [] },
            },
            {
              from: 'moving',
              to: 'landed',
              event: { kind: 'reference', path: ['self', 'opacity', 'finished'] },
              when: { kind: 'boolean', value: true },
              transition: { targets: [] },
            },
          ],
        },
      ],
    },
    { moving: false, end, unrelated: 0 },
  )
  const { runtime, executor } = assembly
  const element = targets.get('self')!
  const state = () => runtime.composition.states.phase
  const update = (destination = end, unrelated = 0) =>
    runtime.updateParameters({ moving: true, end: destination, unrelated })

  const notifications: string[] = []

  runtime.onEvent = (name) => {
    notifications.push(`${name} ${state()} ${getComputedStyle(element).opacity}`)
  }

  update()

  return { notifications, runtime, executor, element, state, update, errors }
}

function resize(
  property: 'width' | 'translate',
  basis: Timing,
  timing: Timing,
  initial: string,
  watched: string | undefined,
  destination = '100%',
  widthValue: PropertyValue = pixels('x'),
  maximum?: PropertyValue,
) {
  const child = { name: property, timing, value: endpoint }
  const widths = [{ name: 'width', value: widthValue, timing: basis }]

  if (maximum) {
    widths.push({ name: 'max-width', value: maximum, timing: basis })
  }

  const { assembly, targets, errors } = harness.setup(
    {
      name: 'relativeChild',
      parameters: [
        { name: 'x', type: 'number' },
        { name: 'end', type: 'string' },
      ],
      layers: [
        {
          name: 'resize',
          targets:
            property === 'width'
              ? [
                  { name: 'child', properties: [child] },
                  { name: 'parent', properties: widths },
                ]
              : [{ name: 'child', properties: [...widths, child] }],
          occurrences: watched
            ? [
                {
                  name: 'resized',
                  event: { kind: 'reference', path: ['child', watched, 'finished'] },
                },
              ]
            : [],
        },
      ],
    },
    { x: 100, end: initial },
  )
  const element = targets.get('child')!
  const parent = targets.get('parent')
  parent?.append(element)

  const positions: number[] = []
  assembly.runtime.onEvent = () => positions.push(decodeProperty(element, property)!.values[0])

  assembly.runtime.updateParameters({ x: 200, end: destination })

  return { element, parent, positions, errors, runtime: assembly.runtime }
}

const transformState = (name: string, transform: PropertyValue) => ({
  name,
  targets: [{ name: 'self', properties: [{ name: 'transform', timing: tween, value: transform }] }],
})

function changeTransform(value: PropertyValue, legacy: boolean) {
  const initial = { kind: 'literal', value: 'translateX(50px)' } as const
  const { assembly, targets, errors } = harness.setup(
    {
      name: 'transform',
      parameters: [{ name: 'active', type: 'boolean' }],
      layers: [
        {
          name: 'move',
          initialState: 'idle',
          targets: [],
          states: [transformState('idle', initial), transformState('active', value)],
          transitions: [
            {
              from: 'idle',
              to: 'active',
              when: { kind: 'reference', path: ['active'] },
              transition: { targets: [] },
            },
          ],
          occurrences: [
            {
              name: 'landed',
              event: { kind: 'reference', path: ['self', 'transform', 'finished'] },
            },
          ],
        },
      ],
    },
    { active: false },
  )
  const element = targets.get('self')!

  if (legacy) {
    Object.defineProperty(element, 'computedStyleMap', { value: undefined })
  }

  const events: string[] = []
  assembly.runtime.onEvent = (name) => events.push(name)

  assembly.runtime.updateParameters({ active: true })

  return { element, events, errors }
}

async function seekTogether(animations: Animation[], time: number) {
  for (const animation of animations) {
    animation.pause()
    animation.currentTime = time
  }

  await Promise.all(animations.map((animation) => animation.ready))
}

async function finishAndExpectDone(animations: Animation[], events: string[]) {
  for (const animation of animations) {
    animation.finish()
  }

  await expect.poll(() => events).toEqual(['done'])
}

function sizeExcursion(offset: number): PropertyValue {
  return {
    kind: 'keyframes',
    frames: [
      { offset, value: pixels('x') },
      { offset: 1, value: { kind: 'literal', value: '100px' } },
    ],
  }
}

function measureProbes(
  count: number,
  name: string,
  from: string,
  to: string,
  display: string,
  limits?:
    | 'height'
    | 'blockSize'
    | 'legacy'
    | 'legacyParent'
    | 'stretch'
    | 'autoFlex'
    | 'relativeFlex'
    | 'legacyFlex'
    | 'static'
    | 'percent'
    | 'distinct'
    | 'relative'
    | 'short',
) {
  const stretch = limits === 'stretch' || limits === 'autoFlex'
  const relative =
    stretch || limits === 'relative' || limits === 'relativeFlex' || limits === 'legacyFlex'
  const staticLimit = limits === 'static' || limits === 'percent' || limits === 'distinct'

  function sizing(index: number) {
    if (!limits || limits === 'short') {
      const offset = (index + 1) / (count + 1)
      const peak = limits === 'short' ? 0.5 + offset / 2 : offset

      return [{ name: 'width', timing: tween, value: sizeExcursion(peak) }]
    }

    const width = { name: 'width', timing: tween, value: pixels('x') }

    if (staticLimit) {
      return [width]
    }

    const maximum: CssValue = {
      kind: 'template',
      parts: [
        relative ? 'calc(100% - ' : `calc(${300 + index}px - `,
        { kind: 'reference', path: ['x'] },
        'px)',
      ],
    }

    return [width, { name: 'max-width', timing: tween, value: maximum }]
  }

  const names = Array.from({ length: count }, (_, index) => 'item' + index)
  const { assembly, targets, errors } = harness.setup(
    {
      name: 'group',
      parameters: [
        { name: 'x', type: 'number' },
        { name: 'end', type: 'string' },
      ],
      layers: [
        {
          name: 'resize',
          targets: names.map((target, index) => ({
            name: target,
            properties: [
              ...sizing(index),
              {
                name,
                timing: limits === 'short' ? { ...tween, durationMs: 200 } : tween,
                value: endpoint,
              },
            ],
          })),
          occurrences: names.map((target) => ({
            name: target,
            event: { kind: 'reference' as const, path: [target, name, 'finished'] },
          })),
        },
      ],
    },
    { x: 100, end: from },
  )
  const events: string[] = []
  assembly.runtime.onEvent = (event) => events.push(event)

  const container = document.createElement('div')
  container.style.cssText = `display:${display};grid-auto-columns:250px;grid-auto-flow:column`

  if (limits === 'legacyParent' || limits === 'legacyFlex') {
    container.style.width = '320px'
    Object.defineProperty(container, 'computedStyleMap', { value: undefined })
  }

  if (relative) {
    container.style.width = '320px'
  }

  if (limits === 'percent') {
    container.style.width = '100px'
  }

  if (stretch) {
    const outer = document.createElement('div')
    outer.style.width = '320px'
    container.style.width = limits === 'stretch' ? '100%' : 'auto'
    outer.append(container)
    harness.append(outer)
  } else {
    harness.append(container)
  }

  for (const element of targets.values()) {
    element.style.flex = 'none'
    element.style.fontSize = '16px'
    element.style[limits === 'blockSize' ? 'blockSize' : 'height'] = '100px'

    if (staticLimit) {
      element.style.maxWidth =
        limits === 'percent'
          ? '100%'
          : limits === 'distinct'
            ? 150 + container.childElementCount / 10 + 'px'
            : '100px'
    }

    if (limits === 'legacy' || limits === 'legacyParent') {
      Object.defineProperty(element, 'computedStyleMap', { value: undefined })
    }

    container.append(element)
  }

  const probes = vi.spyOn(Element.prototype, 'animate')
  const seeks = vi.spyOn(Animation.prototype, 'currentTime', 'set')

  try {
    assembly.runtime.updateParameters({ x: 200, end: to })

    expect(errors).toEqual([])

    return { probes: probes.mock.calls.length, seeks: seeks.mock.calls.length, events }
  } finally {
    seeks.mockRestore()
    probes.mockRestore()
  }
}

function between(start: string, end: CssValue): PropertyValue {
  return {
    kind: 'keyframes',
    frames: [
      { offset: 0, value: { kind: 'literal', value: start } },
      { offset: 1, value: end },
    ],
  }
}

function sizeFrames(
  frames: readonly (readonly [number, number | string | CssValue])[],
): PropertyValue {
  return {
    kind: 'keyframes',
    frames: frames.map(([offset, value]) => ({
      offset,
      value:
        typeof value === 'number'
          ? { kind: 'literal', value: value + 'px' }
          : typeof value === 'string'
            ? pixels(value)
            : value,
    })),
  }
}

describe('property completion', () => {
  it('dispatches once with the committed state and visible endpoint', async () => {
    const { element, notifications, update } = setup(tween)
    const [animation] = element.getAnimations()

    animation.finish()
    await animation.finished

    update()
    await new Promise(requestAnimationFrame)

    expect(notifications).toEqual(['arrived landed 1'])
  })

  it('keeps pending completions separate when one instance of a motion is disposed', async () => {
    const survivor = setup(tween)
    const { assembly, targets } = harness.setup(survivor.runtime.definition, {
      moving: false,
      end: 0.6,
      unrelated: 0,
    })
    const discarded = vi.fn<(name: string) => void>()
    assembly.runtime.onEvent = discarded
    assembly.runtime.updateParameters({ moving: true, end: 0.6, unrelated: 0 })

    const [first] = survivor.element.getAnimations()
    const [second] = targets.get('self')!.getAnimations()

    // Dispose before either native finished promise delivers its callback.
    first.finish()
    second.finish()
    assembly.runtime.dispose()

    await first.finished
    await new Promise(requestAnimationFrame)

    expect(discarded).not.toHaveBeenCalled()
    expect(assembly.runtime.composition.states.phase).toBe('moving')
    expect(survivor.notifications).toEqual(['arrived landed 1'])
  })

  it('distinguishes watched properties from other tracks on the same target', async () => {
    const { assembly, targets } = harness.setup(
      {
        name: 'simultaneous',
        parameters: [{ name: 'active', type: 'boolean' }],
        layers: [
          {
            name: 'base',
            targets: [
              {
                name: 'body',
                properties: [
                  { name: 'opacity', value: { kind: 'literal', value: '1' } },
                  { name: 'translate', value: { kind: 'literal', value: '0px' } },
                ],
              },
            ],
            occurrences: [
              {
                name: 'landed',
                event: { kind: 'reference', path: ['body', 'translate', 'finished'] },
              },
            ],
          },
          {
            name: 'step',
            when: { kind: 'reference', path: ['active'] },
            targets: [
              {
                name: 'body',
                properties: [
                  { name: 'opacity', value: { kind: 'literal', value: '0.3' }, timing: tween },
                  {
                    name: 'translate',
                    value: { kind: 'literal', value: '40px 20px' },
                    timing: tween,
                  },
                  { name: 'color', value: { kind: 'literal', value: 'blue' }, timing: instant },
                ],
              },
            ],
          },
        ],
      },
      { active: false },
    )
    const body = targets.get('body')!
    const results: string[] = []

    assembly.runtime.onEvent = () => results.push(getComputedStyle(body).translate)
    assembly.runtime.updateParameters({ active: true })

    const [opacity, translate] = body.getAnimations()
    translate.pause()
    opacity.finish()

    await opacity.finished

    expect(results).toEqual([])

    translate.finish()

    await expect.poll(() => results).toEqual(['40px 20px'])

    assembly.runtime.updateParameters({ active: true })
    await new Promise(requestAnimationFrame)

    expect(results).toEqual(['40px 20px'])
  })

  it.each([tween, spring])(
    'waits for actual $kind playback and commits the final style',
    async (timing) => {
      const { element, state, update, errors } = setup(timing)
      const [animation] = element.getAnimations()
      animation.pause()

      update()
      update(1, 1)

      expect(element.getAnimations()).toEqual([animation])
      expect(state()).toBe('moving')

      animation.finish()

      await expect.poll(state).toBe('landed')

      expect(getComputedStyle(element).opacity).toBe('1')
      expect(errors).toEqual([])
    },
  )

  it.each([
    { timing: instant, end: 1 },
    { timing: tween, end: 0.2 },
    { timing: spring, end: 0.2 },
  ])(
    'queues immediate completion after committing the $timing.kind request to $end',
    async ({ timing, end }) => {
      const { element, state, errors } = setup(timing, endpoint, end)

      expect(state()).toBe('moving')
      expect(element.getAnimations()).toHaveLength(0)

      await expect.poll(state).toBe('landed')

      expect(getComputedStyle(element).opacity).toBe(String(end))
      expect(errors).toEqual([])
    },
  )

  it.each([
    ['translate', '0px', '0px 0px', 'red'],
    ['translate', '0px', '0%', 'red'],
    ['color', 'red', '#ff0000', 'red'],
    ['opacity', '1', '100%', 'blue'],
    ['translate', '0px', '0%', 'blue'],
  ])(
    'completes equivalent %s values %s and %s immediately with a %s background',
    async (name, from, to, shade) => {
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'equivalent',
          parameters: [
            { name: 'end', type: 'string' },
            { name: 'shade', type: 'string' },
          ],
          layers: [
            {
              name: 'base',
              targets: [
                {
                  name: 'self',
                  properties: [
                    {
                      name: 'background-color',
                      timing: instant,
                      value: { kind: 'template', parts: [{ kind: 'reference', path: ['shade'] }] },
                    },
                    {
                      name,
                      timing: tween,
                      value: { kind: 'template', parts: [{ kind: 'reference', path: ['end'] }] },
                    },
                  ],
                },
              ],
              occurrences: [
                {
                  name: 'landed',
                  event: { kind: 'reference', path: ['self', name, 'finished'] },
                },
              ],
            },
          ],
        },
        { end: from, shade: 'red' },
      )
      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ end: to, shade })

      expect(targets.get('self')!.getAnimations()).toHaveLength(0)

      await new Promise(requestAnimationFrame)

      expect(events).toEqual(['landed'])
      expect(errors).toEqual([])
    },
  )

  it('compares an explicit start with the endpoint independently of the displayed style', async () => {
    const { element, state, errors } = setup(tween, {
      kind: 'keyframes',
      frames: [
        { offset: 0, value: { kind: 'literal', value: '100%' } },
        { offset: 1, value: { kind: 'literal', value: '1' } },
      ],
    })

    expect(element.getAnimations()).toHaveLength(0)

    await expect.poll(state).toBe('landed')

    expect(getComputedStyle(element).opacity).toBe('1')
    expect(errors).toEqual([])
  })

  it.each([
    ['width', '100%'],
    ['--box', '100%'],
    ['--distance', 'var(--distance)'],
  ])('keeps relative playback when %s changes in the same update', async (basis, destination) => {
    const changesBox = basis === '--box'
    const { assembly, targets, errors } = harness.setup(
      {
        name: 'relative',
        parameters: [
          { name: 'x', type: changesBox ? 'string' : 'number' },
          { name: 'end', type: 'string' },
        ],
        layers: [
          {
            name: 'move',
            targets: [
              {
                name: 'self',
                properties: [
                  {
                    name: basis,
                    value: changesBox
                      ? { kind: 'template', parts: [{ kind: 'reference', path: ['x'] }] }
                      : pixels('x'),
                    timing: changesBox ? tween : instant,
                  },
                  { name: 'translate', timing: tween, value: endpoint },
                ],
              },
            ],
            occurrences: [
              {
                name: 'landed',
                event: { kind: 'reference', path: ['self', 'translate', 'finished'] },
              },
            ],
          },
        ],
      },
      { x: changesBox ? 'content-box' : 100, end: '100px' },
    )
    const element = targets.get('self')!

    if (changesBox) {
      element.style.cssText +=
        'width:200px;box-sizing:border-box;padding-inline:50px;transform-box:var(--box);'
    }

    const events: string[] = []
    assembly.runtime.onEvent = (event) => events.push(event)

    assembly.runtime.updateParameters({ x: changesBox ? 'border-box' : 200, end: destination })
    const animations = element.getAnimations()

    await seekTogether(animations, changesBox ? 750 : 500)

    expect(decodeProperty(element, 'translate')?.values[0]).toBe(changesBox ? 175 : 150)
    expect(events).toEqual([])

    for (const animation of animations) {
      animation.finish()
    }

    await expect.poll(() => events).toEqual(['landed'])

    expect(decodeProperty(element, 'translate')?.values[0]).toBe(200)
    expect(errors).toEqual([])
  })

  it.each([
    ['translate', 0.5, tween, 150],
    ['width', 0.25, tween, 125],
    ['translate', 0.25, spring, 100],
  ] as const)(
    'keeps %s playback when the width returns after a peak at %f with %j',
    async (property, offset, timing, expected) => {
      const { element, parent, positions, errors } = resize(
        property,
        tween,
        timing,
        '100px',
        property,
        '100%',
        sizeExcursion(offset),
      )
      const [width] = (parent ?? element).getAnimations()
      const [playback] = element.getAnimations().filter((animation) => animation !== width)

      expect(playback).toBeDefined()

      width.pause()
      playback.pause()
      width.currentTime = offset * tween.durationMs
      // Only native tweens interpolate against the moving basis. A paused numeric
      // spring keeps its samples until a live reference update retargets it.
      playback.currentTime = timing.kind === 'tween' ? width.currentTime : 0

      await Promise.all([width.ready, playback.ready])

      expect(positions).toEqual([])
      expect(decodeProperty(element, property)?.values[0]).toBe(expected)

      width.finish()
      playback.finish()

      await expect.poll(() => positions).toEqual([100])

      expect(errors).toEqual([])
    },
  )

  it.each([
    ['opacity', '1', '100%', 'block'],
    ['opacity', '1', '1e0', 'block'],
    ['opacity', '0.0000001', '1e-7', 'block'],
    ['opacity', '1', 'var(--rate, 1)', 'block'],
    ['transform', 'translateX(100px)', 'translateX(100px) scale(1)', 'block'],
    ['transform', 'translateY(100px)', 'translate(0px, 100%)', 'block'],
    ['transform', 'translateY(100px)', 'translateY(calc(100% + 0px))', 'block'],
    ['rotate', '90deg', '0.25turn', 'block'],
    ['transform', 'translateY(100px)', 'translateY(100%)', 'block'],
    ['scale', '1', '100%', 'block'],
    ['translate', '0px 100px', '0px 100%', 'block'],
    ['translate', '0px 100px', '0px 100%', 'flex'],
    ['translate', '0px', 'calc(0% + 0px)', 'block'],
    ['translate', '0px', '0%', 'block'],
    ['translate', '0px', '0%', 'flex'],
    ['translate', '0px', '0%', 'grid'],
  ])(
    'keeps endpoint probes proportional for %s from %s to %s in %s',
    async (name, from, to, display) => {
      // Even counts avoid a peak at 50% coinciding with the tween midpoint.
      const small = measureProbes(6, name, from, to, display)
      const large = measureProbes(30, name, from, to, display)

      await new Promise(requestAnimationFrame)

      expect(small.events).toHaveLength(6)
      expect(large.events).toHaveLength(30)
      expect(large.probes).toBeLessThanOrEqual(5 * small.probes)
      expect(large.seeks).toBeLessThanOrEqual(5 * small.seeks)
    },
  )

  it.each([
    ['opacity', '1', 'var(--rate, calc(100%))'],
    // Invalid at computed-value time, so opacity resolves to its initial value.
    ['opacity', '1', 'var(--rate, bogus)'],
    ['translate', '100px', '6.25em'],
    ['transform', 'translateX(100px)', 'translateX(6.25em)'],
    ['transform', 'translateX(100px)', 'var(--move, translateX(calc(100% - 100% + 100px)))'],
    ['translate', '100px', 'var(--distance, 100px)'],
    ['transform', 'translateX(100px)', 'var(--move, translateX(100px))'],
    ['transform', 'translateX(100px)', 'translateX(var(--distance, 100px))'],
  ])(
    'checks the CSS context for equivalent %s expressions ending in %s to %s',
    async (name, from, to) => {
      const { events } = measureProbes(1, name, from, to, 'block')

      await new Promise(requestAnimationFrame)

      expect(events).toHaveLength(1)
    },
  )

  it.each([
    ['transform', 'translateX(100px)', 'translateX(100px) rotate(0deg)', 'height'],
    ['translate', '100px', 'var(--distance, 100px)', 'height'],
    ['transform', 'translateX(100px)', 'var(--move, translateX(100px))', 'height'],
    ['transform', 'translateX(100px)', 'translateX(var(--distance, 100px))', 'height'],
    ['opacity', '1', 'var(--rate, calc(100%))', 'height'],
    ['transform', 'translateY(100px)', 'translateY(100%)', 'height'],
    ['translate', '0px 100px', '0px 100%', 'legacy'],
    ['translate', '0px 100px', '0px 100%', 'blockSize'],
    ['translate', '100px', '100%', 'static'],
    ['transform', 'translateX(100px)', 'translateX(100%)', 'percent'],
    ['translate', '100px', '6.25em', 'distinct'],
    ['translate', '100px', '6.25em', 'stretch'],
    ['translate', '100px', '6.25em', 'autoFlex'],
    ['translate', '100px', '6.25em', 'relative'],
    ['translate', '100px', '6.25em', 'relativeFlex'],
    ['translate', '100px', '6.25em', 'legacyFlex'],
    ['translate', '0px 100px', '0px 100%', 'legacyParent'],
    ['translate', '100px', '6.25em', 'short'],
  ] as const)(
    'keeps work proportional when independent width limits cross during %s from %s to %s (%s)',
    async (name, from, to, limits) => {
      const display =
        limits === 'autoFlex' || limits === 'relativeFlex' || limits === 'legacyFlex'
          ? 'flex'
          : 'block'
      const small = measureProbes(5, name, from, to, display, limits)
      const large = measureProbes(30, name, from, to, display, limits)

      await new Promise(requestAnimationFrame)

      expect(small.events).toHaveLength(5)
      expect(large.events).toHaveLength(30)
      expect(large.probes).toBeLessThanOrEqual(6 * small.probes)
      expect(large.seeks).toBeLessThanOrEqual(6 * small.seeks)
    },
  )

  it.each([
    ['calc(0px)100%', 'height'],
    ['0%100%', 'height'],
    ['0px/**/100%', 'height'],
    ['0px+100%', 'height'],
    ['0%100%', 'max-height'],
  ])('tracks compact translate syntax %s while %s changes', async (end, dimension) => {
    const { assembly, targets, errors } = harness.setup(
      {
        name: 'vertical',
        parameters: [
          { name: 'x', type: 'number' },
          { name: 'end', type: 'string' },
        ],
        layers: [
          {
            name: 'resize',
            targets: [
              {
                name: 'item',
                properties: [
                  { name: dimension, timing: tween, value: sizeExcursion(0.5) },
                  { name: 'translate', timing: tween, value: endpoint },
                ],
              },
            ],
            occurrences: [
              {
                name: 'done',
                event: { kind: 'reference', path: ['item', 'translate', 'finished'] },
              },
            ],
          },
        ],
      },
      { x: 100, end: '0px 100px' },
    )
    const item = targets.get('item')!

    if (dimension === 'max-height') {
      item.style.blockSize = '200px'
    }

    const events: string[] = []
    assembly.runtime.onEvent = (event) => events.push(event)

    assembly.runtime.updateParameters({ x: 200, end })
    const animations = item.getAnimations()

    await seekTogether(animations, 500)

    expect(decodeProperty(item, 'translate')?.values[1]).toBe(150)
    expect(events).toEqual([])

    await finishAndExpectDone(animations, events)

    expect(errors).toEqual([])
  })

  it.each([
    { start: 500, initial: '150px', expected: 175, final: 200 },
    { start: 250, initial: '125px', expected: 131.25, final: 100 },
  ])(
    'checks a new translation $start ms into a retained resize',
    async ({ start, initial, expected, final }) => {
      const maximum: CssValue = {
        kind: 'template',
        parts: ['calc(300px - ', { kind: 'reference', path: ['x'] }, 'px)'],
      }
      const { element, positions, runtime, errors } = resize(
        'translate',
        tween,
        tween,
        initial,
        'translate',
        initial,
        pixels('x'),
        final === 100 ? maximum : undefined,
      )
      const sizing = element.getAnimations()
      await seekTogether(sizing, start)

      runtime.updateParameters({ x: 200, end: '100%' })

      expect(sizing.every((animation) => animation.currentTime === start)).toBe(true)

      const translation = element.getAnimations().find((animation) => !sizing.includes(animation))
      assert.isDefined(translation)
      await seekTogether([translation], start)
      await seekTogether(sizing, start * 2)

      expect(decodeProperty(element, 'translate')?.values[0]).toBe(expected)
      expect(positions).toEqual([])

      await seekTogether(sizing, 1000)
      translation.finish()
      await expect.poll(() => positions).toEqual([final])
      expect(errors).toEqual([])
    },
  )

  it.each([
    ['transform', 'translateX(100px)', 'translateX(100%)'],
    ['translate', '100px', '100%'],
    ['translate', '0px', '100px'],
  ])('retains %s from %s to %s with a content-box reference', async (name, from, to) => {
    const { assembly, targets, errors } = harness.setup(
      {
        name: 'content',
        parameters: [
          { name: 'x', type: 'number' },
          { name: 'end', type: 'string' },
        ],
        layers: [
          {
            name: 'resize',
            targets: [
              {
                name: 'item',
                properties: [
                  {
                    name: 'padding-left',
                    timing: tween,
                    value: sizeFrames([
                      [0, 0],
                      [0.5, 'x'],
                      [1, 0],
                    ]),
                  },
                  {
                    name,
                    timing: tween,
                    value: between(from, endpoint),
                  },
                ],
              },
            ],
            occurrences: [
              {
                name: 'done',
                event: { kind: 'reference', path: ['item', name, 'finished'] },
              },
            ],
          },
        ],
      },
      { x: 0, end: from },
    )
    const item = targets.get('item')!
    item.style.cssText += 'box-sizing:border-box;inline-size:100px;transform-box:content-box;'
    const wrapper = document.createElement('div')
    wrapper.style.scale = from === '0px' ? '0' : '1'
    wrapper.append(item)
    harness.append(wrapper)

    const events: string[] = []
    assembly.runtime.onEvent = (event) => events.push(event)

    assembly.runtime.updateParameters({ x: 40, end: to })
    wrapper.style.scale = '1'
    const animations = item.getAnimations()

    await seekTogether(animations, 500)

    // The box stays 100px wide, but its padding leaves only 60px of content.
    // Read the actual translation as Chromium's computed matrix uses 100px.
    expect(item.getBoundingClientRect().left - item.offsetLeft).toBe(from === '0px' ? 50 : 80)
    expect(events).toEqual([])

    await finishAndExpectDone(animations, events)

    expect(errors).toEqual([])
  })

  it.each([
    ['peak together', sizeExcursion(0.5), sizeExcursion(0.5), 1000, 150],
    [
      'cross',
      pixels('x'),
      { kind: 'template', parts: ['calc(300px - ', { kind: 'reference', path: ['x'] }, 'px)'] },
      1000,
      125,
    ],
    [
      'cross before the translation ends',
      pixels('x'),
      { kind: 'template', parts: ['calc(300px - ', { kind: 'reference', path: ['x'] }, 'px)'] },
      400,
      110,
    ],
  ] as const)(
    'keeps relative playback when width and max-width %s',
    async (_, width, maximum, durationMs, expected) => {
      const { element, positions, errors } = resize(
        'translate',
        { ...tween, durationMs },
        tween,
        '100px',
        'translate',
        '100%',
        width,
        maximum,
      )
      const animations = element.getAnimations()

      await seekTogether(animations, durationMs / 2)

      expect(positions).toEqual([])
      expect(decodeProperty(element, 'translate')?.values[0]).toBe(expected)

      for (const animation of animations) {
        animation.finish()
      }

      await expect.poll(() => positions).toEqual([100])

      expect(errors).toEqual([])
    },
  )

  it.each(['flex', 'grid', 'animated flex-shrink', 'animated --shrink', 'anchored'])(
    'includes a resizing %s sibling in the percentage basis',
    async (layout) => {
      const animated = layout.startsWith('animated')
      const variable = layout === 'animated --shrink'
      const anchored = layout === 'anchored'
      const display = animated || anchored ? 'flex' : layout
      const shrink: PropertyValue = {
        kind: 'keyframes',
        frames: [
          { offset: 0, value: { kind: 'literal', value: '0' } },
          {
            offset: 0.5,
            value: { kind: 'template', parts: [{ kind: 'reference', path: ['factor'] }] },
          },
          { offset: 1, value: { kind: 'literal', value: '0' } },
        ],
      }

      const { assembly, targets, errors } = harness.setup(
        {
          name: 'row',
          parameters: [
            { name: 'x', type: 'number' },
            { name: 'factor', type: 'number' },
            { name: 'end', type: 'string' },
          ],
          layers: [
            {
              name: 'resize',
              targets: [
                {
                  name: 'item',
                  properties: [
                    { name: 'translate', timing: tween, value: endpoint },

                    ...(animated
                      ? [
                          {
                            name: variable ? '--shrink' : 'flex-shrink',
                            timing: tween,
                            value: shrink,
                          },
                        ]
                      : []),
                    ...(animated || anchored
                      ? [{ name: 'width', timing: tween, value: pixels('x') }]
                      : []),
                  ],
                },
                {
                  name: 'sibling',
                  properties: [
                    {
                      name: 'width',
                      timing: tween,
                      value: anchored
                        ? sizeFrames([
                            [0, 100],
                            [0.5, 'factor'],
                            [1, 100],
                          ])
                        : sizeExcursion(0.5),
                    },
                  ],
                },
              ],
              occurrences: [
                {
                  name: 'done',
                  event: { kind: 'reference', path: ['item', 'translate', 'finished'] },
                },
              ],
            },
          ],
        },
        { x: anchored ? 110 : 100, factor: anchored ? 100 : 0, end: '100px' },
      )
      const item = targets.get('item')!
      const sibling = targets.get('sibling')!
      const row = document.createElement('div')
      row.style.cssText = `display:${display};inline-size:200px;grid-template-columns:1fr auto`

      if (variable) {
        item.style.flexShrink = 'var(--shrink)'
      }

      if (anchored) {
        row.style.position = 'relative'
        sibling.style.setProperty('anchor-name', '--basis')
        item.style.cssText += 'position:absolute;flex:none;max-width:anchor-size(--basis width);'
        item.style.height = sibling.style.height = '20px'
      } else if (animated) {
        item.style.flexBasis = '100px'
        item.style.height = sibling.style.height = '20px'
      } else {
        item.style.flex = '1'
      }

      sibling.style.flex = 'none'
      row.append(...(anchored ? [sibling, item] : [item, sibling]))
      harness.append(row)
      const events: string[] = []
      assembly.runtime.onEvent = (name) => events.push(name)

      assembly.runtime.updateParameters({ x: 150, factor: anchored ? 50 : 1, end: '100%' })
      const animations = row.getAnimations({ subtree: true })

      await seekTogether(animations, 500)

      expect(getComputedStyle(item).width).toBe('50px')
      expect(decodeProperty(item, 'translate')?.values[0]).toBe(75)
      expect(events).toEqual([])

      await finishAndExpectDone(animations, events)

      expect(errors).toEqual([])
    },
  )

  it.each([
    { name: 'intrinsic block height', dimension: 'height', axis: 'Y' },
    { name: 'intrinsic inline-block width', dimension: 'width', axis: 'X' },
    {
      name: 'watched width overshoot',
      dimension: 'width',
      axis: 'X',
      easing: 'cubic-bezier(0,2,1,2)',
      watchWidth: true,
    },
    { name: 'overshooting width', dimension: 'width', axis: 'X', easing: 'cubic-bezier(0,2,1,2)' },
    {
      name: 'late width overshoot',
      dimension: 'width',
      axis: 'X',
      easing: 'cubic-bezier(0.333333,0,0.666667,1.5)',
      time: 875,
    },
    {
      name: 'quadratic width overshoot',
      dimension: 'width',
      axis: 'X',
      easing: 'cubic-bezier(0,1,1,1.3333333333333333)',
      time: 750,
    },
  ])(
    'follows $name during a relative transform',
    async ({ dimension, axis, easing, time = 500, watchWidth }) => {
      const nested = !easing
      const size = {
        name: dimension,
        timing: easing ? { ...tween, easing } : tween,
        value: nested ? sizeExcursion(0.5) : between('40px', pixels('x')),
      }
      const transform = {
        name: 'transform',
        timing: tween,
        value: between(`translate${axis}(100px)`, endpoint),
      }
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'basis',
          parameters: [
            { name: 'x', type: 'number' },
            { name: 'end', type: 'string' },
          ],
          layers: [
            {
              name: 'resize',
              targets: nested
                ? [
                    { name: 'item', properties: [transform] },
                    { name: 'child', properties: [size] },
                  ]
                : [{ name: 'item', properties: [size, transform] }],
              occurrences: [
                {
                  name: 'done',
                  event: {
                    kind: 'reference',
                    path: ['item', watchWidth ? dimension : 'transform', 'finished'],
                  },
                },
              ],
            },
          ],
        },
        { x: nested ? 100 : 40, end: `translate${axis}(100px)` },
      )
      const item = targets.get('item')!

      if (nested) {
        item.style.display = dimension === 'height' ? 'block' : 'inline-block'
        item.append(targets.get('child')!)
      } else {
        item.style.minInlineSize = '100px'
      }

      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ x: nested ? 200 : 100, end: `translate${axis}(100%)` })
      const animations = item.getAnimations({ subtree: true })

      await seekTogether(animations, time)

      const matrix = new DOMMatrix(getComputedStyle(item).transform)
      const basis = item.getBoundingClientRect()[axis === 'X' ? 'width' : 'height']
      const position = axis === 'X' ? matrix.e : matrix.f
      // The midpoint cases have exact CSS pixel results. For the late peaks,
      // match the six significant digits in Chromium's serialized matrix.
      const expected =
        time === 500
          ? nested
            ? 150
            : 118.75
          : Number((100 + ((basis - 100) * time) / 1000).toPrecision(6))

      expect(basis).toBeGreaterThan(100)
      expect(position).toBe(expected)
      expect(events).toEqual([])

      await finishAndExpectDone(animations, events)

      expect(errors).toEqual([])
    },
  )

  const constrainedWidth = (scenario: 'sibling' | 'parent' | 'short', timing: Timing) => {
    const short = scenario === 'short'
    const name = short ? 'translate' : 'transform'
    const from = short ? '100px' : 'translateX(100px)'
    const to = short ? '100%' : 'translateX(100%)'

    const width = { name: 'width', timing, value: between('40px', pixels('x')) }
    const motion = {
      name,
      timing: short ? { ...tween, durationMs: 100 } : tween,
      value: between(from, endpoint),
    }
    const properties = scenario === 'parent' ? [motion] : [width, motion]
    const receivers = [{ name: 'item', properties }]

    if (scenario === 'parent') {
      receivers.push({ name: 'parent', properties: [width] })
    }

    if (scenario === 'sibling') {
      properties.push({ name: 'max-width', timing: tween, value: between('210px', pixels('max')) })
      receivers.push({
        name: 'sibling',
        properties: [
          {
            name: 'opacity',
            timing: { ...tween, durationMs: 500 },
            value: { kind: 'template', parts: [{ kind: 'reference', path: ['shade'] }] },
          },
        ],
      })
    }

    const { assembly, targets, errors } = harness.setup(
      {
        name: 'constrained',
        parameters: [
          { name: 'x', type: 'number' },
          { name: 'max', type: 'number' },
          { name: 'end', type: 'string' },
          { name: 'shade', type: 'number' },
        ],
        layers: [
          {
            name: 'resize',
            targets: receivers,
            occurrences: [
              {
                name: 'done',
                event: { kind: 'reference', path: ['item', name, 'finished'] },
              },
            ],
          },
        ],
      },
      { x: 40, max: 210, end: from, shade: 1 },
    )
    const item = targets.get('item')!
    item.style.minInlineSize = '100px'
    targets.get('parent')?.append(item)

    const events: string[] = []
    assembly.runtime.onEvent = (event) => events.push(event)

    assembly.runtime.updateParameters({
      x: scenario === 'sibling' ? 180 : 100,
      max: 50,
      end: to,
      shade: 0,
    })
    const animations = [...targets.values()].flatMap((element) => element.getAnimations())

    return { item, basis: targets.get('parent') ?? item, events, animations, errors }
  }

  it.each([
    {
      name: 'a sibling opacity tween ends at the width crossing',
      scenario: 'sibling',
      timing: tween,
      time: 500,
      width: 110,
      x: 105,
    },
    {
      name: 'spring overshoot expands the parent',
      scenario: 'parent',
      timing: { ...spring, durationMs: 1000, bounce: 0.5 },
      time: 275,
      width: 107.5625,
      // 27.5% of the way from 100px to the new width, serialized as a CSS matrix.
      x: 102.08,
    },
  ] as const)(
    'keeps relative playback when $name',
    async ({ scenario, timing, time, width, x }) => {
      const { item, basis, events, animations, errors } = constrainedWidth(scenario, timing)

      await seekTogether(animations, time)

      expect(basis.getBoundingClientRect().width).toBe(width)
      expect(new DOMMatrix(getComputedStyle(item).transform).e).toBe(x)
      expect(events).toEqual([])

      await finishAndExpectDone(animations, events)

      expect(errors).toEqual([])
    },
  )

  it('finishes a stationary translation that ends before a width overshoot', async () => {
    const { item, events, animations, errors } = constrainedWidth('short', {
      ...tween,
      easing: 'cubic-bezier(0.333333,0,0.666667,1.5)',
    })

    await seekTogether(animations, 50)

    expect(decodeProperty(item, 'translate')?.values[0]).toBe(100)
    expect(events).toEqual(['done'])
    expect(animations).toHaveLength(1)

    await seekTogether(animations, 875)

    expect(item.getBoundingClientRect().width).toBeGreaterThan(100)
    expect(events).toEqual(['done'])
    expect(errors).toEqual([])
  })

  const crossing = {
    name: 'translate',
    width: [
      [0, 40],
      [0.5, 'x'],
      [1, 40],
    ],
    maximum: [
      [0, 200],
      [0.5, 0],
      [1, 'max'],
    ],
    initial: { x: 40, max: 200, end: '100px' },
    next: { x: 240, max: 300, end: '100%' },
    easing: 'linear',
    time: 200,
    basis: 120,
    position: 108,
  } as const

  const intrinsic = {
    ...crossing,
    width: [
      [0, 40],
      [0.5, 'x'],
      [0.75, { kind: 'literal', value: 'min-content' }],
      [1, 40],
    ],
    maximum: [
      [0, 200],
      [0.5, 0],
      [0.75, { kind: 'literal', value: 'none' }],
      [1, 'max'],
    ],
  } as const

  const percentageCrossing = {
    ...crossing,
    maximum: [
      [0, { kind: 'literal', value: '100%' }],
      [0.5, 0],
      [1, { kind: 'template', parts: [{ kind: 'reference', path: ['max'] }, '%'] }],
    ],
    initial: { ...crossing.initial, max: 100 },
    next: { ...crossing.next, max: 150 },
  } as const

  it.each([
    {
      ...crossing,
      label: 'moving parent',
      parent: {
        from: 40,
        to: 156,
        width: sizeFrames([
          [0, 40],
          [0.5, 'parent'],
          [1, 40],
        ]),
      },
      effects: 4,
      maximum: [
        [0, { kind: 'literal', value: '200%' }],
        [0.5, 0],
        [1, { kind: 'template', parts: [{ kind: 'reference', path: ['max'] }, '%'] }],
      ],
      // DOMRect subtracts two translated float32 coordinates at this scale.
      // Half a ten-thousandth is below the 1/64 px layout increment.
      basis: expect.closeTo(103.65625, 4),
      // Chromium's computed width rounds the fractional reference to 0.001 px.
      position: expect.closeTo(101.4625, 3),
    },
    {
      ...crossing,
      label: 'static max-width',
      parent: {
        from: 200,
        to: 300,
        width: sizeFrames([
          [0, 200],
          [0.5, 0],
          [1, 'parent'],
        ]),
      },
      maximum: '100%',
    },
    { ...percentageCrossing, label: 'contents wrapper', layout: 'contents' },
    ...(
      [
        ['table', 'intrinsic table height', 120, 100, 112],
        ['wrap', 'intrinsic minimum height', 120, 100, 112],
        ['padding', 'percentage padding on a fixed height', 200, 220, 208],
        ['zero-padding', 'initially zero percentage padding', 100, 120, 108],
        ['legacy', 'zero padding without Typed OM', 100, 120, 108],
      ] as const
    ).map(([layout, label, start, height, position]) => ({
      ...crossing,
      name: 'transform',
      label,
      layout,
      initial: { ...crossing.initial, end: `translateY(${start}px)` },
      next: { ...crossing.next, end: 'translateY(100%)' },
      height,
      position,
    })),
    {
      name: 'transform',
      label: 'overshooting constraints',
      durationMs: 600,
      easing: 'cubic-bezier(0.333333,2,0.666667,2)',
      width: [
        [0, 40],
        [1, 'x'],
      ],
      maximum: [
        [0, 182],
        [1, 'max'],
      ],
      initial: { x: 40, max: 182, end: 'translateX(100px)' },
      next: { x: 83, max: 132, end: 'translateX(100%)' },
      time: 500,
      basis: 100.75,
      position: 100.625,
    },
    {
      ...crossing,
      name: 'transform',
      label: 'clamped negative maximum',
      durationMs: 1000,
      width: [
        [0, 40],
        [1, 'x'],
      ],
      maximum: [
        [0, 200],
        [1, { kind: 'template', parts: ['calc(', { kind: 'reference', path: ['max'] }, 'px)'] }],
      ],
      initial: { ...crossing.initial, end: 'translateX(100px)' },
      next: { ...crossing.next, max: -100, end: 'translateX(100%)' },
      time: 320,
      basis: 104,
      // Firefox and WebKit serialize the matrix within 0.000002 px of 101.28.
      position: expect.closeTo(101.28, 5),
    },
    { ...percentageCrossing, label: 'percentage maximum' },
    {
      ...crossing,
      label: 'fixed percentage maximum',
      layout: 'fixed',
      maximum: [
        [0, { kind: 'literal', value: `${(200 * 100) / document.documentElement.clientWidth}%` }],
        [0.5, 0],
        [1, 'max'],
      ],
    },
    {
      ...crossing,
      label: 'absolute percentage maximum',
      layout: 'absolute',
      maximum: [
        [0, { kind: 'literal', value: '100%' }],
        [0.5, 0],
        [1, 'max'],
      ],
    },
    {
      ...intrinsic,
      label: 'intrinsic sizes within the translation',
      durationMs: 800,
      position: 105,
    },
    { ...intrinsic, label: 'intrinsic sizes after a crossing' },
    {
      ...crossing,
      label: 'calculated maximum',
      maximum: [
        [0, { kind: 'literal', value: 'calc(100px + 100px)' }],
        [0.5, 0],
        [1, 'max'],
      ],
    },
    { ...crossing, label: 'ease-out', easing: 'ease-out', time: 135 },
    {
      ...crossing,
      label: 'ease-in',
      easing: 'ease-in',
      maximum: [
        [0, 140],
        [0.5, 0],
        [1, 'max'],
      ],
      initial: { ...crossing.initial, max: 140 },
      next: { ...crossing.next, x: 440 },
      time: 185,
    },
    {
      ...crossing,
      label: 'linear',
      width: [
        [0, 40],
        [0.5, 'x'],
        [0.7, 160],
        [1, 40],
      ],
    },
    {
      easing: 'linear',
      label: 'multiple peaks',
      name: 'transform',
      width: [
        [0, 10],
        [1, 'x'],
      ],
      maximum: [
        [0, 500],
        [0.5, 0],
        [0.75, 500],
        [1, 'max'],
      ],
      initial: { x: 10, max: 500, end: 'translateX(100px)' },
      next: { x: 310, max: 0, end: 'translateX(100%)' },
      time: 350,
      basis: 115,
      position: 110.5,
    },
  ] as const)(
    'keeps playback when constraints cross within the $name duration ($label)',
    async (test) => {
      const { name, width, maximum, initial, next, time, basis, position, easing } = test
      const { parent, durationMs, layout, effects, height } = {
        height: undefined,
        parent: undefined,
        durationMs: 500,
        layout: 'block',
        effects: 3,
        ...test,
      }
      const timing = { ...tween, easing }
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'crossing',
          parameters: [
            { name: 'parent', type: 'number' },
            { name: 'x', type: 'number' },
            { name: 'max', type: 'number' },
            { name: 'end', type: 'string' },
          ],
          layers: [
            {
              name: 'resize',
              targets: [
                {
                  name: 'item',
                  properties: [
                    { name: 'width', timing, value: sizeFrames(width) },
                    {
                      name: 'max-width',
                      timing,
                      value:
                        typeof maximum === 'string'
                          ? { kind: 'literal', value: maximum }
                          : sizeFrames(maximum),
                    },
                    {
                      name,
                      timing: { ...tween, durationMs },
                      value: between(initial.end, endpoint),
                    },
                  ],
                },
                ...(parent
                  ? [
                      {
                        name: 'parent',
                        properties: [{ name: 'width', timing: tween, value: parent.width }],
                      },
                    ]
                  : []),
              ],
              occurrences: [
                {
                  name: 'done',
                  event: { kind: 'reference', path: ['item', name, 'finished'] },
                },
              ],
            },
          ],
        },
        { ...initial, parent: parent?.from ?? 200 },
      )
      const item = targets.get('item')!
      const container = targets.get('parent') ?? document.createElement('div')

      if (!parent) {
        container.style.inlineSize = '200px'
        harness.append(container)
      }

      if (layout === 'fixed') {
        item.style.position = 'fixed'
      }

      if (layout === 'absolute') {
        container.style.cssText += 'position:relative;box-sizing:border-box;padding-inline:50px;'
        item.style.position = 'absolute'
      }

      if (layout === 'padding' || layout === 'zero-padding') {
        container.style.cssText = 'display:inline-block'
        item.style.height = '100px'
        item.style.paddingTop = layout === 'padding' ? '100%' : 'calc(100% - 100px)'
      }

      if (layout === 'legacy') {
        container.style.width = 'fit-content'
        item.style.cssText += 'height:100px;padding-top:calc(100% - 100px);'
        Object.defineProperty(item, 'computedStyleMap', { value: undefined })
      }

      if (layout === 'wrap' || layout === 'table') {
        item.style.cssText += 'height:100px;min-height:min-content;line-height:0;font-size:0;'

        if (layout === 'table') {
          item.style.cssText += 'display:table;min-height:0;'
        }

        const child = document.createElement('span')
        child.style.cssText = 'display:inline-block;vertical-align:top;width:55px;height:60px;'
        item.append(child, document.createElement('wbr'), child.cloneNode())
      }

      if (layout === 'contents') {
        const wrapper = document.createElement('div')
        wrapper.style.display = 'contents'
        wrapper.append(item)
        container.append(wrapper)
      } else {
        container.append(item)
      }

      item.style.minInlineSize = '100px'

      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ ...next, parent: parent?.to ?? 200 })
      const animations = container.getAnimations({ subtree: true })

      await seekTogether(animations, time)

      const translation =
        name === 'translate'
          ? decodeProperty(item, name)?.values[0]
          : new DOMMatrix(getComputedStyle(item).transform)[height === undefined ? 'e' : 'f']

      const { width: widthPx, height: heightPx } = item.getBoundingClientRect()

      // Curved widths are fractional. The decoder uses Chromium's computed width,
      // which is rounded to 0.001 px at this scale. The translation uses its own linear clock.
      const projected = expect.closeTo(100 + ((widthPx - 100) * time) / durationMs, 3)
      const expected =
        easing === 'ease-in' || easing === 'ease-out'
          ? { translation: projected }
          : {
              widthPx: basis,
              translation: position,
              ...(height === undefined ? {} : { heightPx: height }),
            }

      expect(widthPx).toBeGreaterThan(100)
      expect({ widthPx, heightPx, translation }).toMatchObject(expected)
      expect(animations).toHaveLength(effects)
      expect(events).toEqual([])

      await finishAndExpectDone(animations, events)

      expect(errors).toEqual([])
    },
  )

  it.each([
    ['100px', 'block', true, 'min-width:min-content'],
    ['300px', 'block', true, 'max-width:max-content'],
    ['fit-content', 'block', true],
    ['auto', 'block', true],
    ['auto', 'inline-block', true],
    ['300px', 'block', false],
    ['300px', 'inline-block', false],
  ] as const)(
    'checks sibling crossings with %s width and a %s child (moves %s, limit %s)',
    async (width, display, moves, constraint?: string) => {
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'siblings',
          parameters: [
            { name: 'x', type: 'number' },
            { name: 'max', type: 'number' },
            { name: 'end', type: 'string' },
          ],
          layers: [
            {
              name: 'resize',
              targets: [
                {
                  name: 'sibling',
                  properties: [
                    { name: 'width', timing: tween, value: sizeFrames(crossing.width) },
                    { name: 'max-width', timing: tween, value: sizeFrames(crossing.maximum) },
                  ],
                },
                {
                  name: 'item',
                  properties: [
                    { name: 'width', timing: tween, value: between('10px', pixels('x')) },
                    {
                      name: 'transform',
                      timing: { ...tween, durationMs: 500 },
                      value: between('translateY(200px)', endpoint),
                    },
                  ],
                },
              ],
              occurrences: [
                {
                  name: 'done',
                  event: { kind: 'reference', path: ['item', 'transform', 'finished'] },
                },
              ],
            },
          ],
        },
        { ...crossing.initial, end: 'translateY(200px)' },
      )

      const item = targets.get('item')!
      const sibling = targets.get('sibling')!
      const container = document.createElement('div')
      container.style.cssText = `width:${width};${constraint ?? ''}`
      item.style.cssText +=
        'min-width:100px;max-width:100px;height:100px;padding-top:min(100%, 100px);'
      sibling.style.minWidth = '100px'

      item.style.display = display

      if (moves) {
        item.style.paddingTop = '100%'
      }

      container.append(item, sibling)

      if (width === 'auto') {
        const outer = document.createElement('div')
        outer.style.display = display
        outer.style.width = 'fit-content'
        outer.append(container)
        harness.append(outer)
      } else {
        harness.append(container)
      }

      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ ...crossing.next, end: 'translateY(100%)' })
      const animations = container.getAnimations({ subtree: true })

      await seekTogether(animations, 200)

      expect(sibling.getBoundingClientRect().width).toBe(120)
      expect(new DOMMatrix(getComputedStyle(item).transform).f).toBe(moves ? 208 : 200)
      expect(events).toEqual(moves ? [] : ['done'])

      await finishAndExpectDone(animations, events)

      expect(errors).toEqual([])
    },
  )

  it('keeps the translation while spring progress crosses a width waypoint', async () => {
    const { element, positions, errors } = resize(
      'translate',
      { ...spring, durationMs: 1000 },
      tween,
      '100px',
      'translate',
      '100%',
      {
        kind: 'keyframes',
        frames: [
          { offset: 0.4, value: pixels('x') },
          { offset: 0.5, value: { kind: 'literal', value: '100px' } },
          { offset: 1, value: { kind: 'literal', value: '100px' } },
        ],
      },
    )
    const animations = element.getAnimations()

    await seekTogether(animations, 135)

    const width = parseFloat(getComputedStyle(element).width)
    expect(width).toBeGreaterThan(100)
    expect(positions).toEqual([])
    // The translation uses elapsed time, while width follows spring progress.
    expect(decodeProperty(element, 'translate')?.values[0]).toBeCloseTo(
      100 + (width - 100) * 0.135,
      2,
    )

    for (const animation of animations) {
      animation.finish()
    }

    await expect.poll(() => positions).toEqual([100])

    expect(errors).toEqual([])
  })

  it.each([
    ['0px', '0%'],
    ['0px 0px', '0px'],
    ['0px', 'calc(0% + 0px)'],
  ])(
    'finishes an unchanged translation from %s to %s despite a width excursion',
    async (from, to) => {
      const { element, positions } = resize(
        'translate',
        tween,
        tween,
        from,
        'translate',
        to,
        sizeExcursion(0.25),
      )
      const [width] = element.getAnimations()

      width.pause()
      width.currentTime = 250

      await width.ready

      expect(getComputedStyle(element).width).toBe('200px')
      expect(element.getAnimations()).toHaveLength(1)
      expect(positions).toEqual([0])
    },
  )

  it('keeps a relative start when its basis is animated', async () => {
    const { element, positions } = resize('translate', tween, tween, '100%', 'translate', '200px')
    const [width, translation] = element.getAnimations()

    expect(translation).toBeDefined()

    width.pause()
    width.currentTime = 500
    translation.pause()
    translation.currentTime = 0

    await Promise.all([width.ready, translation.ready])

    expect(decodeProperty(element, 'translate')?.values[0]).toBe(150)
    expect(positions).toEqual([])
  })

  it('finishes equivalent values immediately even as the percentage basis changes', async () => {
    const { element, positions } = resize('translate', tween, tween, '0px', 'translate', '0%')
    const [width] = element.getAnimations()
    width.pause()

    await width.ready

    expect(element.getAnimations()).toHaveLength(1)
    expect(positions).toEqual([0])
  })

  it('finishes animated relative translation after the reference stops changing', async () => {
    const short = { ...tween, durationMs: 300 }
    const { positions, element, errors } = resize('translate', short, short, '200px', 'translate')

    const [width, translation] = element.getAnimations()

    await seekTogether([width, translation], short.durationMs / 2)

    // Resume only the translation so the runtime sees a stable intermediate reference.
    translation.play()
    await new Promise(requestAnimationFrame)

    expect(getComputedStyle(element).width).toBe('150px')
    expect(element.getAnimations()).toHaveLength(2)
    expect(element.getAnimations()).not.toContain(translation)
    expect(positions).toEqual([])

    width.play()

    await expect.poll(() => positions).toEqual([200])

    await new Promise(requestAnimationFrame)

    expect(positions).toEqual([200])
    expect(element.getAnimations()).toHaveLength(0)
    expect(errors).toEqual([])
  })

  it.each(['width', 'opacity', undefined])(
    'keeps child playback after an instant parent resize with %s watched',
    async (watched) => {
      const { element, positions, errors } = resize('width', instant, tween, '100px', watched)
      const [animation] = element.getAnimations()
      expect(animation).toBeDefined()

      await animation.ready

      // Reference refresh skips paused animations. Keep the child running without
      // letting it finish before the next frame.
      animation.playbackRate = 0
      await new Promise(requestAnimationFrame)

      expect(element.getAnimations()[0]).toBe(animation)
      expect(animation.playState).toBe('running')

      animation.playbackRate = 1
      await seekTogether([animation], 500)

      expect(getComputedStyle(element).width).toBe('150px')
      expect(positions).toEqual([])

      animation.finish()

      await animation.finished
      await new Promise(requestAnimationFrame)

      expect(positions).toEqual(watched === 'width' ? [200] : [])
      expect(errors).toEqual([])
    },
  )

  it.each([
    ['translate', tween, 200],
    ['translate', spring, 200],
    ['width', tween, 200],
    ['width', spring, 200],
    ['width', tween, 100],
  ] as const)(
    'waits for %s %j from %ipx when the percentage basis animates',
    async (property, timing, initial) => {
      const { element, parent, positions, errors } = resize(
        property,
        tween,
        timing,
        `${initial}px`,
        property,
      )
      const [basis] = (parent ?? element).getAnimations()
      const [playback] = element.getAnimations().filter((animation) => animation !== basis)

      expect(playback).toBeDefined()

      basis.pause()
      playback.pause()
      basis.currentTime = 500
      playback.currentTime = 0

      await Promise.all([basis.ready, playback.ready])

      expect(decodeProperty(element, property)?.values[0]).toBe(initial)
      expect(positions).toEqual([])

      basis.finish()
      playback.finish()

      await expect.poll(() => positions).toEqual([200])
      expect(errors).toEqual([])
    },
  )

  it.each([
    ['width', 'inline-size', []],
    ['inset', 'top', ['done']],
  ] as const)(
    'completes instant %s only if it owns a component under %s',
    async (lower, upper, expected) => {
      const { assembly, errors } = harness.setup(
        {
          name: 'instant-ownership',
          parameters: [{ name: 'x', type: 'number' }],
          layers: [
            {
              name: 'base',
              targets: [
                {
                  name: 'self',
                  properties: [{ name: lower, value: pixels('x'), timing: instant }],
                },
              ],
              occurrences: [
                { name: 'done', event: { kind: 'reference', path: ['self', lower, 'finished'] } },
              ],
            },
            {
              name: 'upper',
              targets: [
                {
                  name: 'self',
                  properties: [{ name: upper, value: { kind: 'literal', value: '120px' } }],
                },
              ],
            },
          ],
        },
        { x: 0 },
      )
      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ x: 20 })
      await new Promise(requestAnimationFrame)

      expect(events).toEqual(expected)
      expect(errors).toEqual([])
    },
  )

  it('preserves incoming spring velocity when the new endpoint is the displayed position', async () => {
    const { element, update, state, errors } = setup(spring)
    const [first] = element.getAnimations()
    first.pause()
    first.currentTime = 40

    await first.ready

    const displayed = getComputedStyle(element).opacity
    update(Number(displayed))

    const [second] = element.getAnimations()
    second.pause()
    second.currentTime = 20

    await second.ready

    expect(getComputedStyle(element).opacity).not.toBe(displayed)
    expect(state()).toBe('moving')

    second.finish()

    await expect.poll(state).toBe('landed')

    expect(errors).toEqual([])
  })

  it('retains the higher top completion when only a lower inset changes', async () => {
    const { assembly, targets, errors } = harness.setup(
      {
        name: 'overlap',
        parameters: [
          { name: 'gap', type: 'number' },
          { name: 'y', type: 'number' },
        ],
        layers: [
          {
            name: 'base',
            targets: [{ name: 'self', properties: [{ name: 'inset', value: pixels('gap') }] }],
          },
          {
            name: 'upper',
            targets: [
              { name: 'self', properties: [{ name: 'top', timing: tween, value: pixels('y') }] },
            ],
            occurrences: [
              { name: 'landed', event: { kind: 'reference', path: ['self', 'top', 'finished'] } },
            ],
          },
        ],
      },
      { gap: 0, y: 0 },
    )
    const element = targets.get('self')!
    element.style.position = 'absolute'
    const events: string[] = []
    assembly.runtime.onEvent = (event) => events.push(event)

    assembly.runtime.updateParameters({ gap: 0, y: 50 })
    const [animation] = element.getAnimations()
    animation.pause()

    assembly.runtime.updateParameters({ gap: 10, y: 50 })

    expect(element.getAnimations()).toEqual([animation])

    animation.finish()
    await animation.finished

    expect(events).toEqual(['landed'])
    expect(getComputedStyle(element).top).toBe('50px')
    expect(errors).toEqual([])
  })

  describe.each([false, true])('transform interpolation (without Typed OM: %s)', (legacy) => {
    it.each([
      'translateX(50px)',
      'matrix(1,0,0,1,50,0)',
      'translateX(50px) rotate(360deg)',
      'var(--end, translateX(50px))',
      'matrix(1,0,0,1,50,0) rotate(0deg)',
      'matrix(1,0,0,1,50,0) scale(1)',
      'matrix(1,0,0,1,50,0) scale(1) scale(1) scale(1)',
      'var(--end, translateX(50px)) scale(1) scale(1) scale(1)',
    ])('completes immediately when the displayed matrix stays at %s', async (value) => {
      const { element, events, errors } = changeTransform({ kind: 'literal', value }, legacy)

      expect(element.getAnimations()).toHaveLength(0)

      await new Promise(requestAnimationFrame)

      expect(events).toEqual(['landed'])
      expect(new DOMMatrix(getComputedStyle(element).transform).e).toBe(50)
      expect(errors).toEqual([])
    })

    const matrix = 'matrix(1, 0, 0, 1, 0, 0)'
    const matrix3d = 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)'

    it.each([
      ['a scale change', 'scale(1)', 'scale(2)', 1.5],
      ['an authored full turn', 'rotate(0deg)', 'rotate(360deg)', -1],
      ['two full turns', 'rotate(0deg)', 'rotate(720deg)', -1, 250],
      ['a full turn after a matrix', `${matrix} rotate(0deg)`, `${matrix} rotate(360deg)`, -1],
      ['a missing final rotation', `${matrix3d} rotate(360deg)`, matrix3d, -1],
      ['a missing initial rotation', undefined, 'matrix(1, 0, 0, 1, 50, 0) rotate(360deg)', -1],
      ['a rotation from a CSS variable', matrix, `var(--end, ${matrix} rotate(360deg))`, -1],
      ['opposing scales', `${matrix} scale(1)`, 'matrix(2, 0, 0, 2, 0, 0) scale(0.5)', 1.125],
      [
        'scales that also coincide at an interior point',
        'scaleX(1) scaleX(1) scaleX(1)',
        'scaleX(-2.6734937) scaleX(-2.6734937) scaleX(0.13990772)',
        [0.399051, 1],
      ],
      [
        'scales that also coincide at two interior points',
        'scaleX(1) scaleX(1) scaleX(1) scaleX(1)',
        'scaleX(-50.8859865) scaleX(-1.42443191) scaleX(-0.182548466) scaleX(-0.0755756549)',
        [-2.4283, 1],
        250,
      ],
    ] as const)('interpolates %s before notifying', async (_, from, to, scale, time?: number) => {
      const destination = { kind: 'literal', value: to } as const
      const { element, events, errors } = changeTransform(
        from
          ? {
              kind: 'keyframes',
              frames: [
                { offset: 0, value: { kind: 'literal', value: from } },
                { offset: 1, value: destination },
              ],
            }
          : destination,
        legacy,
      )

      const [animation] = element.getAnimations()
      expect(animation).toBeDefined()

      animation.pause()
      animation.currentTime = time ?? 500

      await animation.ready

      const sample = new DOMMatrix(getComputedStyle(element).transform)
      expect([sample.a, sample.d]).toEqual(typeof scale === 'number' ? [scale, scale] : scale)
      expect(events).toEqual([])

      animation.finish()

      await expect.poll(() => events).toEqual(['landed'])

      expect(errors).toEqual([])
    })
  })

  it('plays intermediate keyframes even when endpoints coincide', async () => {
    const { element, state } = setup(
      tween,
      {
        kind: 'keyframes',
        frames: [
          { offset: 0.5, value: { kind: 'literal', value: '1' } },
          { offset: 1, value: { kind: 'literal', value: '0.2' } },
        ],
      },
      0.2,
    )
    const [animation] = element.getAnimations()
    animation.pause()
    animation.currentTime = 500

    await animation.ready

    expect(getComputedStyle(element).opacity).toBe('1')
    expect(state()).toBe('moving')

    animation.finish()

    await expect.poll(state).toBe('landed')
  })

  it('ignores replaced requests and waits for the new destination', async () => {
    const { element, state, update } = setup(tween)
    const [first] = element.getAnimations()
    first.pause()
    first.currentTime = 500
    update(0.7)
    const [second] = element.getAnimations()
    second.pause()

    await second.ready

    expect(first.playState).toBe('idle')
    expect(state()).toBe('moving')

    second.finish()

    await expect.poll(state).toBe('landed')

    expect(getComputedStyle(element).opacity).toBe('0.7')
  })

  it.each(['replace', 'dispose', 'cancel'])('drops queued completion on %s', async (action) => {
    const { executor, runtime, state } = setup(instant)

    if (action === 'replace') {
      const replacement = document.createElement('div')
      harness.append(replacement)
      executor.bind([['self', replacement]])
    } else if (action === 'dispose') {
      runtime.dispose()
    } else {
      executor.cancel()
    }

    await new Promise(requestAnimationFrame)

    expect(state()).toBe('moving')
  })

  it.each([
    ['width', 'inline-size', false, ['faded']],
    ['inset', 'top', false, ['faded', 'resized']],
    ['width', 'inline-size', true, ['faded', 'resized']],
  ] as const)(
    'rechecks queued %s completion after an earlier handler overlays %s (vertical receiver: %s)',
    async (lower, upper, verticalReceiver, expected) => {
      const faded = { kind: 'reference', path: ['self', 'opacity', 'finished'] } as const
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'queued-ownership',
          // Presence permits one logical target to have multiple physical receivers.
          enter: { targets: [] },
          parameters: [
            { name: 'end', type: 'number' },
            { name: 'x', type: 'number' },
          ],
          layers: [
            {
              name: 'base',
              targets: [
                {
                  name: 'self',
                  properties: [
                    { name: 'opacity', value: endpoint, timing: instant },
                    { name: lower, value: pixels('x'), timing: instant },
                  ],
                },
              ],
              occurrences: [
                { name: 'faded', event: faded },
                {
                  name: 'resized',
                  event: { kind: 'reference', path: ['self', lower, 'finished'] },
                },
              ],
            },
            {
              name: 'overlay',
              targets: [],
              initialState: 'idle',
              states: [
                { name: 'idle', targets: [] },
                {
                  name: 'cover',
                  targets: [
                    {
                      name: 'self',
                      properties: [
                        {
                          name: upper,
                          value: { kind: 'literal', value: '200px' },
                          timing: instant,
                        },
                      ],
                    },
                  ],
                },
              ],
              transitions: [
                {
                  from: 'idle',
                  to: 'cover',
                  event: faded,
                  when: { kind: 'boolean', value: true },
                  transition: { targets: [] },
                },
              ],
            },
          ],
        },
        { end: 0, x: 100 },
      )
      const first = targets.get('self')!

      if (verticalReceiver) {
        const second = document.createElement('div')
        second.style.writingMode = 'vertical-rl'
        harness.append(second)
        assembly.executor.bind([
          ['self', first],
          ['self', second],
        ])
      }

      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(event)

      assembly.runtime.updateParameters({ end: 1, x: 120 })

      await new Promise(requestAnimationFrame)

      expect(first.style.getPropertyValue(upper)).toBe('200px')
      expect(events).toEqual(expected)
      expect(errors).toEqual([])
    },
  )

  it.each([
    ['opacity', '0', '1', '0.4'],
    ['inline-size', '100px', '200px', '140px'],
    ['inset', '100px', '200px', '140px'],
  ])(
    'settles an existing %s tween before reporting a directional instant takeover',
    async (property, from, to, midpoint) => {
      const { assembly, targets, errors } = harness.setup(
        {
          name: 'skip',
          parameters: [
            { name: 'end', type: 'string' },
            { name: 'skip', type: 'boolean' },
          ],
          layers: [
            {
              name: 'step',
              targets: [
                {
                  name: 'self',
                  properties: [{ name: property, value: endpoint, timing: tween }],
                },
              ],
              initialState: 'first',
              states: [
                { name: 'first', targets: [] },
                { name: 'last', targets: [] },
              ],
              transitions: [
                {
                  from: 'first',
                  to: 'last',
                  when: { kind: 'reference', path: ['skip'] },
                  transition: { timing: instant, targets: [] },
                },
              ],
              occurrences: [
                {
                  name: 'landed',
                  event: { kind: 'reference', path: ['self', property, 'finished'] },
                },
              ],
            },
            {
              name: 'overlay',
              targets: [
                {
                  name: 'self',
                  properties: [
                    { name: 'inset-block-start', value: { kind: 'literal', value: '20px' } },
                  ],
                },
              ],
            },
          ],
        },
        { end: from, skip: false },
      )
      const element = targets.get('self')!
      element.style.position = 'absolute'
      const observed = property === 'inset' ? 'left' : property
      const visible = () => getComputedStyle(element).getPropertyValue(observed)
      const events: string[] = []
      assembly.runtime.onEvent = (event) => events.push(`${event} ${visible()}`)

      assembly.runtime.updateParameters({ end: to, skip: false })
      const animations = element.getAnimations()

      await seekTogether(animations, 400)

      expect(visible()).toBe(midpoint)

      assembly.runtime.updateParameters({ end: to, skip: true })
      assembly.runtime.updateParameters({ end: to, skip: true })

      await new Promise(requestAnimationFrame)

      expect(events).toEqual([`landed ${to}`])
      expect(getComputedStyle(element).top).toBe('20px')
      expect(element.getAnimations()).toHaveLength(0)
      expect(errors).toEqual([])
    },
  )
})
