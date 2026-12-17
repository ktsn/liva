import { afterEach, describe, expect, it } from 'vite-plus/test'
import { createBrowserRuntimeHarness } from '../__test__/helpers/browser-runtime.ts'
import type { PropertyValue, Timing } from '../model/definition.ts'

const harness = createBrowserRuntimeHarness()
const tween = { kind: 'tween', durationMs: 1000, easing: 'linear' } as const
const instant = { ...tween, durationMs: 0 }
const endpoint: PropertyValue = { kind: 'template', parts: [{ kind: 'reference', path: ['end'] }] }

afterEach(() => harness.dispose())

function setup(timing: Timing, value: PropertyValue = endpoint, end = 1) {
  const { assembly, targets, errors } = harness.setup(
    {
      name: 'step',
      parameters: [
        { name: 'moving', type: 'boolean' },
        { name: 'end', type: 'number' },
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
    { moving: false, end },
  )
  const { runtime, executor } = assembly
  const element = targets.get('self')!
  const state = () => runtime.composition.states.phase
  const update = (destination = end) => runtime.updateParameters({ moving: true, end: destination })

  const notifications: string[] = []

  runtime.onEvent = (name) => {
    notifications.push(`${name} ${state()} ${getComputedStyle(element).opacity}`)
  }

  update()

  return { notifications, runtime, executor, element, state, update, errors }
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

  it.each([tween, { kind: 'spring-duration', durationMs: 300, bounce: 0.2 } as const])(
    'waits for actual $kind playback and commits the final style',
    async (timing) => {
      const { element, state, update, errors } = setup(timing)
      const [animation] = element.getAnimations()
      animation.pause()
      update()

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
  ])(
    'queues immediate completion after committing the request to $end',
    async ({ timing, end }) => {
      const { element, state, errors } = setup(timing, endpoint, end)

      expect(state()).toBe('moving')
      expect(element.getAnimations()).toHaveLength(0)

      await expect.poll(state).toBe('landed')

      expect(getComputedStyle(element).opacity).toBe(String(end))
      expect(errors).toEqual([])
    },
  )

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
})
