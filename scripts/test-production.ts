import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { chromium, expect, type Browser, type ConsoleMessage, type Page } from '@playwright/test'
import { build } from 'vite-plus'
import { assertProductionFeatures } from './test-production-features.ts'

const cwd = resolve(import.meta.dirname, '../playground')
const base = 'http://127.0.0.1:4181'

async function inspect(directory: string): Promise<void> {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, item.name)
    if (item.isDirectory()) {
      await inspect(path)
      continue
    }
    assert(!/\.(wasm|map)$/.test(path), `Unexpected compiler/map artifact: ${path}`)
    const content = await readFile(path, 'utf8')
    for (const marker of [
      '__LIVA_EDITOR__',
      '.reserve()',
      'currentUpdate',
      'beforePlayback',
      'runtime.history',
      '/__liva/editor',
      'livaSource',
      'X-Liva-Session',
      'Motion editor',
      'Layout configuration (read-only)',
      'applyEdits',
      'wasm_bindgen',
      'sourceId',
      'mappings',
      resolve(cwd, '..'),
    ]) {
      assert(!content.includes(marker), `Production output contains ${marker}`)
    }
  }
}

function layoutReady(expanded: boolean) {
  const list = document.querySelector('[aria-label="Topics"]')
  const details = document.querySelector('#topic-details-garden')

  if (!list || !!details !== expanded) {
    return false
  }

  return (
    list.getAnimations({ subtree: true }).length === 0 &&
    [
      ...list.querySelectorAll<HTMLElement>(
        '[data-topic], [data-testid="topic-card"], [data-testid="topic-content"], [id^="topic-details-"]',
      ),
    ].every((element) => element.style.transform === '')
  )
}

/** Waits for the requested detail visibility and the card's settled layout. */
async function settledLayout(page: Page, expanded: boolean) {
  await page.waitForFunction(layoutReady, expanded)
  // Recheck after native rendering and Vue's queued Presence callbacks have run.
  await page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )
  await page.waitForFunction(layoutReady, expanded)
}

async function layoutPlayback(page: Page) {
  await page.goto(`${base}/layout-animation`)
  const list = page.getByRole('list', { name: 'Topics' })
  const garden = page.getByRole('button', { name: 'A garden in a small space', exact: true })
  const gardenCard = page.locator('[data-topic="garden"] [data-testid="topic-card"]')
  await garden.waitFor()
  await settledLayout(page, false)
  const receivers = await page.locator('[data-topic]').elementHandles()
  const closedHeight = await gardenCard.evaluate(
    (element) => element.getBoundingClientRect().height,
  )

  const sorting = page.waitForFunction(
    () =>
      [...document.querySelectorAll<HTMLElement>('[data-topic]')].filter(
        (element) => element.style.transform,
      ).length > 1,
  )
  await Promise.all([
    sorting,
    page.getByRole('button', { name: 'Reverse order', exact: true }).click(),
  ])
  await settledLayout(page, false)

  assert.deepEqual(
    await page
      .locator('[data-topic]')
      .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-topic'))),
    ['table', 'walk', 'garden'],
  )

  for (const receiver of receivers) {
    assert(
      await receiver.evaluate((element) => element.isConnected),
      'Reorder replaced a keyed receiver',
    )
  }

  await garden.click()
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLElement>('[data-topic="garden"] [data-testid="topic-card"]')?.style
        .transform,
  )
  await garden.click()
  await settledLayout(page, false)

  assert.equal(await garden.getAttribute('aria-expanded'), 'false')
  assert.equal(
    await gardenCard.evaluate((element) => element.getBoundingClientRect().height),
    closedHeight,
  )
  assert.equal(
    await gardenCard.evaluate((element) => getComputedStyle(element).borderTopLeftRadius),
    '18px',
  )

  await garden.click()
  await settledLayout(page, true)

  assert.equal(
    await gardenCard.evaluate((element) => getComputedStyle(element).borderTopLeftRadius),
    '26px',
  )
  assert(
    (await gardenCard.evaluate((element) => getComputedStyle(element).boxShadow)).includes(
      '12px 28px',
    ),
    'Current expanded shadow was not restored',
  )
  assert(
    await gardenCard.evaluate((element) =>
      ['width', 'height', 'inline-size', 'block-size'].every(
        (property) => element.style.getPropertyValue(property) === '',
      ),
    ),
    'Generated dimensions survived playback',
  )

  await garden.click()
  await page.getByRole('link', { name: 'Toggle', exact: true }).click()
  await page.getByRole('switch', { name: 'Notifications' }).waitFor()
  await page.waitForFunction(() => document.getAnimations().length === 0)

  for (const receiver of receivers) {
    assert(
      !(await receiver.evaluate((element) => element.isConnected)),
      'Removed route retained an old receiver',
    )
  }

  await page.getByRole('link', { name: 'Layout transitions', exact: true }).click()
  await garden.waitFor()
  await settledLayout(page, false)

  assert.deepEqual(
    await page
      .locator('[data-topic]')
      .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-topic'))),
    ['garden', 'walk', 'table'],
  )
  assert.equal(await garden.getAttribute('aria-expanded'), 'false')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await garden.click()
  await settledLayout(page, true)

  assert.equal(
    await gardenCard.evaluate((element) => getComputedStyle(element).borderTopLeftRadius),
    '26px',
  )
  assert.equal(await list.evaluate((element) => element.getAnimations({ subtree: true }).length), 0)
  await garden.click()
  await settledLayout(page, false)
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  assert.equal(
    await gardenCard.evaluate((element) => getComputedStyle(element).borderTopLeftRadius),
    '18px',
  )
  assert.equal(await page.locator('[data-liva-editor]').count(), 0)
  assert.equal(await page.evaluate(() => '__LIVA_EDITOR__' in window), false)
}

