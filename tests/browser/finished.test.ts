import { expect, test } from '@playwright/test'
import { compile } from '../../packages/compiler/wasm/liva_wasm.js'
import { decodeBundle } from '../../packages/runtime/src/model/definition.ts'

function motion(source: string) {
  const bundle = decodeBundle(compile(source, false))

  expect(bundle.definitions).toHaveLength(1)

  return bundle.definitions[0]
}

test.beforeEach(async ({ page }) => {
  await page.goto('/tests/browser/')
  await page.waitForFunction(() => !!window.liva)
})

test('finished waits for each subscribed scope on every batch', async ({ page }) => {
  const compiled = motion(`motion card(x: number, tick: number) {
    let done = finished
    let events = { settled: done }
    layer pose {
      outer { opacity: \${x} @tween(duration: 30000) }
      state moving initial {
        opacity: \${x} @tween(duration: 10000)
        scale: \${x} @tween(duration: 20000)
        left: \${x}px @instant
        on self.opacity.finished { event property }
        on done { event stateAlias }
        on finished { event stateDirect }
        on events.settled { event stateMember }
      }
      on done { event layerAlias }
      on finished { event layerDirect }
    }
  }`)

  const result = await page.evaluate(async (definition) => {
    const root = document.createElement('div')
    const outer = document.createElement('div')
    document.body.append(root, outer)
    const { runtime, executor } = window.assembleRuntime(definition, { x: 1, tick: 0 }, (error) =>
      window.errors.push(error),
    )
    const events: string[] = []
    runtime.onEvent = (name) => events.push(name)
    executor.bind([
      ['self', root],
      ['outer', outer],
    ])

    async function finish(animations: Animation[]) {
      for (const animation of animations) {
        animation.finish()
      }

      await new Promise(requestAnimationFrame)
      return events.splice(0)
    }

    runtime.updateParameters({ x: 0.5, tick: 0 })
    const [opacity, scale] = root
      .getAnimations()
      .toSorted(
        (a, b) => Number(a.effect!.getTiming().duration) - Number(b.effect!.getTiming().duration),
      )
    const immediate = await finish([])
    const first = await finish([opacity])
    const state = await finish([scale])
    const layer = await finish(outer.getAnimations())

    runtime.updateParameters({ x: 0.5, tick: 1 })
    const unchanged = await finish([])

    runtime.updateParameters({ x: 0.8, tick: 1 })
    const simultaneous = await finish([...root.getAnimations(), ...outer.getAnimations()])
    runtime.dispose()

    return { immediate, first, state, layer, unchanged, simultaneous, errors: window.errors }
  }, compiled)

  expect(result).toEqual({
    immediate: [],
    first: ['property'],
    state: ['stateAlias', 'stateDirect', 'stateMember'],
    layer: ['layerAlias', 'layerDirect'],
    unchanged: [],
    simultaneous: [
      'property',
      'stateAlias',
      'stateDirect',
      'stateMember',
      'layerAlias',
      'layerDirect',
    ],
    errors: [],
  })
})

test('landing follows only the current close on each card', async ({ page }) => {
  const compiled = motion(`motion card(closing: boolean, duration: number, end: number) {
    let done = finished
    layer pose {
      state open initial { opacity: 1 }
      state closingNow {
        opacity: \${end} @tween(duration: duration, easing: linear)
        on done { transition -> closed; event landed }
      }
      state closed { opacity: \${end} }
      on done { event allDone }
      transition open -> closingNow when closing
      transition closingNow -> open when !closing
    }
  }`)

  const result = await page.evaluate(async (definition) => {
    const events: string[] = []

    function card(name: string, duration: number) {
      const root = document.createElement('div')
      document.body.append(root)
      const { runtime, executor } = window.assembleRuntime(
        definition,
        { closing: false, duration, end: 0 },
        (error) => window.errors.push(error),
      )
      executor.bind([['self', root]])
      runtime.onEvent = (event) =>
        events.push(
          [name, event, runtime.composition.states.pose, getComputedStyle(root).opacity].join(' '),
        )

      function update(closing: boolean, end = 0) {
        runtime.updateParameters({ closing, duration, end })
        return root.getAnimations()[0]
      }

      return { runtime, update }
    }

    const a = card('A', 10000)
    const b = card('B', 20000)
    const c = card('C', 30000)
    const first = a.update(true)
    first.pause()
    first.currentTime = 5000
    const second = b.update(true)
    const disposed = c.update(true)
    c.runtime.dispose()
    a.update(false)
    const cancelled = [first.playState, disposed.playState]
    const reopened = events.slice()

    const old = a.update(true)
    old.finish()
    const current = a.update(true, 0.3)
    await new Promise(requestAnimationFrame)
    const replaced = events.slice()
    const durations = [current, second].map((item) => item.effect!.getTiming().duration)

    second.finish()
    await new Promise(requestAnimationFrame)
    const independent = events.slice()
    current.finish()
    await new Promise(requestAnimationFrame)
    a.runtime.dispose()
    b.runtime.dispose()

    return { cancelled, reopened, replaced, durations, independent, events, errors: window.errors }
  }, compiled)

  expect(result).toEqual({
    cancelled: ['idle', 'idle'],
    reopened: [],
    replaced: [],
    durations: [10000, 20000],
    independent: ['B landed closed 0', 'B allDone closed 0'],
    events: [
      'B landed closed 0',
      'B allDone closed 0',
      'A landed closed 0.3',
      'A allDone closed 0.3',
    ],
    errors: [],
  })
})

