import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { registerLayoutRead, trackLayoutAnimation } from './layout-scheduler.ts'
import { BrowserExecutor, MotionRuntime, type Definition } from '../index.ts'

const cleanups: (() => void)[] = []

async function frame(view: Window = window) {
  await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()))
}

async function settled(view: Window = window) {
  await frame(view)
  await frame(view)
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup()
  }
})

describe('shared layout scheduling', () => {
  it('batches all reads before publications and defers dependent writes to another frame', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    cleanups.push(() => root.remove())
    const order: string[] = []
    let change = false

    for (const name of ['first', 'second']) {
      cleanups.push(
        registerLayoutRead(document, () => {
          order.push(`read ${name}`)

          return () => {
            order.push(`publish ${name}`)
            if (change && name === 'first') {
              change = false
              root.style.width = '200px'
            }
          }
        }, [root]),
      )
    }

    await settled()
    order.length = 0
    change = true
    window.dispatchEvent(new Event('resize'))

    await frame()

    expect(order).toEqual(['read first', 'read second', 'publish first', 'publish second'])

    await settled()

    expect(order.slice(4)).toEqual(['read first', 'read second', 'publish first', 'publish second'])
  })

  it.each([false, true])(
    'tracks effects started before subscription after scheduler restart=%s',
    async (restart) => {
      const container = document.createElement('div')
      const spacer = document.createElement('div')
      const target = document.createElement('div')
      target.style.cssText = 'inline-size:100px;block-size:20px;'
      container.append(spacer, target)
      document.body.append(container)
      cleanups.push(() => container.remove())

      const animation = spacer.animate([{ height: '20px' }, { height: '120px' }], {
        duration: 1000,
        fill: 'both',
      })
      cleanups.push(() => animation.cancel())

      // Keep the effect running while the test controls its progress.
      animation.playbackRate = 0
      await animation.ready
      trackLayoutAnimation(spacer, 'height', animation)

      if (restart) {
        const unsubscribe = registerLayoutRead(document, () => () => {}, [])
        unsubscribe()
      }

      let offset = 0
      // Even a fixed-size target gets an initial ResizeObserver notification.
      // Leave the observation list empty so only the tracked effect starts the frame loop.
      cleanups.push(
        registerLayoutRead(document, () => {
          const next = target.getBoundingClientRect().top - container.getBoundingClientRect().top

          return () => {
            offset = next
          }
        }, []),
      )

      await settled()

      expect(offset).toBe(20)
      expect(animation.playState).toBe('running')

      animation.currentTime = 500

      await settled()

      expect(offset).toBe(70)

      animation.playbackRate = 1
      animation.finish()

      await settled()

      expect(offset).toBe(120)
    },
  )

  it('observes a stationary-size sibling after a core Motion started changing its position', async () => {
    const container = document.createElement('div')
    container.style.blockSize = '200px'
    const spacer = document.createElement('div')
    const target = document.createElement('div')
    target.style.cssText = 'width:64px;height:20px'
    container.append(spacer, target)
    document.body.append(container)
    cleanups.push(() => container.remove())

    const errors: unknown[] = []
    const report = (error: unknown) => errors.push(error)
    const executor = new BrowserExecutor(report)
    const source: Definition = {
      name: 'resize',
      parameters: [{ name: 'expanded', type: 'boolean' }],
      layers: [
        {
          name: 'base',
          timing: { kind: 'tween', durationMs: 1000, easing: 'linear' },
          targets: [
            {
              name: 'self',
              properties: [{ name: 'height', value: { kind: 'literal', value: '20px' } }],
            },
          ],
        },
        {
          name: 'large',
          when: { kind: 'reference', path: ['expanded'] },
          targets: [
            {
              name: 'self',
              properties: [{ name: 'height', value: { kind: 'literal', value: '120px' } }],
            },
          ],
        },
      ],
    }
    const runtime = new MotionRuntime(executor, source, { expanded: false }, report)
    cleanups.push(() => runtime.dispose())
    executor.attach(runtime.environment)
    executor.bind([['self', spacer]])

    runtime.updateParameters({ expanded: true })
    const [animation] = spacer.getAnimations()
    await animation.ready
    animation.currentTime = 200

    let currentY = 0
    cleanups.push(
      registerLayoutRead(document, () => {
        const y = target.getBoundingClientRect().top - container.getBoundingClientRect().top

        return () => {
          currentY = y
        }
      }, [target]),
    )

    await settled()
    const early = currentY
    animation.currentTime = 650
    await settled()
    const late = currentY

    expect(early).toBeGreaterThan(20)
    expect(late).toBeGreaterThan(early + 30)
    expect(target.getBoundingClientRect()).toMatchObject({ width: 64, height: 20 })
    expect(animation.playState).toBe('running')
    expect(errors).toEqual([])
  })

  it('releases failed initialization and propagates the original cause', () => {
    const cause = new Error('Geometry implementation failed')
    let failure: unknown

    try {
      registerLayoutRead(document, () => {
        throw cause
      }, [])
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(Error)

    if (!(failure instanceof Error)) {
      throw new Error('Expected initial measurement failure')
    }

    expect(failure.cause).toBe(cause)

    const order: string[] = []
    const cleanup = registerLayoutRead(document, () => {
      order.push('read')

      return () => {
        order.push('publish')
      }
    }, [])

    expect(order).toEqual(['read', 'publish'])

    cleanup()
  })
  it('rejects a document without a browsing context', () => {
    const detached = document.implementation.createHTMLDocument()

    expect(() => registerLayoutRead(detached, () => () => {}, [])).toThrow('browsing context')
  })

  it('suppresses a cancelled frame callback and removes pending observation work', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const publications: string[] = []
    const cleanup = registerLayoutRead(
      document,
      () => () => {
        publications.push('publish')
      },
      [],
    )
    window.dispatchEvent(new Event('resize'))
    const callback = raf.mock.calls[0]?.[0]

    cleanup()

    if (!callback) {
      throw new Error('Expected a scheduled read pass')
    }

    callback(performance.now())

    expect(publications).toEqual(['publish'])

    raf.mockRestore()
  })

  it('retains independent registrations when a later registration fails initialization', () => {
    const cleanup = registerLayoutRead(document, () => () => {}, [])

    expect(() =>
      registerLayoutRead(document, () => {
        throw new Error('Failure')
      }, []),
    ).toThrow('Initial layout')

    cleanup()
  })

  it('does not continuously remeasure visual-only effects', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    cleanups.push(() => root.remove())
    const animation = root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 })
    cleanups.push(() => animation.cancel())
    trackLayoutAnimation(root, 'opacity', animation)
    let reads = 0
    cleanups.push(
      registerLayoutRead(document, () => {
        reads++

        return () => {}
      }, [root]),
    )

    await settled()
    const previous = reads

    await settled()

    expect(reads).toBe(previous)
  })

  it('avoids duplicate lifetime listeners when the same layout effect is registered twice', () => {
    const root = document.createElement('div')
    document.body.append(root)
    cleanups.push(() => root.remove())
    const animation = root.animate([{ width: '10px' }, { width: '20px' }], { duration: 1000 })
    const listen = vi.spyOn(animation, 'addEventListener')
    cleanups.push(() => listen.mockRestore())
    cleanups.push(() => animation.cancel())
    trackLayoutAnimation(root, 'width', animation)
    const previous = listen.mock.calls.length

    trackLayoutAnimation(root, 'width', animation)

    expect(listen.mock.calls.length).toBe(previous)
  })

  it('tracks registered custom-property animations that move an unmeasured sibling', async () => {
    const property = `--scheduler-space-${crypto.randomUUID()}`
    CSS.registerProperty({
      name: property,
      syntax: '<length>',
      inherits: false,
      initialValue: '0px',
    })
    const root = document.createElement('div')
    root.style.cssText = 'width:300px;height:240px;'
    const sibling = document.createElement('div')
    sibling.style.height = `var(${property})`
    const target = document.createElement('div')
    target.style.cssText = 'width:100px;height:20px;'
    root.append(sibling, target)
    document.body.append(root)
    cleanups.push(() => root.remove())
    let y = 0
    cleanups.push(
      registerLayoutRead(document, () => {
        const top = target.getBoundingClientRect().top

        return () => {
          y = top
        }
      }, [target]),
    )
    const initial = y

    const animation = sibling.animate([{ [property]: '0px' }, { [property]: '100px' }], {
      duration: 200,
      fill: 'both',
    })
    trackLayoutAnimation(sibling, property, animation)
    cleanups.push(() => animation.cancel())

    await settled()

    expect(y).toBeGreaterThan(initial)

    animation.finish()

    await settled()

    expect(y).toBe(initial + 100)
  })
})
