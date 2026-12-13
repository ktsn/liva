import type { Page } from '@playwright/test'

export function application(page: Page) {
  const frame = page.frame({ name: 'liva-preview' })

  if (!frame) {
    throw new Error('Missing application frame')
  }

  return frame
}
