import { afterEach, describe, expect, it } from 'vite-plus/test'
import { createBrowserRuntimeHarness } from '../__test__/helpers/browser-runtime.ts'
import type { Definition } from '../model/definition.ts'

const harness = createBrowserRuntimeHarness()
const definition: Definition = {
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
          properties: [{ name: 'inset', value: { kind: 'literal', value: '10% 0px' } }],
        },
      ],
    },
  ],
}

function startInsetTransition() {
  const { assembly, targets } = harness.setup(definition, { active: false })
  const element = targets.get('box')

  if (!element) {
    throw new Error('Expected the inset target')
  }

  const container = document.createElement('div')
  container.style.cssText = 'position:relative;inline-size:200px;block-size:200px'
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

describe('BrowserExecutor inset references', () => {
  it('keeps mixed-unit inset effects through frames and settles in a fixed container', async () => {
    const { element, animations } = startInsetTransition()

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

  it('retargets mixed-unit inset effects when the container resizes', async () => {
    const { container, element, animations } = startInsetTransition()

    container.style.blockSize = '300px'

    await expect
      .poll(() => animations.some((animation) => animation.playState === 'idle'))
      .toBe(true)

    const replacements = element.getAnimations()

    expect(replacements).toHaveLength(animations.length)
    expect(replacements.some((animation) => !animations.includes(animation))).toBe(true)

    await finish(replacements)

    expect(element.getAnimations()).toHaveLength(0)
    expect(getComputedStyle(element).top).toBe('30px')
  })
})
