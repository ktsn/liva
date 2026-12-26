import { expect, test } from '@playwright/test'
import { compile } from '../../packages/compiler/wasm/liva_wasm.js'
import { decodeBundle } from '../../packages/runtime/src/model/definition.ts'

function walk() {
  const source = `motion walk(moving: boolean, x: number, y: number, tick: number) {
    let position = hold()

    layer standing {
      body {
        translate := position
        --snapshot: \${position.value.x} \${position.value.y} \${position.velocity.x}
        --tick: \${tick}
      }
    }

    layer step when moving {
      body {
        translate: \${x + 40}px \${y + 20}px @tween(duration: 10000, easing: linear)
      }
    }
  }`
  const bundle = decodeBundle(compile(source, false))

  expect(bundle.definitions).toHaveLength(1)

  return bundle.definitions[0]
}

function expectedStep(start: number[], destination: number[]) {
  return {
    start,
    before: destination,
    snapshot: [...destination, 0],
    held: destination,
    after: destination,
    effects: 0,
  }
}

for (const { progress, handoff, end } of [
  { progress: 1, handoff: [140, 40], end: [180, 60] },
  { progress: 0.5, handoff: [120, 30], end: [160, 50] },
]) {
  test(`hold resumes a step from the displayed position at ${progress * 100}%`, async ({
    page,
  }) => {
    const compiled = walk()

    await page.goto('/tests/browser/')
    await page.waitForFunction(() => !!window.liva)

    const result = await page.evaluate(
      ({ definition, fraction: firstFraction }) => {
        const body = document.createElement('div')
        body.style.translate = '100px 20px'
        document.body.append(body)
        const read = () => getComputedStyle(body).translate.split(/\s+/).map(parseFloat)
        const inputs = { moving: false, x: 100, y: 20, tick: 0 }
        const instance = window.assembleRuntime(definition, inputs, (error) =>
          window.errors.push(error),
        )

        const sample = () =>
          getComputedStyle(body).getPropertyValue('--snapshot').trim().split(/\s+/).map(Number)

        function step(fraction: number) {
          const [x, y] = sample()

          instance.runtime.updateParameters({ ...inputs, moving: true, x, y })

          const [animation] = body.getAnimations()
          animation.pause()
          animation.currentTime = 0
          const start = read()

          animation.currentTime = fraction * 10000
          const before = read()
          instance.runtime.updateParameters({ ...inputs, moving: true, x, y, tick: 1 })
          const snapshot = sample()

          instance.runtime.updateParameters({ ...inputs, x, y })
          const held = read()

          instance.runtime.updateParameters({ ...inputs, x, y, tick: 2 })

          return {
            start,
            before,
            snapshot,
            held,
            after: read(),
            effects: body.getAnimations().length,
          }
        }

        try {
          instance.executor.bind([['body', body]])

          return { first: step(firstFraction), second: step(1), errors: window.errors }
        } finally {
          instance.runtime.dispose()
          body.remove()
        }
      },
      { definition: compiled, fraction: progress },
    )

    expect(result).toEqual({
      first: expectedStep([100, 20], handoff),
      second: expectedStep(handoff, end),
      errors: [],
    })
  })
}

for (const moving of [true, false]) {
  test(`hold releases the previous receiver on replacement (moving=${moving})`, async ({
    page,
  }) => {
    const compiled = walk()

    await page.goto('/tests/browser/')
    await page.waitForFunction(() => !!window.liva)

    const result = await page.evaluate(
      ({ definition, moving: active }) => {
        const first = document.createElement('div')
        const next = document.createElement('div')
        first.style.translate = '100px 20px'
        next.style.translate = '230px 50px'
        document.body.append(first, next)

        const inputs = { moving: false, x: 100, y: 20, tick: 0 }
        const instance = window.assembleRuntime(definition, inputs, (error) =>
          window.errors.push(error),
        )

        try {
          instance.executor.bind([['body', first]])
          instance.runtime.updateParameters({ ...inputs, moving: active })

          instance.executor.bind([['body', next]])
          instance.runtime.updateParameters(inputs)
          const pose = getComputedStyle(next).translate

          instance.runtime.dispose()

          return {
            pose,
            first: first.style.translate,
            next: next.style.translate,
            effects: first.getAnimations().length + next.getAnimations().length,
            errors: window.errors,
          }
        } finally {
          first.remove()
          next.remove()
        }
      },
      { definition: compiled, moving },
    )

    // A new receiver starts with the current presentation. When the step owns
    // translate, that is its destination. Otherwise hold takes the new CSS pose.
    expect(result).toEqual({
      pose: moving ? '140px 40px' : '230px 50px',
      first: '100px 20px',
      next: '230px 50px',
      effects: 0,
      errors: [],
    })
  })
}

test('hold samples scalar receivers on demand, falling back to zero while unavailable', async ({
  page,
}) => {
  const source = `motion observe(tick: number) {
    let fade = hold()

    layer base {
      self {
        --value: \${fade.value}
        --tick: \${tick}
      }
      body { opacity := fade }
    }

    layer ready when fade.attached { --ready: yes }
  }`
  const [compiled] = decodeBundle(compile(source, false)).definitions

  expect(compiled).toBeDefined()

  await page.goto('/tests/browser/')
  await page.waitForFunction(() => !!window.liva)

  const result = await page.evaluate((definition) => {
    const root = document.createElement('div')
    const body = document.createElement('div')
    body.style.opacity = '0.6'
    document.body.append(root, body)

    const instance = window.assembleRuntime(definition, { tick: 0 }, (error) =>
      window.errors.push(error),
    )
    const read = () =>
      ['--value', '--ready'].map((name) => root.style.getPropertyValue(name).trim())
    const frame = window.requestAnimationFrame
    let requests = 0

    window.requestAnimationFrame = (callback) => {
      requests++

      return frame(callback)
    }

    try {
      instance.executor.bind([['self', root]])
      const missing = read()

      instance.executor.bind([
        ['self', root],
        ['body', body],
      ])
      instance.runtime.updateParameters({ tick: 1 })
      const visible = read()

      body.hidden = true
      instance.runtime.updateParameters({ tick: 2 })
      const hidden = read()

      return { missing, visible, hidden, requests, errors: window.errors }
    } finally {
      window.requestAnimationFrame = frame
      instance.runtime.dispose()
      root.remove()
      body.remove()
    }
  }, compiled)

  expect(result).toEqual({
    missing: ['0', ''],
    visible: ['0.6', 'yes'],
    hidden: ['0', ''],
    requests: 0,
    errors: [],
  })
})
