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

/** Select a declaration through its layer's graph shortcut. */
export async function chooseDeclaration(page: Page, layer: string) {
  await page.getByRole('button', { name: '＋ Add change' }).click()
  await page.locator(`[data-layer="${layer}"][data-index="0"]`).click()
}

/** Enter starts unmounted. Leave starts at the mounted composition. */
export async function chooseLifecycle(page: Page, phase: string) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Set start').click()
  const mounted = (await button('Set start').textContent()) !== 'Not mounted'
  if (mounted === (phase === 'enter-default')) {
    await button(mounted ? 'Mounted' : 'Not mounted').click()
  }
  await button('Done').click()
  if (phase === 'leave-default') {
    const staged = await button('Set end state').isVisible()
    await button(staged ? 'Set end state' : '＋ Add change').click()
    await button('Leave').click()
    if (staged) {
      await button('Confirm').click()
    }
  }
}
