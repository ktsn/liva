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
    const tween = page.waitForFunction(
      () => {
        const target = document.querySelector('button')
        if (!target) {
          return false
        }
        const opacity = Number(getComputedStyle(target).opacity)
        return opacity > 0.5 && opacity < 1
      },
      undefined,
      { timeout: 5000 },
    )
    await Promise.all([tween, button.click()])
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
    assert.doesNotMatch(chunk.code, /__liva\/|X-Liva-Session|wasm_bindgen|livaSource|@vite\/client/)
  }
  await exercise(await preview({ preview: options }), false)
} finally {
  await browser.close()
}
