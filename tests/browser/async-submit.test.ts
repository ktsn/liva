import { application, openEditor, setPlayhead } from './editor-page.ts'
import { expect, test, type Locator } from '@playwright/test'

const base = 'http://127.0.0.1:4180'
const times = [0, 1, 44, 120, 239, 240, 299, 300]
const outcomes = [
  { value: 'success', status: 'Saved', label: '· Saved ✓' },
  { value: 'error', status: 'Request failed', label: '· Failed — try again' },
] as const

async function observeStatusTransition(button: Locator, status: string) {
  // Arm the observer before clicking so even a delayed click response cannot miss the animation.
  const transition = await button.evaluateHandle(
    (element, { status: expectedStatus, times: sampleTimes }) => {
      function visibleLabels() {
        return [...element.querySelectorAll('span')]
          .filter((label) => getComputedStyle(label).display !== 'none')
          .map((label) => label.textContent?.trim() ?? '')
      }

      // Read the source state before Vue handles the click, even if actionability took time.
      const atClick = new Promise<string[]>((resolve) => {
        element.addEventListener('click', () => resolve(visibleLabels()), {
          capture: true,
          once: true,
        })
      })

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

            return visibleLabels()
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

      return { atClick, result }
    },
    { status, times },
  )

  return () =>
    transition.evaluate(async ({ atClick, result }) => ({
      atClick: await atClick,
      samples: await result,
    }))
}

for (const outcome of outcomes) {
  test(`async submit keeps only the current label during ${outcome.value} completion and retry`, async ({
    page,
  }) => {
    // Advance the request explicitly and hold the feedback deadline through the retry.
    const start = Date.UTC(2026, 0, 1)
    await page.clock.install({ time: start - 60_000 })
    await page.goto(`${base}/async-submit`)
    await page.clock.pauseAt(start)

    const button = page.getByTestId('submit')
    await page.getByTestId('submit-outcome').selectOption(outcome.value)

    const completion = await observeStatusTransition(button, outcome.status)
    await button.click()
    await page.clock.runFor(800)

    for (const labels of (await completion()).samples) {
      expect(labels).toEqual([outcome.label])
    }

    const retry = await observeStatusTransition(button, 'Saving…')
    await button.click()

    const { atClick, samples } = await retry()
    expect(atClick).toEqual([outcome.label])

    for (const labels of samples) {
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

    await using sample = await button.evaluateHandle((element) => {
      // Keep the full-length effect because getAnimations() drops it at 300 ms.
      let feedback: Animation | undefined

      return () => {
        feedback ??= element
          .getAnimations()
          .find((animation) => animation.effect?.getTiming().duration === 300)

        const labels = [...element.querySelectorAll('span')]
          .filter((label) => getComputedStyle(label).display !== 'none')
          .map((label) => label.textContent?.trim())

        return { time: feedback?.currentTime, labels }
      }
    })

    for (const time of times) {
      await setPlayhead(page, time)

      await expect
        .poll(() => sample.evaluate((read) => read()))
        .toEqual({ time, labels: [outcome.label] })
    }
  })
}
