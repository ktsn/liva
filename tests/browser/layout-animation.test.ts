import { expect, test, type Page } from '@playwright/test'

// An isolated consumer check can supply its owned server; standard verification
// uses the same playground endpoint as the other browser integration tests.
const base = process.env.LIVA_LAYOUT_DEMO_URL ?? 'http://127.0.0.1:4180'
const garden = 'A garden in a small space'

test.use({ viewport: { width: 1100, height: 1000 }, video: 'on' })

async function openDemo(page: Page) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      errors.push(message.text())
    }
  })

  await page.goto(`${base}/layout-animation`)
  await expect(page.getByRole('heading', { name: 'Layout transitions', exact: true })).toBeVisible()

  return errors
}

async function settled(page: Page) {
  await expect
    .poll(() =>
      page
        .getByRole('list', { name: 'Topics' })
        .evaluate(
          (list) =>
            list.getAnimations({ subtree: true }).length === 0 &&
            [
              ...list.querySelectorAll<HTMLElement>(
                '[data-topic], [data-testid="topic-card"], [data-testid="topic-content"], [id^="topic-details-"]',
              ),
            ].every((element) => element.style.transform === ''),
        ),
    )
    .toBe(true)
}

async function order(page: Page) {
  return page
    .getByRole('listitem')
    .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-topic')))
}

