import { afterAll, expect, it, vi } from 'vite-plus/test'

const media = vi.hoisted(() => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  return query
})

afterAll(() => vi.unstubAllGlobals())

it('reconciles live playback when reduced motion is enabled', async () => {
  const { BrowserExecutor } = await import('./browser-executor.ts')
  const { ResolvedMotionRuntime } = await import('./motion-runtime.ts')
  const { planReconciliation } = await import('./presentation-planner.ts')
  const { loadGeneratedBundle } = await import('../model/definition.ts')
  const browser = new BrowserExecutor(() => {})
  const {
    definitions: [definition],
  } = loadGeneratedBundle(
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
