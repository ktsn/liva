import { expectVisibleLeave } from './observe-leave.ts'
import { chooseDeclaration, application, openEditor } from './editor-page.ts'
import { copyFile, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Page } from '@playwright/test'
import { defineConfig } from '@vizejs/vite-plugin/vite-plus'
import { createServer } from 'vite-plus'
import type { InstanceBinding } from '../../packages/vue/src/compiled.ts'

declare global {
  interface Window {
    records: Set<InstanceBinding>
    diagnostics: unknown[]
  }
}

const base = 'http://127.0.0.1:4180'
const playground = new URL('../../playground/', import.meta.url)

type HmrFixture = { file: string; pageUrl: string; componentUrl: string }

const hmrTest = test.extend<{ hmr: HmrFixture }>({
  async hmr({ browserName }, use) {
    // Prepare and remove each copy outside the lifetime of its Vite watcher and module graph.
    const directory = await mkdtemp(join(await realpath(tmpdir()), `liva-hmr-${browserName}-`))

    try {
      await Promise.all([
        ...['Hmr.vue', 'hmr.html', 'hmr.ts'].map((file) =>
          copyFile(new URL(`tests/${file}`, playground), join(directory, file)),
        ),
        symlink(new URL('node_modules/', playground), join(directory, 'node_modules'), 'junction'),
      ])

      const { default: liva } = await import('../../packages/vite/dist/index.js')
      const configure = defineConfig(
        {
          root: directory,
          cacheDir: join(directory, '.vite'),
          plugins: [liva()],
          server: {
            host: '127.0.0.1',
            port: 0,
            fs: { allow: [directory, fileURLToPath(new URL('../', playground))] },
            // Only Hmr.vue changes during a test. The entry files must stay loaded
            // while we observe updates to the component.
            watch: { ignored: [join(directory, 'hmr.html'), join(directory, 'hmr.ts')] },
          },
        },
        { tasks: false },
      )
      const config = await configure({ command: 'serve', mode: 'development' })
      const server = await createServer({ ...config, configFile: false })

      try {
        await server.listen()
        const origin = server.resolvedUrls?.local[0]

        if (!origin) {
          throw new Error('Expected the HMR server to listen on a local URL')
        }

        await use({
          file: join(directory, 'Hmr.vue'),
          pageUrl: new URL('hmr.html', origin).href,
          componentUrl: new URL('Hmr.vue', origin).href,
        })
      } finally {
        await server.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
})

// The server can serve the new loader before Vue remounts the component in the browser.
async function updateHmrComponent(page: Page, hmr: HmrFixture, source: string) {
  const component = new URL(hmr.componentUrl)

  const updated = await page.evaluateHandle(
    async ({ origin, path: componentPath }) => {
      const { createHotContext } = await import(`${origin}/@vite/client`)
      const hot = createHotContext('/tests/hmr-observer')

      return {
        finished: new Promise<void>((resolve) => {
          const complete = ({ updates }: { updates: { path: string }[] }) => {
            if (!updates.some(({ path }) => path.split('?')[0] === componentPath)) {
              return
            }

            hot.off('vite:afterUpdate', complete)
            resolve()
          }

          hot.on('vite:afterUpdate', complete)
        }),
      }
    },
    { origin: component.origin, path: component.pathname },
  )

  await writeFile(hmr.file, source)
  await updated.evaluate(({ finished }) => finished)
  await updated.dispose()
}

async function hmrLoaderCode(page: Page, componentUrl: string) {
  const response = await page.request.get(`${componentUrl}?vue&type=liva&index=0&lang.liva`)

  expect(response.ok()).toBe(true)

  return response.text()
}

test.describe('toggle demo', () => {
  test('mounts OFF and ON side by side with only accessible switch controls', async ({ page }) => {
    await page.goto(base)

    const first = page.getByRole('switch', { name: 'Notifications' })
    const second = page.getByRole('switch', { name: 'Product updates' })
    await expect(page.getByRole('switch')).toHaveCount(2)
    await expect(first).toHaveAttribute('aria-checked', 'false')
    await expect(second).toHaveAttribute('aria-checked', 'true')
    await expect(first).toHaveCSS('background-color', 'rgb(136, 136, 136)')
    await expect(second).toHaveCSS('background-color', 'rgb(52, 178, 123)')
    await expect(first.getByTestId('thumb')).toHaveCSS('translate', '0px')
    await expect(second.getByTestId('thumb')).toHaveCSS('translate', '24px')

    const layout = await page.getByRole('switch').evaluateAll((elements) =>
      elements.map((element) => ({
        x: element.getBoundingClientRect().x,
        y: element.getBoundingClientRect().y,
      })),
    )
    expect(layout).toHaveLength(2)

    expect(layout[1].x).toBeGreaterThan(layout[0].x)
    expect(layout[1].y).toBe(layout[0].y)
    await expect(page.getByRole('main')).toHaveText('')
  })

  test('animates both directions and retargets an interrupted thumb movement', async ({ page }) => {
    await page.goto(base)

    const first = page.getByRole('switch', { name: 'Notifications' })
    const thumb = first.getByTestId('thumb')

    // Hold each spring before the click round trip can outlast it.
    async function holdSpring(sampleTime: number) {
      await thumb.evaluate((element, time) => {
        const observer = new MutationObserver(() => {
          observer.disconnect()
          const [spring] = element.getAnimations()
          if (spring) {
            spring.pause()
            spring.currentTime = time
          }
        })

        observer.observe(element.parentElement!, { attributeFilter: ['aria-checked'] })
      }, sampleTime)
    }

    const position = () =>
      thumb.evaluate((element) => parseFloat(getComputedStyle(element).translate))

    // Interrupt before the first overshoot, while the thumb is between endpoints.
    await holdSpring(80)
    await first.click()

    const intermediate = await position()
    expect(intermediate).toBeGreaterThan(0)
    expect(intermediate).toBeLessThan(24)

    const opening = await thumb.evaluateHandle((element) => ({
      outcome: element.getAnimations()[0].finished.then(
        () => 'finished',
        (error) => error.name,
      ),
    }))

    // Inherited velocity carries the thumb farther right before it turns back.
    await holdSpring(30)
    await first.click()

    expect(await opening.evaluate(({ outcome }) => outcome)).toBe('AbortError')
    expect(await position()).toBeGreaterThan(intermediate)

    await thumb.evaluate((element) => {
      element.getAnimations()[0].currentTime = 120
    })

    const returning = await position()
    expect(returning).toBeGreaterThan(0)
    expect(returning).toBeLessThan(intermediate)
    await thumb.evaluate((element) => element.getAnimations()[0].play())

    await expect
      .poll(() => first.evaluate((element) => element.getAnimations({ subtree: true }).length))
      .toBe(0)
    await expect(thumb).toHaveCSS('translate', '0px')
    await expect(first).toHaveCSS('background-color', 'rgb(136, 136, 136)')

    await first.click()

    await expect
      .poll(() => first.evaluate((element) => element.getAnimations({ subtree: true }).length))
      .toBe(0)
    await expect(thumb).toHaveCSS('translate', '24px')
    await expect(first).toHaveCSS('background-color', 'rgb(52, 178, 123)')
  })

  test('keeps switches independent through keyboard activation and rapid reversals', async ({
    page,
  }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(base)

    const first = page.getByRole('switch', { name: 'Notifications' })
    const second = page.getByRole('switch', { name: 'Product updates' })

    // Pair each click with its previous checked state, even if multiple mutations
    // arrive together. The final assertions supply the last value for each switch.
    function observeSwitch(button: typeof first) {
      return button.evaluateHandle((element) => {
        let clicks = 0
        const changes: [number, string | null][] = []
        element.addEventListener('click', () => clicks++, true)

        const observer = new MutationObserver((records) => {
          for (const record of records) {
            changes.push([clicks, record.oldValue])
          }
        })
        observer.observe(element, { attributeFilter: ['aria-checked'], attributeOldValue: true })
        return changes
      })
    }

    await using notifications = await observeSwitch(first)
    await using updates = await observeSwitch(second)

    await first.focus()
    await page.keyboard.press('Space')
    await expect(first).toHaveAttribute('aria-checked', 'true')
    await expect(second).toHaveAttribute('aria-checked', 'true')

    for (let i = 0; i < 5; i++) {
      await first.click()
    }

    await expect(first).toHaveAttribute('aria-checked', 'false')
    await expect
      .poll(() => first.evaluate((element) => element.getAnimations({ subtree: true }).length))
      .toBe(0)
    await expect(first.getByTestId('thumb')).toHaveCSS('translate', '0px')
    await expect(second.getByTestId('thumb')).toHaveCSS('translate', '24px')

    await second.focus()
    await page.keyboard.press('Enter')
    await expect(second).toHaveAttribute('aria-checked', 'false')
    await expect(first).toHaveAttribute('aria-checked', 'false')

    expect(await notifications.jsonValue()).toEqual([
      [1, 'false'],
      [2, 'true'],
      [3, 'false'],
      [4, 'true'],
      [5, 'false'],
      [6, 'true'],
    ])
    expect(await updates.jsonValue()).toEqual([[1, 'true']])
    expect(errors).toEqual([])
  })
})

test('demo routes mount one demo at a time and support browser navigation', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const definitions = () =>
    application(page).evaluate(() =>
      [...window.__LIVA_EDITOR__!.entries.values()]
        .map((entry) => entry.binding.definition.name)
        .toSorted(),
    )

  await page.goto(base + '/__liva/')
  const app = page.frameLocator('iframe')
  const address = page.getByLabel('Application URL')
  await expect(address).toHaveValue(`/toggle`)
  await expect(app.getByRole('switch')).toHaveCount(2)
  await expect.poll(definitions).toEqual(['toggle', 'toggle'])

  await app.getByRole('link', { name: 'Beacon', exact: true }).click()
  await expect(address).toHaveValue(`/beacon`)
  await expect(app.getByRole('link', { name: 'Beacon', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await expect(app.getByRole('switch')).toHaveCount(0)
  await expect.poll(definitions).toEqual(['beacon'])
  await app.getByRole('button', { name: 'Activate', exact: true }).click()
  await expect(app.getByRole('button', { name: 'Active', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  await app.getByRole('link', { name: 'Drag', exact: true }).click()
  await expect(address).toHaveValue(`/drag`)
  await expect(app.getByTestId('draggable-card')).toBeVisible()
  await expect(app.getByRole('button', { name: 'Active', exact: true })).toHaveCount(0)
  await expect.poll(definitions).toEqual(['card'])

  await application(page).evaluate(() => history.back())
  await expect(address).toHaveValue(`/beacon`)
  await expect(app.getByRole('button', { name: 'Activate', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  )
  await expect(app.getByTestId('draggable-card')).toHaveCount(0)
  await expect.poll(definitions).toEqual(['beacon'])

  await page.reload()
  await expect(app.getByRole('heading', { name: 'Beacon', exact: true })).toBeVisible()
  await expect.poll(definitions).toEqual(['beacon'])
  expect(errors).toEqual([])
})

test('nearest-root registration handles nested roots and conditional targets', async ({ page }) => {
  await page.goto(`${base}/tests/lifecycle.html`)
  const count = () => page.evaluate(() => window.records.size)
  await expect.poll(count).toBe(2)
  expect(await page.evaluate(() => window.diagnostics)).toEqual([])
  await page.getByRole('button', { name: 'Outer', exact: true }).click()
  await expect
    .poll(() =>
      page.locator('#outer-thumb').evaluate((e) => parseFloat(getComputedStyle(e).translate)),
    )
    .toBe(20)
  expect(
    await page.locator('#inner-thumb').evaluate((e) => parseFloat(getComputedStyle(e).translate)),
  ).toBe(0)

  await page.getByRole('button', { name: 'Target', exact: true }).click()
  await page.getByRole('button', { name: 'Outer', exact: true }).click()
  await page.getByRole('button', { name: 'Target', exact: true }).click()
  await expect
    .poll(() =>
      page.locator('#outer-thumb').evaluate((e) => parseFloat(getComputedStyle(e).translate)),
    )
    .toBe(0)

  const inner = page.getByRole('button', { name: 'Inner', exact: true })
  const mount = page.getByRole('button', { name: 'Mount', exact: true })

  // Vue flushes the update before the next native click listener. Hold the tween
  // here because the round trip to Playwright can outlast it.
  await using tracks = await inner.evaluateHandle((button) => {
    const effects: { id: string; animation: Animation; progress?: number | null }[] = []

    function holdTween() {
      for (const target of document.querySelectorAll('#inner, #inner-thumb')) {
        for (const animation of target.getAnimations()) {
          if (animation.playState !== 'running') {
            continue
          }

          animation.pause()
          animation.currentTime = Number(animation.effect?.getComputedTiming().endTime) / 2
          effects.push({ id: target.id, animation })
        }
      }
    }

    button.addEventListener('click', holdTween, { once: true })
    return effects
  })

  await inner.click()

  await mount.evaluate((button, effects) => {
    function recordProgress() {
      for (const track of effects) {
        track.progress = track.animation.effect?.getComputedTiming().progress
      }
    }

    button.addEventListener('click', recordProgress, { capture: true, once: true })
  }, tracks)
  await mount.click()
  await expect.poll(count).toBe(0)

  // Detached targets disappear from document.getAnimations() even without cancellation.
  expect(
    await tracks.evaluate((effects) =>
      effects.map(({ id, progress, animation }) => ({
        id,
        progress,
        state: animation.playState,
      })),
    ),
  ).toEqual([
    { id: 'inner', progress: 0.5, state: 'idle' },
    { id: 'inner-thumb', progress: 0.5, state: 'idle' },
  ])
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

hmrTest('compiled object inputs track mutations and replacement', async ({ page, hmr }) => {
  await writeFile(
    hmr.file,
    `<script setup lang="ts">
import { reactive } from 'vue'
const theme = reactive({ color: { opacity: 0.2 } })
</script>
<template>
  <div v-liva:shade="{ theme }">
    <button @click="theme.color.opacity += 0.1">Update</button>
    <button @click="theme.color = { opacity: 0.5 }">Replace</button>
  </div>
</template>
<liva lang="liva">
motion shade(theme: { color: { opacity: number } }) {
  let style = { opacity: theme.color.opacity }
  layer base { opacity: \${style.opacity} }
}
</liva>`,
  )

  await page.goto(hmr.pageUrl)
  const update = page.getByRole('button', { name: 'Update' })
  const root = page.locator('#app > div')

  await expect(root).toHaveCSS('opacity', '0.2')

  await update.click()
  await expect(root).toHaveCSS('opacity', '0.3')

  await page.getByRole('button', { name: 'Replace' }).click()
  await expect(root).toHaveCSS('opacity', '0.5')

  await update.click()
  await expect(root).toHaveCSS('opacity', '0.6')
})

hmrTest(
  'invalid source retains last valid definition and fixed source resumes HMR',
  { lock: '-exclusive-' },
  async ({ page, hmr }) => {
    const original = await readFile(hmr.file, 'utf8')

    await page.goto(hmr.pageUrl)
    const button = page.getByRole('button', { name: /^HMR (true|false)$/ })
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')

    await updateHmrComponent(page, hmr, original.replace('duration: 50', 'duration: invalid'))

    await expect
      .poll(async () => (await page.request.get(`${hmr.componentUrl}?raw`)).text())
      .toContain('invalid')

    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)

    // Vue can replace the button during HMR. A page reload would also start green.
    const originalDocument = await page.evaluateHandle(() => document)
    await writeFile(hmr.file, original.replace('background-color: red', 'background-color: green'))
    await expect(button).toHaveCSS('background-color', 'rgb(0, 128, 0)')
    await expect.poll(() => button.evaluate((e) => e.getAnimations().length)).toBe(0)
    expect(await originalDocument.evaluate((previous) => previous === document)).toBe(true)
    await originalDocument.dispose()

    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')

    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 128, 0)')
    await expect.poll(() => button.evaluate((e) => e.getAnimations().length)).toBe(0)
  },
)

test('generated Presence preserves authored local components and directives', async ({ page }) => {
  await page.goto(`${base}/tests/feature-layout.html`)
  const authored = page.getByTestId('authored-presence')

  await expect(authored).toHaveText('Authored component')
  await expect(authored).toHaveAttribute('data-authored', 'true')

  const setup = page.getByTestId('authored-setup-presence')
  await expect(setup).toHaveText('Authored setup component')
  await expect(setup).toHaveAttribute('data-authored', 'true')
})

test('reflows a static sibling immediately when local Presence removes the leave DOM', async ({
  page,
}) => {
  await page.goto(`${base}/tests/feature-layout.html`)
  const remove = page.getByRole('button', { name: 'Remove first item' })
  const departing = page.getByTestId('departing')
  const survivor = page.getByTestId('survivor')
  const top = () => survivor.evaluate((element) => element.getBoundingClientRect().top)
  const before = await top()

  const observation = await survivor.evaluateHandle((element) => ({
    done: new Promise<{ top: number; projected: boolean }>((resolve) => {
      const observer = new MutationObserver(() => {
        if (element.parentElement?.querySelector('[data-testid="departing"]')) {
          return
        }

        observer.disconnect()
        queueMicrotask(() =>
          resolve({
            top: element.getBoundingClientRect().top,
            projected: getComputedStyle(element).transform !== 'none',
          }),
        )
      })

      observer.observe(element.parentElement!, { childList: true })
    }),
  }))

  await expectVisibleLeave(remove, departing, before)

  const handoff = await observation.evaluate(({ done }) => done)

  await observation.dispose()

  expect(handoff.top).toBeLessThan(before)
  expect(handoff.projected).toBe(false)
  await expect(departing).toHaveCount(0)
  await expect(survivor).toHaveCSS('transform', 'none')
  expect(await top()).toBe(handoff.top)
})

hmrTest(
  'hot updates add and remove spring imports with their live definition',
  { lock: '-exclusive-' },
  async ({ page, hmr }) => {
    const original = await readFile(hmr.file, 'utf8')
    const spring = original.replace('tween(duration: 50)', 'spring(duration: 600, bounce: 0.2)')
    const invalid = spring.replace('duration: 600', 'duration: invalid')
    const tween = original.replace('duration: 50', 'duration: 250')

    await page.goto(hmr.pageUrl)
    const button = page.getByRole('button', { name: /^HMR (true|false)$/ })
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')
    const moduleCode = () => hmrLoaderCode(page, hmr.componentUrl)

    async function clickAndCheckMotion(expected: number, dominant: 'red' | 'blue') {
      // Playwright can return from click after the effect has already been removed.
      const observation = await button.evaluateHandle((element) => {
        const sample = new Promise<Animation[]>((resolve) => {
          element.addEventListener('click', () => resolve(element.getAnimations()), {
            capture: true,
            once: true,
          })
        }).then(async (previous) => {
          await new Promise(requestAnimationFrame)

          const animation = element
            .getAnimations()
            .find(
              (candidate) =>
                !previous.includes(candidate) &&
                candidate.effect instanceof KeyframeEffect &&
                candidate.effect.getKeyframes().some((frame) => 'backgroundColor' in frame),
            )

          if (!animation?.effect) {
            throw new Error('Expected a new background color animation')
          }

          const duration = animation.effect.getComputedTiming().duration
          const time = animation.currentTime

          // At one fifth of the duration this spring has crossed halfway, while ease has not.
          animation.currentTime = Number(duration) / 5
          const color = getComputedStyle(element).backgroundColor
          animation.currentTime = time

          return { duration, color }
        })

        return { sample }
      })

      await button.click()
      const { duration, color } = await observation.evaluate((result) => result.sample)
      await observation.dispose()

      expect(duration).toBe(expected)

      const channels = /^rgb\((\d+), 0, (\d+)\)$/.exec(color)
      const red = Number(channels?.[1])
      const blue = Number(channels?.[2])
      const [stronger, weaker] = dominant === 'red' ? [red, blue] : [blue, red]

      expect(weaker, color).toBeGreaterThan(0)
      expect(stronger, color).toBeGreaterThan(weaker)
    }

    await updateHmrComponent(page, hmr, spring)
    await expect.poll(moduleCode).toContain('springFeature')
    await clickAndCheckMotion(600, 'blue')
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')

    await updateHmrComponent(page, hmr, invalid)
    await expect
      .poll(async () => (await page.request.get(`${hmr.componentUrl}?raw`)).text())
      .toContain('duration: invalid')
    await expect.poll(moduleCode).toContain('springFeature')
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)

    const wasActive = (await button.textContent())?.includes('true')
    await clickAndCheckMotion(600, wasActive ? 'red' : 'blue')
    await expect(button).toHaveText(`HMR ${!wasActive}`)
    await expect(button).toHaveCSS(
      'background-color',
      wasActive ? 'rgb(255, 0, 0)' : 'rgb(0, 0, 255)',
    )

    await updateHmrComponent(page, hmr, tween)
    await expect.poll(moduleCode).not.toContain('springFeature')
    await expect(button).toHaveText('HMR false')

    await clickAndCheckMotion(250, 'red')
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')
  },
)

hmrTest(
  'keeps a valid Motion after HMR rejects a conflicting Presence structure',
  { lock: '-exclusive-' },
  async ({ page, hmr }) => {
    const original = await readFile(hmr.file, 'utf8')
    const withLeave = original.replace(
      '  @tween(duration: 50)',
      '  @tween(duration: 400) leave { box { opacity: 0 } }\n  @tween(duration: 50)',
    )
    const conflict = withLeave
      .replace('<button v-liva', '<Transition><button v-if="true" v-liva')
      .replace('</button>', '</button></Transition>')
    const corrected = conflict.replace('<Transition>', '').replace('</Transition>', '')

    await page.goto(hmr.pageUrl)
    const button = page.getByRole('button', { name: /^HMR (true|false)$/ })
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')
    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')

    const rejected = await page.evaluateHandle(async (origin) => {
      const { createHotContext } = await import(`${origin}/@vite/client`)
      const hot = createHotContext('/tests/presence-hmr-observer')
      const diagnostics = new Promise<string>((resolve) => {
        const receive = (event: { diagnostics: { message: string }[] }) => {
          hot.off('liva:diagnostics', receive)
          resolve(event.diagnostics.map(({ message }) => message).join('\n'))
        }

        hot.on('liva:diagnostics', receive)
      })

      return { diagnostics }
    }, new URL(hmr.componentUrl).origin)

    await writeFile(hmr.file, conflict)
    expect(await rejected.evaluate(({ diagnostics }) => diagnostics)).toContain(
      'Vue Transition conflicts with Liva lifecycle ownership',
    )
    await rejected.dispose()
    const code = await hmrLoaderCode(page, hmr.componentUrl)
    expect(code).not.toContain('presenceFeature')
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')

    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')

    await writeFile(hmr.file, corrected)

    await expect.poll(() => hmrLoaderCode(page, hmr.componentUrl)).toContain('presenceFeature')
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')

    await button.click()
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')
  },
)

hmrTest(
  'packaged editor isolates normal pages and reconnects after navigation',
  async ({ page, hmr }) => {
    await page.goto(hmr.pageUrl)
    await expect(page.getByRole('button', { name: /^HMR (true|false)$/ })).toBeVisible()
    expect(await page.evaluate(() => Object.hasOwn(window, '__LIVA_EDITOR__'))).toBe(false)

    await openEditor(page, '/hmr.html', hmr.pageUrl)
    const address = page.getByLabel('Application URL')
    const timeline = page.getByLabel('Playhead')
    await expect(timeline).toBeVisible()
    await expect(page.locator('main')).toHaveCSS('display', 'grid')

    const frame = application(page)
    const reloaded = page.waitForEvent('framenavigated', (target) => target === frame)
    await frame.evaluate(() => location.reload())
    await reloaded
    await expect(
      application(page).getByRole('button', { name: /^HMR (true|false)$/ }),
    ).toBeVisible()
    await expect(timeline).toBeVisible()

    const preview = page.locator('iframe[data-liva-preview]')
    const alert = page.getByRole('alert')

    async function expectRejected(url: string, current: string) {
      const original = await preview.evaluateHandle((el: HTMLIFrameElement) => el.contentDocument)

      await address.fill(url)
      await expect(address).toHaveValue(url)
      await expect(address).toHaveAttribute('aria-invalid', 'false')
      await expect(alert).toBeHidden()

      await address.press('Enter')
      await expect(alert).toBeVisible()
      await expect(address).toHaveAttribute('aria-invalid', 'true')

      expect(await preview.getAttribute('src')).toBe(current)
      expect(
        await preview.evaluate(
          (el: HTMLIFrameElement, doc) => el.contentDocument === doc,
          original,
        ),
      ).toBe(true)
      expect(frame.url()).toBe(current)
    }

    await expectRejected('/__liva/', hmr.pageUrl)

    await address.fill('/hmr.ts')
    await address.press('Enter')
    await frame.waitForURL('**/hmr.ts')
    await expect(page.getByRole('status')).toContainText('Disconnected')

    const destination = hmr.pageUrl + '?a=1#test'
    await address.fill(destination)
    await address.press('Enter')
    await expect(timeline).toBeVisible()
    expect(new URL(page.url()).searchParams.get('url')).toBe('/hmr.html?a=1#test')

    await expectRejected('https://example.org/', destination)
  },
)

hmrTest(
  'saves a timing change through the packaged editor and reloads the shared definition',
  async ({ page, hmr }) => {
    await openEditor(page, '/hmr.html', hmr.pageUrl)
    await chooseDeclaration(page, 'selection')
    await page.getByRole('button', { name: 'Toggle box tracks' }).click()
    await page.getByLabel('Select box.background-color', { exact: true }).click()
    await page.getByLabel('Track duration', { exact: true }).fill('350')
    await page.getByRole('button', { name: 'Apply timing', exact: true }).click()

    const frame = application(page)
    await expect.poll(() => frame.evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(true)
    await page.getByRole('button', { name: 'Save to source' }).click()

    await expect
      .poll(() => frame.evaluate(() => window.__LIVA_EDITOR__!.message))
      .toContain('synchronized')
    expect(await readFile(hmr.file, 'utf8')).toContain('duration: 350')
    await expect
      .poll(() =>
        frame.evaluate(() =>
          JSON.stringify([...window.__LIVA_EDITOR__!.entries.values()][0].binding.definition),
        ),
      )
      .toContain('350')

    const button = frame.getByRole('button', { name: /^HMR (true|false)$/ })
    await expect(button).toHaveText('HMR false')
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')
    expect(await frame.evaluate(() => window.__LIVA_EDITOR__!.previewActive)).toBe(false)

    async function clickAndReadDuration() {
      // Sample in the app because the animation can finish before click() returns.
      const observation = await button.evaluateHandle((element) => {
        const duration = new Promise<Animation[]>((resolve) => {
          element.addEventListener('click', () => resolve(element.getAnimations()), {
            capture: true,
            once: true,
          })
        }).then(async (previous) => {
          await new Promise(requestAnimationFrame)

          const background = element
            .getAnimations()
            .find(
              (animation) =>
                !previous.includes(animation) &&
                animation.effect instanceof KeyframeEffect &&
                animation.effect.getKeyframes().some((keyframe) => 'backgroundColor' in keyframe),
            )

          return background?.effect?.getComputedTiming().duration
        })

        return { duration }
      })

      await button.click()
      const duration = await observation.evaluate((result) => result.duration)
      await observation.dispose()

      return duration
    }

    expect(await clickAndReadDuration()).toBe(350)
    await expect(button).toHaveText('HMR true')
    await expect(button).toHaveCSS('background-color', 'rgb(0, 0, 255)')
    await expect.poll(() => button.evaluate((element) => element.getAnimations().length)).toBe(0)

    expect(await clickAndReadDuration()).toBe(50)
    await expect(button).toHaveText('HMR false')
    await expect(button).toHaveCSS('background-color', 'rgb(255, 0, 0)')
  },
)