test.describe('layout transitions consumer', () => {
  test('animates keyed reorder and preserves card state, DOM identity and keyboard focus', async ({
    page,
  }) => {
    const errors = await openDemo(page)
    const toggle = page.getByRole('button', { name: garden, exact: true })
    const reverse = page.getByRole('button', { name: 'Reverse order', exact: true })
    await toggle.click()
    await settled(page)
    const cards = await page.getByRole('listitem').elementHandles()

    async function reverseOrder() {
      const sorting = await reverse.evaluateHandle((button, topics) => {
        let observed = false
        const observer = new MutationObserver(() => {
          const moving = topics.filter(
            (topic) => topic instanceof HTMLElement && topic.style.transform,
          )

          if (moving.length > 1) {
            observed = true
            observer.disconnect()
          }
        })

        // Start at click dispatch so input delays cannot consume the animation window.
        function start() {
          for (const topic of topics) {
            observer.observe(topic, { attributes: true, attributeFilter: ['style'] })
          }
        }

        button.addEventListener('click', start, { capture: true, once: true })

        return () => {
          button.removeEventListener('click', start, true)
          observer.disconnect()
          return observed
        }
      }, cards)

      await reverse.click()
      await settled(page)

      const observed = await sorting.evaluate((finish) => finish())
      await sorting.dispose()
      expect(observed).toBe(true)
    }

    await reverseOrder()

    expect(await order(page)).toEqual(['table', 'walk', 'garden'])
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')

    for (const card of cards) {
      expect(await card.evaluate((node) => node.isConnected)).toBe(true)
    }

    const move = page.getByRole('button', { name: `Move ${garden} down`, exact: true })
    await move.focus()
    await move.press('Enter')
    await settled(page)

    expect(await order(page)).toEqual(['garden', 'table', 'walk'])
    await expect(move).toBeFocused()
    await expect(page.getByRole('status')).toHaveText(`${garden} moved to position 1 of 3.`)
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await reverseOrder()

    expect(await order(page)).toEqual(['walk', 'table', 'garden'])
    expect(
      await page
        .getByRole('listitem')
        .evaluateAll((items) =>
          items.every((item) => item instanceof HTMLElement && item.style.transform === ''),
        ),
    ).toBe(true)
    expect(errors).toEqual([])
  })

  test('collapses the card while its details fade out', async ({ page }) => {
    const collapseTime = Date.UTC(2026, 0, 1)
    await page.clock.install({ time: collapseTime - 60_000 })

    const errors = await openDemo(page)
    const toggle = page.getByRole('button', { name: garden, exact: true })
    const card = page.locator('[data-topic="garden"] [data-testid="topic-card"]')
    const details = page.locator('#topic-details-garden')
    const closed = await card.evaluate((node) => node.getBoundingClientRect().height)

    await toggle.click()
    await settled(page)
    const open = await card.evaluate((node) => node.getBoundingClientRect().height)

    // A busy browser can skip every frame of the fade. Playwright controls layout
    // frames, but the native opacity animation runs on the document timeline.
    await page.clock.pauseAt(collapseTime)
    const leave = await card.evaluateHandle((topic) => {
      const content = topic.querySelector('#topic-details-garden')
      const paragraph = content?.querySelector('p')

      if (!content || !paragraph) {
        throw new Error('Expected expanded topic details')
      }

      let fade: Animation | undefined
      let start = 0

      const observer = new MutationObserver(() => {
        fade = content
          .getAnimations()
          .find(
            (animation) =>
              animation.playState === 'running' &&
              animation.playbackRate > 0 &&
              animation.effect instanceof KeyframeEffect &&
              animation.effect.getKeyframes().some((frame) => 'opacity' in frame),
          )

        if (fade) {
          observer.disconnect()
          start = performance.now()
          fade.pause()
        }
      })
      observer.observe(content, { attributes: true, attributeFilter: ['style'] })

      return {
        sample() {
          if (!fade) {
            throw new Error('Expected a leave animation on collapse')
          }

          fade.currentTime = (performance.now() - start) * fade.playbackRate
          const style = getComputedStyle(content)
          const { left, top, width } = paragraph.getBoundingClientRect()

          return {
            height: topic.getBoundingClientRect().height,
            position: style.position,
            opacity: Number(style.opacity),
            hit: document.elementFromPoint(left + width / 2, top + 2) === paragraph,
          }
        },
        resume() {
          fade?.play()
        },
      }
    })

    await toggle.click()

    let height = open
    let opacity = 1

    // Sample two frames within the 180 ms leave to require concurrent progress.
    for (let frame = 0; frame < 2; frame++) {
      await page.clock.runFor(48)
      const sample = await leave.evaluate((state) => state.sample())

      expect(sample.height).toBeLessThan(height)
      expect(sample.height).toBeGreaterThan(closed)
      expect(sample.position).toBe('absolute')
      expect(sample.opacity).toBeGreaterThan(0)
      expect(sample.opacity).toBeLessThan(opacity)
      expect(sample.hit).toBe(true)

      height = sample.height
      opacity = sample.opacity
    }

    await leave.evaluate((state) => state.resume())
    await leave.dispose()
    await page.clock.resume()
    await expect(details).not.toBeAttached()
    await settled(page)

    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(await card.evaluate((node) => node.getBoundingClientRect().height)).toBe(closed)
    expect(errors).toEqual([])
  })

  test('retains details until leave ends when closed during expansion', async ({ page }) => {
    const expansionTime = Date.UTC(2026, 0, 1)
    await page.clock.install({ time: expansionTime - 60_000 })

    const errors = await openDemo(page)
    const toggle = page.getByRole('button', { name: garden, exact: true })
    const card = page.locator('[data-topic="garden"] [data-testid="topic-card"]')
    const details = page.locator('#topic-details-garden')
    const closed = await card.evaluate((node) => node.getBoundingClientRect().height)

    // Hold the layout spring mid-expansion. Native opacity tweens use a separate clock.
    await page.clock.pauseAt(expansionTime)
    await toggle.click()
    await page.clock.runFor(64)

    const interruption = await card.evaluateHandle(async (node) => {
      const trigger = node.querySelector<HTMLButtonElement>(
        '[aria-controls="topic-details-garden"]',
      )
      const content = node.querySelector('#topic-details-garden')

      if (!(node instanceof HTMLElement) || !trigger || !content) {
        throw new Error('Expected expanding topic card')
      }

      // A snapshot at finish alone would miss removal followed by reinsertion.
      let removed = false
      const observer = new MutationObserver((records) => {
        removed ||= records.some((record) => [...record.removedNodes].includes(content))
      })
      observer.observe(node, { childList: true, subtree: true })

      const enter = content.getAnimations()
      const height = node.getBoundingClientRect().height
      const open = node.offsetHeight

      trigger.click()
      // Let Vue apply the toggle before inspecting the new effect.
      await Promise.resolve()

      const leave = content
        .getAnimations()
        .find(
          (animation) =>
            !enter.includes(animation) &&
            animation.effect instanceof KeyframeEffect &&
            animation.effect.getKeyframes().at(-1)?.opacity === '0',
        )

      if (!leave) {
        throw new Error('Expected a new fade-out on the original details')
      }

      const result = leave.finished.then(() => {
        observer.disconnect()
        return { height, open, retained: !removed && content.isConnected }
      })

      return { content, result }
    })

    await page.clock.resume()
    const { height, open, retained } = await interruption.evaluate((state) => state.result)

    expect(height).toBeGreaterThan(closed + 1)
    expect(height).toBeLessThan(open - 1)
    expect(retained).toBe(true)

    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(details).not.toBeAttached()
    expect(await interruption.evaluate((state) => state.content.isConnected)).toBe(false)
    await interruption.dispose()
    await settled(page)
    await expect
      .poll(() => card.evaluate((node) => node.getBoundingClientRect().height))
      .toBe(closed)

    await toggle.click()
    await page.getByRole('button', { name: 'Reverse order', exact: true }).click()
    await settled(page)

    await expect(details).toBeVisible()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(card).toHaveCSS('border-radius', '26px')
    expect(errors).toEqual([])
  })

  test('keeps narrow keyboard controls usable with native reduced-motion changes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 850 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const errors = await openDemo(page)
    const toggle = page.getByRole('button', { name: garden, exact: true })

    await toggle.focus()
    await toggle.press('Space')
    await settled(page)

    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(toggle).toBeFocused()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(
      page
        .locator('#topic-details-garden')
        .getByRole('link', { name: 'Read about natural CSS layout' }),
    ).toHaveAttribute(
      'href',
      'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_display/Flow_layout',
    )

    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await toggle.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await settled(page)

    await expect(page.locator('#topic-details-garden')).not.toBeAttached()
    await expect(toggle).toBeFocused()
    expect(errors).toEqual([])
  })

  test('releases an active route and returns with fresh card state', async ({ page }) => {
    const expansionTime = Date.UTC(2026, 0, 1)
    await page.clock.install({ time: expansionTime - 60_000 })

    const errors = await openDemo(page)
    const toggle = page.getByRole('button', { name: garden, exact: true })
    const link = page.getByRole('link', { name: 'Toggle', exact: true })
    const card = await page
      .locator('[data-topic="garden"] [data-testid="topic-card"]')
      .elementHandle()
    const closed = await card.evaluate((node) => node.getBoundingClientRect().height)

    // Hold layout between frames across the router click. Native tweens can finish independently.
    await page.clock.pauseAt(expansionTime)
    await toggle.click()
    await page.clock.runFor(64)

    const departure = await link.evaluateHandle((anchor, topic) => {
      if (!(topic instanceof HTMLElement)) {
        throw new Error('Expected topic card')
      }

      const state = { height: 0, open: 0, animations: [] as Animation[] }

      anchor.addEventListener(
        'click',
        () => {
          state.height = topic.getBoundingClientRect().height
          state.open = topic.offsetHeight
          state.animations = topic.getAnimations({ subtree: true })
        },
        { capture: true, once: true },
      )

      return state
    }, card)

    await link.click()
    await expect(page.getByRole('switch', { name: 'Notifications' })).toBeVisible()
    await expect(page.getByRole('list', { name: 'Topics' })).not.toBeAttached()

    // Detached effects are no longer discoverable through document.getAnimations().
    const { height, open, states } = await departure.evaluate((state) => ({
      height: state.height,
      open: state.open,
      states: state.animations.map((animation) => animation.playState),
    }))

    // Exclude subpixel differences from matrix serialization and offsetHeight rounding.
    expect(height).toBeGreaterThan(closed + 1)
    expect(height).toBeLessThan(open - 1)
    expect(states.length).toBeGreaterThan(0)
    expect(new Set(states)).toEqual(new Set(['idle']))
    expect(await card.evaluate((node) => !node.isConnected && node.style.transform === '')).toBe(
      true,
    )

    await departure.dispose()
    await card.dispose()
    await page.clock.resume()
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0)

    await page.getByRole('link', { name: 'Layout transitions', exact: true }).click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(await order(page)).toEqual(['garden', 'walk', 'table'])
    await settled(page)
    expect(errors).toEqual([])
  })

  test('keeps the last focused reference fully reachable at maximum scroll', async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const errors = await openDemo(page)
    const last = 'A table for good conversation'

    for (const title of [garden, 'The long way home', last]) {
      await page.getByRole('button', { name: title, exact: true }).click()
      await settled(page)
    }

    const lastMove = page.getByRole('button', { name: `Move ${last} down`, exact: true })
    const reference = page
      .locator('#topic-details-table')
      .getByRole('link', { name: 'Read about natural CSS layout' })
    await lastMove.focus()
    // WebKit's native default skips links with plain Tab; Option-Tab includes them.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab')
    await expect(reference).toBeFocused()
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const maximum = await page.evaluate(() => scrollY)
    await page.evaluate(() => window.scrollBy(0, 100))
    expect(await page.evaluate(() => scrollY)).toBe(maximum)

    const visibility = await reference.evaluate((link) => {
      const style = getComputedStyle(link)
      const outline = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)
      const fragments = [...link.getClientRects()].map((rect) => {
        const points = [
          [rect.left + 1, rect.top + 1],
          [rect.right - 1, rect.top + 1],
          [rect.left + 1, rect.bottom - 1],
          [rect.right - 1, rect.bottom - 1],
        ]
        return {
          bounds: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            outline,
          },
          visible:
            rect.left - outline >= 0 &&
            rect.top - outline >= 0 &&
            rect.right + outline <= innerWidth &&
            rect.bottom + outline <= innerHeight,
          hits: points.every(([x, y]) => link.contains(document.elementFromPoint(x, y))),
        }
      })
      const rect = link.getClientRects()[0]

      return { fragments, point: { x: rect.right - 2, y: rect.top + rect.height / 2 } }
    })

    await test.info().attach('reference-visibility.json', {
      body: JSON.stringify({ maximum, ...visibility }, null, 2),
      contentType: 'application/json',
    })

    expect(visibility.fragments.length).toBeGreaterThan(0)
    expect(visibility.fragments.every((fragment) => fragment.visible && fragment.hits)).toBe(true)
    await page.screenshot({
      path: test.info().outputPath('focused-reference-at-maximum-scroll.png'),
    })
    const href = await reference.getAttribute('href')

    if (!href) {
      throw new Error('Expected an authored reference URL')
    }

    await page.route(href, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="en"><title>Reference activated</title><p>Native reference navigation reached.</p></html>',
      }),
    )

    await page.mouse.click(visibility.point.x, visibility.point.y)
    await expect(page).toHaveURL(href)
    await expect(page).toHaveTitle('Reference activated')
    expect(errors).toEqual([])
  })
})
