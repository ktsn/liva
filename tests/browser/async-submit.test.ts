import { application, openEditor, setPlayhead } from './editor-page.ts'
import { expect, test, type Locator } from '@playwright/test'

const base = 'http://127.0.0.1:4180'
const times = [0, 1, 44, 120, 239, 240, 299, 300]
const outcomes = [
  { value: 'success', status: 'Saved', label: '· Saved ✓' },
  { value: 'error', status: 'Request failed', label: '· Failed — try again' },
] as const

async function visibleFeedback(button: Locator) {
  return button
    .locator('span')
    .evaluateAll((elements) =>
      elements
        .filter((element) => getComputedStyle(element).display !== 'none')
        .map((element) => element.textContent?.trim()),
    )
}

async function clickAndSampleStatusTransition(button: Locator, status: string) {
  // Arm the observer before clicking so even a delayed click response cannot miss the animation.
  const transition = await button.evaluateHandle(
    (element, { status: expectedStatus, times: sampleTimes }) => {
      const result = new Promise<string[][]>((resolve, reject) => {
        const statusElement = document.querySelector('[role="status"]')
        // Capture at the status update so a brief overlap cannot settle before sampling.
        const observer = new MutationObserver(capture)

        function capture() {
          if (statusElement?.textContent?.trim() !== expectedStatus) {
            return
          }

          observer.disconnect()
          const animations = element.getAnimations({ subtree: true })
          if (animations.length === 0) {
            reject(new Error('Expected active submit transition animations'))
            return
          }

          // Seek native effects synchronously instead of racing wall-clock delays.
          for (const animation of animations) {
            animation.pause()
          }

          const samples = sampleTimes.map((time) => {
            for (const animation of animations) {
              animation.currentTime = time
            }

            return [...element.querySelectorAll('span')]
              .filter((label) => getComputedStyle(label).display !== 'none')
              .map((label) => label.textContent?.trim() ?? '')
          })

          for (const animation of animations) {
            animation.finish()
          }

          resolve(samples)
        }

        if (!statusElement) {
          reject(new Error('Expected submit status element'))
          return
        }

        observer.observe(statusElement, { subtree: true, childList: true, characterData: true })
      })

      return { result }
    },
    { status, times },
  )

  await button.click()
  return transition.evaluate(({ result }) => result)
}

for (const outcome of outcomes) {
  test(`async submit keeps only the current label during ${outcome.value} completion and retry`, async ({
    page,
  }) => {
    await page.goto(`${base}/async-submit`)
    const button = page.getByTestId('submit')
    await page.getByTestId('submit-outcome').selectOption(outcome.value)

    const completion = await clickAndSampleStatusTransition(button, outcome.status)

    for (const labels of completion) {
      expect(labels).toEqual([outcome.label])
    }

    const retry = await clickAndSampleStatusTransition(button, 'Saving…')

    for (const labels of retry) {
      expect(labels).toEqual(['· Sending…'])
    }
  })

  test(`async submit editor preview keeps labels exclusive throughout pending to ${outcome.value}`, async ({
    page,
  }) => {
    await openEditor(page, '/async-submit')
    const button = application(page).getByTestId('submit')
    await expect(page.getByLabel('Playhead')).toBeVisible()
    await page.getByRole('button', { name: '＋ Add change' }).click()
    await page
      .getByRole('button', { name: `request: pending → ${outcome.value}`, exact: true })
      .click()

    for (const time of times) {
      await setPlayhead(page, time)

      await expect.poll(() => visibleFeedback(button)).toEqual([outcome.label])
    }
  })
}
