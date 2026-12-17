import { expect, type Page } from '@playwright/test'

export function application(page: Page) {
  const frame = page.frame({ name: 'liva-preview' })

  if (!frame) {
    throw new Error('Missing application frame')
  }

  return frame
}

/** Open a playground path in the editor. Each fixture waits for its own ready state. */
export async function openEditor(page: Page, path: string, origin = 'http://127.0.0.1:4180') {
  await page.goto(new URL('/__liva/?url=' + path, origin).href)
}

export async function openLifecycleEditor(page: Page, path: string) {
  await openEditor(page, path)

  await expect(
    application(page).getByRole('button', { name: 'First lifecycle', exact: true }),
  ).toHaveCSS('opacity', '1')
}

export async function expectMessage(page: Page, message: string) {
  await expect
    .poll(() => application(page).evaluate(() => window.__LIVA_EDITOR__!.message))
    .toContain(message)
}

/** Dispatch input in milliseconds. Callers wait for the corresponding preview state. */
export async function setPlayhead(page: Page, time: number) {
  await page.getByLabel('Playhead', { exact: true }).evaluate((element, value) => {
    if (!(element instanceof HTMLInputElement)) {
      throw new Error('Expected playhead')
    }

    element.value = String(value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  }, time)
}
