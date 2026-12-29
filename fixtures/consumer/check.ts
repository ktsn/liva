import assert from 'node:assert/strict'
import { createServer, build, preview, type ViteDevServer, type PreviewServer } from 'vite'
import { chromium, expect } from '@playwright/test'

const browser = await chromium.launch()

async function exercise(server: ViteDevServer | PreviewServer, dev: boolean) {
  try {
    const page = await browser.newPage()
    page.on('pageerror', (error) => console.error(error))
    const url = server.resolvedUrls?.local[0]
    assert(url, 'Vite did not expose a local URL')
    const [client] = await Promise.all([
      dev ? page.waitForResponse(url + '@vite/client') : undefined,
      page.goto(url),
    ])
    if (client) {
      assert(client.ok(), `Vite client returned HTTP ${client.status()}`)
    }

    const button = page.getByRole('button', { name: 'Toggle opacity' })
    await expect(button).toHaveCSS('opacity', '0.5')

    // A busy renderer can skip every intermediate frame of the 100 ms tween.
    const session = await page.context().newCDPSession(page)
    await session.send('Animation.setPlaybackRate', { playbackRate: 0 })
    let tween
    try {
      await button.click()
      await expect.poll(() => button.evaluate((target) => target.getAnimations().length)).toBe(1)

      tween = await button.evaluateHandle((target) => {
        const [animation] = target.getAnimations()
        animation.currentTime = 50
        const opacity = Number(getComputedStyle(target).opacity)
        // Cancellation can also leave the button at its destination.
        const outcome = animation.finished.then(
          () => 'finished',
          () => 'cancelled',
        )
        return { opacity, outcome }
      })
      const opacity = await tween.evaluate((result) => result.opacity)
      assert(opacity > 0.5 && opacity < 1, `Expected intermediate opacity, got ${opacity}`)
    } finally {
      await session.send('Animation.setPlaybackRate', { playbackRate: 1 })
      await session.detach()
    }

    const outcome = await page.waitForFunction((result) => result.outcome, tween, { timeout: 5000 })
    assert.equal(await outcome.jsonValue(), 'finished')
    await expect(button).toHaveCSS('opacity', '1')
    if (dev) {
      await page.goto(url + '__liva/')
      await expect(page.getByLabel('Application URL')).toBeVisible()
      await expect(
        page
          .frameLocator('iframe[data-liva-preview]')
          .getByRole('button', { name: 'Toggle opacity' }),
      ).toHaveCSS('opacity', '0.5')
    }
    await page.close()
  } finally {
    await server.close()
  }
}

try {
  const options = { host: '127.0.0.1', port: 0 }
  const server = await createServer({ server: options })
  await exercise(await server.listen(), true)
  const output = await build()
  const files = (Array.isArray(output) ? output : [output]).flatMap((result) => {
    assert('output' in result, 'Expected a single production build, not a watcher')
    return result.output
  })
  assert.deepEqual(
    files.filter((item) => item.type === 'asset').map((item) => item.fileName),
    ['index.html'],
  )
  const chunks = files.filter((item) => item.type === 'chunk')
  const ids = new Set(chunks.flatMap((chunk) => Object.keys(chunk.modules)))
  assert.equal([...ids].filter((id) => id.includes('/@vue/runtime-core/dist/')).length, 1)
  for (const id of ids) {
    assert.doesNotMatch(
      id,
      /@liva-ui\/(editor|vite)\/|@vue\/compiler-|\/features\/(drag|layout|spring|interaction|controller|preview|math|reactive|presence|timeout|link)[./]|\/(full-resolution|standard-features)\.js$|\.wasm$/,
      id,
    )
  }
  for (const chunk of chunks) {
    assert.doesNotMatch(chunk.code, /runtime\.history|ReservedOperation|\.reserve\(\)/)
    assert.doesNotMatch(chunk.code, /__liva\/|X-Liva-Session|wasm_bindgen|livaSource|@vite\/client/)
  }
  await exercise(await preview({ preview: options }), false)
} finally {
  await browser.close()
}
