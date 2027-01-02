import { afterEach, expect, it } from 'vite-plus/test'
import { createBrowserRuntimeHarness } from '../__test__/helpers/browser-runtime.ts'

const harness = createBrowserRuntimeHarness()
afterEach(() => harness.dispose())

const instant = { kind: 'tween', durationMs: 0, easing: 'linear' } as const
const tween = { ...instant, durationMs: 10000 }
const reference = (...path: string[]) => ({ kind: 'reference', path }) as const
const value = (name: string) => ({ kind: 'template', parts: [reference(name)] }) as const

it('retires cancelled effects without blocking the next layer batch', async () => {
  const { assembly, targets, errors } = harness.setup(
    {
      name: 'card',
      parameters: [
        { name: 'visible', type: 'boolean' },
        { name: 'alpha', type: 'number' },
        { name: 'zoom', type: 'number' },
      ],
      layers: [
        {
          name: 'base',
          targets: [
            {
              name: 'self',
              properties: [
                { name: 'opacity', value: { kind: 'literal', value: '0.2' }, timing: tween },
              ],
            },
          ],
          occurrences: [{ name: 'restored', event: reference('#finished', 'base') }],
        },
        {
          name: 'overlay',
          when: reference('visible'),
          targets: [
            {
              name: 'self',
              properties: [
                { name: 'opacity', value: value('alpha'), timing: tween },
                { name: 'scale', value: value('zoom'), timing: instant },
              ],
            },
          ],
          occurrences: [{ name: 'done', event: reference('#finished', 'overlay') }],
        },
      ],
    },
    { visible: true, alpha: 1, zoom: 1 },
  )
  const events: string[] = []
  const { runtime } = assembly
  runtime.onEvent = (name) => events.push(name)
  const root = targets.get('self')!

  runtime.updateParameters({ visible: true, alpha: 0.5, zoom: 1 })
  const [first] = root.getAnimations()
  first.cancel()
  await expect.poll(() => errors.map((error) => error.code)).toEqual(['runtime.animation'])
  expect(events).toEqual([])

  runtime.updateParameters({ visible: true, alpha: 0.5, zoom: 2 })
  await expect.poll(() => events).toEqual(['done'])

  runtime.updateParameters({ visible: true, alpha: 0.8, zoom: 3 })
  await new Promise(requestAnimationFrame)
  expect(events).toEqual(['done'])

  root.getAnimations()[0].finish()
  await expect.poll(() => events).toEqual(['done', 'done'])

  runtime.updateParameters({ visible: true, alpha: 1, zoom: 3 })
  runtime.updateParameters({ visible: false, alpha: 1, zoom: 3 })
  root.getAnimations()[0].finish()
  await expect.poll(() => events).toEqual(['done', 'done', 'restored'])
})

it.each(['idle', 'moving'])('keeps only the layer completion on transition to %s', async (to) => {
  const { assembly, errors } = harness.setup(
    {
      name: 'step',
      parameters: [{ name: 'alpha', type: 'number' }],
      layers: [
        {
          name: 'pose',
          targets: [
            {
              name: 'self',
              properties: [{ name: 'flex-grow', value: value('alpha'), timing: instant }],
            },
          ],
          initialState: 'moving',
          states: [
            {
              name: 'moving',
              targets: [
                {
                  name: 'self',
                  properties: [
                    { name: 'opacity', value: value('alpha'), timing: instant },
                    { name: 'scale', value: value('alpha'), timing: instant },
                  ],
                },
              ],
            },
            { name: 'idle', targets: [] },
          ],
          occurrences: [
            { name: 'layerDone', event: reference('#finished', 'pose') },
            { name: 'stale', state: 'moving', event: reference('#finished', 'pose', 'moving') },
          ],
          transitions: [
            {
              from: 'moving',
              to,
              event: reference('self', 'opacity', 'finished'),
              when: { kind: 'boolean', value: true },
              transition: { targets: [] },
            },
          ],
        },
      ],
    },
    { alpha: 1 },
  )
  const events: string[] = []
  const { runtime } = assembly
  runtime.onEvent = (name) => events.push(name)

  runtime.updateParameters({ alpha: 0.5 })
  await new Promise(requestAnimationFrame)

  expect(runtime.composition.states.pose).toBe(to)
  expect(events).toEqual(['layerDone'])
  expect(errors).toEqual([])
})