/** Runs the same built SFC through the generated and manually assembled Vue entries. */
async function generatedPlayback(page: Page, entry: 'generated' | 'custom') {
  const diagnostics: string[] = []
  const capture = (message: ConsoleMessage) => {
    if (message.type() === 'warning') {
      diagnostics.push(message.text())
    }
  }

  page.on('console', capture)

  try {
    const url = new URL('/playback/tests/generated-playback.html', base)

    if (entry === 'custom') {
      url.searchParams.set('custom', '')
    }

    await page.goto(url.href)
    const replay = page.getByRole('button', { name: 'Replay', exact: true })
    const toggle = page.getByRole('button', { name: 'Toggle playback' })

    await expect(replay).toHaveCSS('--state', 'off')

    await toggle.click()

    await expect(replay).toHaveCSS('--state', 'on')
    await expect(replay).toHaveCSS('opacity', '1')
    await expect(replay).toHaveCSS('border-radius', '6px')
    assert.equal(await replay.evaluate((button) => button.style.transform), 'translateX(20px)')

    await page.getByRole('button', { name: 'Move target' }).click()

    await expect
      .poll(() => replay.evaluate((button) => parseFloat(getComputedStyle(button).translate)))
      .toBe(10)

    await toggle.click()

    await expect(replay).toHaveCSS('--state', 'off')
    await expect(replay).toHaveCSS('translate', '0px')
    await expect(replay).toHaveCSS('border-radius', '2px')
    assert.equal(await replay.evaluate((button) => button.style.transform), '')

    await page.getByRole('button', { name: 'Unmount playback' }).click()

    await expect(page.locator('#app > *')).toHaveCount(0)
    assert.deepEqual(diagnostics, [])
  } finally {
    page.off('console', capture)
  }
}

await assertProductionFeatures()

for (const mode of ['production', 'development']) {
  const outDir = await mkdtemp(resolve(tmpdir(), 'liva-production-'))
  let server: ChildProcessWithoutNullStreams | undefined
  let browser: Browser | undefined

  try {
    execFileSync('vp', ['build', '--mode', mode, '--outDir', outDir, '--emptyOutDir'], {
      cwd,
      stdio: 'inherit',
    })
    // Give the fixture its own module graph so it cannot affect the playground's build.
    await build({
      root: cwd,
      mode,
      base: '/playback/',
      build: {
        outDir: resolve(outDir, 'playback'),
        emptyOutDir: true,
        rolldownOptions: { input: resolve(cwd, 'tests/generated-playback.html') },
      },
    })
    await inspect(outDir)

    server = spawn(
      'vp',
      ['preview', '--host', '127.0.0.1', '--port', '4181', '--strictPort', '--outDir', outDir],
      { cwd, stdio: 'pipe', detached: true },
    )
    let output = ''
    server.stdout.on('data', (chunk) => {
      output += chunk
    })
    server.stderr.on('data', (chunk) => {
      output += chunk
    })

    let ready = false
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) {
        throw new Error(output)
      }

      try {
        ready = stripVTControlCharacters(output).includes(base) && (await fetch(base)).ok
      } catch {
        /* Wait for the preview listener. */
      }

      if (ready) {
        break
      }

      await new Promise((done) => setTimeout(done, 100))
    }
    assert(ready, `Preview did not start: ${output}`)
    const response = await fetch(`${base}/__liva/editor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert(response.status >= 400, `Editor route accepted POST: ${response.status}`)
    browser = await chromium.launch()
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(base)
    assert.equal(await page.locator('[data-liva-editor]').count(), 0)
    assert.equal(await page.evaluate(() => '__LIVA_EDITOR__' in window), false)
    const toggle = page.getByRole('switch', { name: 'Notifications' })
    await toggle.click()
    await page.waitForFunction(() => {
      const thumb = document.querySelector('[data-testid="thumb"]')
      return (
        thumb &&
        parseFloat(getComputedStyle(thumb).translate) === 24 &&
        document.getAnimations().length === 0
      )
    })
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    await page.getByRole('link', { name: 'Beacon', exact: true }).click()
    await page.getByRole('button', { name: 'Activate', exact: true }).click()
    assert.equal(await page.getByRole('switch').count(), 0)
    assert.equal(
      await page.getByRole('button', { name: 'Active', exact: true }).getAttribute('aria-pressed'),
      'true',
    )

    await page.goto(`${base}/drag`)
    await page.getByTestId('draggable-card').waitFor()
    assert.equal(await page.getByRole('switch').count(), 0)
    assert.equal(await page.evaluate(() => '__LIVA_EDITOR__' in window), false)
    await layoutPlayback(page)
    await generatedPlayback(page, 'generated')
    await generatedPlayback(page, 'custom')

    assert.deepEqual(errors, [])
    console.log(`Production isolation and playback passed (${mode} mode).`)
  } finally {
    try {
      await browser?.close()

      if (server?.exitCode === null && server.pid !== undefined) {
        const stopped = once(server, 'exit')

        process.kill(-server.pid, 'SIGTERM')
        await stopped
      }
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }
}
