import { afterEach, describe, expect, it } from 'vite-plus/test'
import { createBrowserRuntimeHarness } from '../__test__/helpers/browser-runtime.ts'
import type { Definition } from '../model/definition.ts'

const harness = createBrowserRuntimeHarness()

const insetDefinition = (value: string): Definition => ({
  name: 'inset',
  parameters: [{ name: 'active', type: 'boolean' }],
  layers: [
    {
      name: 'base',
      targets: [
        { name: 'box', properties: [{ name: 'inset', value: { kind: 'literal', value: '0px' } }] },
      ],
    },
    {
      name: 'active',
      when: { kind: 'reference', path: ['active'] },
      timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
      targets: [
        {
          name: 'box',
          properties: [{ name: 'inset', value: { kind: 'literal', value } }],
        },
      ],
    },
  ],
})

function startInsetTransition(inset: string) {
  const { assembly, targets } = harness.setup(insetDefinition(inset), { active: false })
  const element = targets.get('box')

  if (!element) {
    throw new Error('Expected the inset target')
  }

  const container = document.createElement('div')
  container.style.cssText = 'position:relative;inline-size:400px;block-size:200px'
  element.style.position = 'absolute'
  harness.append(container)
  container.append(element)

  assembly.runtime.updateParameters({ active: true })

  const animations = element.getAnimations()
  expect(animations).toHaveLength(4)

  return { container, element, animations }
}

async function finish(animations: readonly Animation[]) {
  for (const animation of animations) {
    animation.finish()
  }

  await Promise.all(animations.map((animation) => animation.finished))
}

afterEach(() => harness.dispose())

it.each([
  ['inline-size: 20px; width: 10px', '10px', 'inline-size: 20px'],
  ['width: 10px; inline-size: 20px', '20px'],
  ['color: red; inline-size: 20px; --size: 1px; width: 10px', '10px'],
])(
  'restores the authored cascade after replacing inline styles with %s',
  (css, width, initial = '') => {
    const { assembly } = harness.setup(insetDefinition('10%'), { active: false })
    const element = document.createElement('div')
    harness.append(element)

    element.style.cssText = `opacity: 0.5; width: 10px; height: 30px; ${initial}`
    assembly.executor.write(element, 'opacity', '1')
    element.style.cssText = `opacity: 1; ${css}`
    assembly.executor.restore()

    expect(getComputedStyle(element).width).toBe(width)
    expect(element.style.opacity).toBe('0.5')
    expect(element.style.height).toBe('')
  },
)

describe('BrowserExecutor inset references', () => {
  it('keeps mixed-unit inset effects through frames and settles in a fixed container', async () => {
    const { element, animations } = startInsetTransition('10% 0px')

    for (let frame = 0; frame < 3; frame++) {
      await new Promise(requestAnimationFrame)

      const current = element.getAnimations()

      expect(current).toHaveLength(animations.length)

      for (const [index, animation] of animations.entries()) {
        expect(current[index]).toBe(animation)
      }
    }

    await finish(animations)

    expect(element.getAnimations()).toHaveLength(0)
    expect(getComputedStyle(element).top).toBe('20px')
    expect(getComputedStyle(element).left).toBe('0px')
  })

  it.each([
    ['10% 0px', 'blockSize', 'top'],
    ['0px 10%', 'inlineSize', 'left'],
  ] as const)('retargets inset %s when the container %s changes', async (inset, size, side) => {
    const { container, element, animations } = startInsetTransition(inset)

    container.style[size] = '300px'

    await expect
      .poll(() => animations.some((animation) => animation.playState === 'idle'))
      .toBe(true)

    const replacements = element.getAnimations()

    expect(replacements).toHaveLength(animations.length)
    expect(
      replacements.some(
        (animation) =>
          !animations.includes(animation) &&
          animation.effect instanceof KeyframeEffect &&
          side in animation.effect.getKeyframes()[0],
      ),
    ).toBe(true)

    await finish(replacements)

    expect(element.getAnimations()).toHaveLength(0)
    expect(getComputedStyle(element)[side]).toBe('30px')
  })
})