test('instant and zero-duration requests settle after commit under reduced motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const compiled = ['@instant', '@tween(duration: 0)', '', 'empty', 'exit', 'reenter'].map((mode) =>
    motion(`motion card(active: boolean) {
      layer pose {
        state start initial { opacity: 1 }
        state moving {
          ${mode === 'empty' ? '' : 'opacity: 0 ' + (mode === 'exit' || mode === 'reenter' ? '@instant' : mode)}
          ${mode === 'exit' ? 'on self.opacity.finished { transition -> end; event left }' : ''}
          ${mode === 'reenter' ? 'on self.opacity.finished { transition -> moving; event reentered }' : ''}
          on finished { event settled }
        }
        ${mode === 'reenter' ? 'on finished { event layerDone }' : ''}
        state end {}
        transition start -> moving when active
      }
    }`),
  )

  const result = await page.evaluate(async (definitions) => {
    const observations = []
    for (const definition of definitions) {
      const root = document.createElement('div')
      document.body.append(root)
      const { runtime, executor } = window.assembleRuntime(definition, { active: false }, (error) =>
        window.errors.push(error),
      )
      executor.bind([['self', root]])
      const events: string[] = []
      runtime.onEvent = (name) =>
        events.push(
          [name, runtime.composition.states.pose, getComputedStyle(root).opacity].join(' '),
        )
      runtime.updateParameters({ active: true })
      const during = events.slice()
      await new Promise(requestAnimationFrame)
      observations.push({ during, events, state: runtime.composition.states.pose })
      runtime.dispose()
    }

    return {
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      observations,
      errors: window.errors,
    }
  }, compiled)

  expect(result).toEqual({
    reduced: true,
    observations: [
      { during: [], events: ['settled moving 0'], state: 'moving' },
      { during: [], events: ['settled moving 0'], state: 'moving' },
      { during: [], events: [], state: 'moving' },
      { during: [], events: [], state: 'moving' },
      { during: [], events: ['left end 1'], state: 'end' },
      { during: [], events: ['reentered moving 0', 'layerDone moving 0'], state: 'moving' },
    ],
    errors: [],
  })
})

test('a partial shorthand takeover keeps the remaining effect in the layer', async ({ page }) => {
  const compiled = motion(`motion card(x: number, alpha: number, cover: boolean) {
    layer pose {
      inset-inline: \${x}px @tween(duration: 20000)
      opacity: \${alpha} @tween(duration: 10000)
      on finished { event settled }
      on self.inset-inline.finished { event insetDone }
    }
    layer overlay when cover { inset-inline-end: 30px }
  }`)

  const result = await page.evaluate(async (definition) => {
    const root = document.createElement('div')
    root.style.position = 'absolute'
    document.body.append(root)
    const { runtime, executor } = window.assembleRuntime(
      definition,
      { x: 0, alpha: 1, cover: false },
      (error) => window.errors.push(error),
    )
    executor.bind([['self', root]])
    const events: string[] = []
    runtime.onEvent = (name) => events.push(name)
    runtime.updateParameters({ x: 100, alpha: 0.5, cover: false })
    const original = root.getAnimations().length
    runtime.updateParameters({ x: 100, alpha: 0.5, cover: true })

    const [opacity, start] = root
      .getAnimations()
      .toSorted(
        (a, b) => Number(a.effect!.getTiming().duration) - Number(b.effect!.getTiming().duration),
      )
    start.pause()
    start.currentTime = 10000
    opacity.finish()
    await new Promise(requestAnimationFrame)
    const interim = { events: events.slice(), remaining: root.getAnimations().length }
    start.finish()
    await new Promise(requestAnimationFrame)
    const left = getComputedStyle(root).left
    runtime.dispose()

    return { original, interim, left, events, errors: window.errors }
  }, compiled)

  expect(result).toEqual({
    original: 3,
    interim: { events: [], remaining: 1 },
    left: '100px',
    events: ['settled'],
    errors: [],
  })
})

test('a leave takeover releases only the captured layer effects', async ({ page }) => {
  const compiled = motion(`motion card(x: number, alpha: number) {
    layer pose {
      thumb { translate: \${x}px @tween(duration: 20000) }
      track { opacity: \${alpha} @tween(duration: 10000) }
      on finished { event settled }
    }
    leave { thumb { translate: 0px @tween(duration: 30000) } }
  }`)

  const result = await page.evaluate(async (definition) => {
    const thumb = document.createElement('div')
    const track = document.createElement('div')
    document.body.append(thumb, track)
    const assembly = window.assembleRuntime(definition, { x: 0, alpha: 1 }, (error) =>
      window.errors.push(error),
    )
    const { runtime, executor } = assembly
    executor.bind([
      ['thumb', thumb],
      ['track', track],
    ])
    const events: string[] = []
    runtime.onEvent = (name) => events.push(name)
    runtime.updateParameters({ x: 100, alpha: 0.5 })
    const [original] = thumb.getAnimations()
    original.pause()
    original.currentTime = 10000

    const leave = new window.liva.PresenceOperation(
      [assembly.capturePresence('leave', ['thumb'])],
      'leave',
    )
    leave.initialize()
    leave.play()
    const cancelled = original.playState
    const before = events.slice()
    track.getAnimations()[0].finish()
    await new Promise(requestAnimationFrame)
    const first = events.slice()
    runtime.updateParameters({ x: 100, alpha: 0.8 })
    track.getAnimations()[0].finish()
    await new Promise(requestAnimationFrame)
    const leaving = !leave.isFinished
    leave.cancel('owner-teardown')
    runtime.dispose()

    return { cancelled, before, first, events, leaving, errors: window.errors }
  }, compiled)

  expect(result).toEqual({
    cancelled: 'idle',
    before: [],
    first: ['settled'],
    events: ['settled', 'settled'],
    leaving: true,
    errors: [],
  })
})
