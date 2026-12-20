import type { Locator } from '@playwright/test'

// A Playwright round trip can outlast the leave. Sample in the page from the first
// frame after the click until the native effect finishes.
export async function expectVisibleLeave(button: Locator, row: Locator, before?: number) {
  const handle = await row.elementHandle()
  const observation = await button.evaluateHandle(
    (trigger, { element, siblingTop }) => {
      async function observe() {
        await new Promise<void>((resolve) => {
          trigger.addEventListener('click', () => requestAnimationFrame(() => resolve()), {
            once: true,
          })
        })

        const animations = element.getAnimations()
        const [leave] = animations
        if (animations.length !== 1 || leave?.playState !== 'running') {
          throw new Error('Expected one running leave animation')
        }

        const sibling = element.nextElementSibling
        const finished = leave.finished.then(() => true)
        while (true) {
          const { width, height } = element.getBoundingClientRect()
          if (!width || !height || getComputedStyle(element).visibility !== 'visible') {
            throw new Error('Row disappeared during leave')
          }
          if (siblingTop !== undefined && sibling?.getBoundingClientRect().top !== siblingTop) {
            throw new Error('Sibling moved during leave')
          }

          const frame = new Promise<boolean>((resolve) =>
            requestAnimationFrame(() => resolve(false)),
          )
          if (await Promise.race([finished, frame])) {
            return
          }
        }
      }

      return { done: observe() }
    },
    { element: handle, siblingTop: before },
  )

  try {
    await Promise.all([observation.evaluate(({ done }) => done), button.click()])
  } finally {
    await observation.dispose()
    await handle.dispose()
  }
}
