import { ProjectionReadBatch } from '../features/layout/projection-read.ts'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { missingBounds, readLayoutBounds } from '../__test__/helpers/layout-bounds.ts'
import { registerLayoutRead } from './layout-scheduler.ts'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup()
  }
})

async function frame(view: Window = window) {
  await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()))
}

async function settled(view: Window = window) {
  await frame(view)
  await frame(view)
}

/** Wait for the native initialization notification before recording invalidation counts. */
async function initialResize(element: HTMLElement) {
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect()
      resolve()
    })
    observer.observe(element)
  })
}

function fixture() {
  const root = document.createElement('div')
  root.style.cssText =
    'position:relative;box-sizing:border-box;width:320.5px;height:240.25px;border:3px solid;padding:16.5px;overflow:auto;'
  const target = document.createElement('div')
  target.style.cssText =
    'box-sizing:border-box;width:120.25px;height:35.5px;border:2px solid;padding:4px;'
  root.append(target)
  document.body.append(root)
  cleanups.push(() => root.remove())

  return { root, target }
}

describe('geometry read phases', () => {
  it('shares ancestor reads and retains numeric frames independently of later DOM mutations', () => {
    const { root, target } = fixture()
    root.style.transform = 'rotate(25deg)'
    target.style.transform = 'rotate(15deg)'
    const batch = new ProjectionReadBatch()
    const read = vi.spyOn(root, 'getBoundingClientRect')
    const snapshot = batch.projection(target)

    if (!snapshot) {
      throw new Error('Expected supported affine snapshot')
    }

    expect(readLayoutBounds(target, root, batch).width).toBe(120.25)
    expect(read).toHaveBeenCalledTimes(1)
    const styles = vi.spyOn(window, 'getComputedStyle')
    target.style.width = '240px'
    root.style.transform = 'rotate(40deg)'
    const without = snapshot.withoutTransforms(new Set([root]))

    expect(styles).not.toHaveBeenCalled()
    expect(without.box.width).toBe(120.25)
    expect(without.frame.a).toBeCloseTo(1, 6)
    expect(without.frame.b).toBeCloseTo(0, 6)
    expect(without.positionPrecision).toBeGreaterThan(0)
    styles.mockRestore()
    read.mockRestore()
  })

  it('caches unsupported geometry across reads in the same phase', () => {
    const { root, target } = fixture()
    root.style.position = 'sticky'
    const batch = new ProjectionReadBatch()
    const styles = vi.spyOn(window, 'getComputedStyle')

    expect(batch.chain(target)).toBeUndefined()
    const reads = styles.mock.calls.length
    expect(batch.chain(target)).toBeUndefined()
    expect(styles).toHaveBeenCalledTimes(reads)
    styles.mockRestore()
  })

  it('rejects unrelated/disconnected references and boxless projection at the batch boundary', () => {
    const { root, target } = fixture()
    const batch = new ProjectionReadBatch()

    expect(readLayoutBounds(root, target, batch)).toBe(missingBounds)
    target.style.display = 'none'
    expect(batch.projection(target)).toBeUndefined()
    root.remove()
    expect(readLayoutBounds(target, root, batch)).toBe(missingBounds)
    expect(batch.projection(target)).toBeUndefined()
  })
})

describe('shared layout projection observation', () => {
  it('ignores unrelated mutations during observation and still reads after resource load', async () => {
    const { root, target } = fixture()
    const sibling = document.createElement('div')
    root.prepend(sibling)
    const positions: number[] = []
    const release = registerLayoutRead(document, () => {
      const top = target.getBoundingClientRect().top

      return () => {
        positions.push(top)
      }
    }, [target])
    cleanups.push(release)
    await initialResize(target)
    await settled()
    const initial = positions.at(-1)

    if (initial === undefined) {
      throw new Error('Expected initial projection position')
    }

    sibling.textContent = 'An unrelated sibling moves the target'
    sibling.className = 'unrelated'
    const image = document.createElement('img')
    sibling.append(image)

    await settled()

    expect(target.getBoundingClientRect().top).toBeGreaterThan(initial)
    expect(positions.at(-1)).toBe(initial)

    const observed = positions.length
    image.dispatchEvent(new Event('load'))
    await settled()

    expect(positions.slice(observed)).toEqual([target.getBoundingClientRect().top])

    release()
    image.dispatchEvent(new Event('load'))
    await settled()

    expect(positions).toHaveLength(observed + 1)
  })

  it('removes the document load capture listener only after the last reader releases', () => {
    const addListener = vi.spyOn(document, 'addEventListener')
    const removeListener = vi.spyOn(document, 'removeEventListener')
    cleanups.push(
      () => addListener.mockRestore(),
      () => removeListener.mockRestore(),
    )

    const releaseFirst = registerLayoutRead(document, () => () => {}, [])
    const releaseLast = registerLayoutRead(document, () => () => {}, [])
    cleanups.push(releaseFirst, releaseLast)

    const [registration] = addListener.mock.calls.filter(([type]) => type === 'load')

    if (!registration) {
      throw new Error('Expected a document load listener')
    }

    const [, listener, registrationOptions] = registration
    const capture = expect.toSatisfy(
      (options?: boolean | EventListenerOptions) =>
        options === true || (typeof options === 'object' && options.capture === true),
    )
    expect(registrationOptions).toEqual(capture)
    cleanups.push(() => document.removeEventListener('load', listener, true))

    releaseFirst()

    expect(removeListener.mock.calls.filter(([type]) => type === 'load')).toHaveLength(0)

    releaseLast()

    expect(removeListener.mock.calls.filter(([type]) => type === 'load')).toEqual([
      ['load', listener, capture],
    ])
  })

  it('shares one geometry cache across registered consumers in a flush', async () => {
    const root = document.createElement('div')
    root.style.cssText = 'width:100px;height:20px'
    document.body.append(root)
    cleanups.push(() => root.remove())
    const read = vi.spyOn(root, 'getBoundingClientRect')
    cleanups.push(() => read.mockRestore())
    let publish: (() => void) | undefined

    for (let index = 0; index < 2; index++) {
      cleanups.push(
        registerLayoutRead(
          document,
          (batch) => {
            batch.chain(root)
            return () => publish?.()
          },
          [root],
        ),
      )
    }
    await settled()
    read.mockClear()
    const published = new Promise<void>((resolve) => {
      publish = resolve
    })
    window.dispatchEvent(new Event('resize'))
    await published

    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each(['prepare', 'read', 'publish', 'restore'])(
    'reports owned %s failures and still restores other participants',
    (phase) => {
      const raf = vi.spyOn(window, 'requestAnimationFrame')
      const cause = new Error(`${phase} failed`)
      const errors: unknown[] = []
      const order: string[] = []
      let failing = false
      const step = (owner: string, name: string) => {
        order.push(`${owner}:${name}`)

        if (failing && owner === 'first' && name === phase) {
          throw cause
        }
      }

      for (const owner of ['first', 'second']) {
        cleanups.push(
          registerLayoutRead(
            document,
            () => {
              step(owner, 'read')
              return () => step(owner, 'publish')
            },
            [],
            {
              prepare: () => {
                step(owner, 'prepare')
                return () => step(owner, 'restore')
              },
              onError: (error) => errors.push(error),
            },
          ),
        )
      }
      order.length = 0
      failing = true
      window.dispatchEvent(new Event('resize'))
      const callback = raf.mock.calls.at(-1)?.[0]

      if (!callback) {
        throw new Error('Expected scheduled observation')
      }

      callback(performance.now())

      expect(errors).toEqual([cause])
      expect(order).toContain('second:publish')
      expect(order.at(-1)).toBe('second:restore')
      expect(order.includes('first:restore')).toBe(phase !== 'prepare')
      expect(order.indexOf('second:read')).toBeLessThan(order.indexOf('second:publish'))
      raf.mockRestore()
    },
  )

  it('throws initialization failure even when an asynchronous owner handler exists', () => {
    const cause = new Error('Initial read failed')
    const reported: unknown[] = []
    let error: unknown

    try {
      registerLayoutRead(
        document,
        () => {
          throw cause
        },
        [],
        { onError: (failure) => reported.push(failure) },
      )
    } catch (failure) {
      error = failure
    }

    expect(error).toBeInstanceOf(Error)

    if (!(error instanceof Error)) {
      throw new Error('Expected initialization failure')
    }

    expect(error.cause).toBe(cause)
    expect(reported).toEqual([])
  })
  it('preserves the original cause when owner error handling throws and still completes other owners', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const cause = new Error('Read failed')
    const handlerCause = new Error('Monitoring failed')
    const order: string[] = []
    let fail = false
    cleanups.push(
      registerLayoutRead(
        document,
        () => {
          if (fail) {
            throw cause
          }

          return () => {}
        },
        [],
        {
          onError: () => {
            throw handlerCause
          },
        },
      ),
    )
    cleanups.push(
      registerLayoutRead(
        document,
        () => () => {
          order.push('published')
        },
        [],
        {
          prepare: () => () => {
            order.push('restored')
          },
        },
      ),
    )
    fail = true
    order.length = 0
    window.dispatchEvent(new Event('resize'))
    const callback = raf.mock.calls.at(-1)?.[0]

    if (!callback) {
      throw new Error('Expected scheduled observation')
    }

    let caught: unknown

    try {
      callback(performance.now())
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AggregateError)
    expect(caught).toMatchObject({ cause, errors: [cause, handlerCause] })
    expect(order).toEqual(['published', 'restored'])
    raf.mockRestore()
  })

  it('does not publish a captured value after another owner unregisters it', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const published: string[] = []
    let remove: () => void
    let stop = false
    cleanups.push(
      registerLayoutRead(
        document,
        () => () => {
          if (stop) {
            remove()
          }
        },
        [],
      ),
    )
    remove = registerLayoutRead(
      document,
      () => () => {
        published.push('obsolete')
      },
      [],
    )
    cleanups.push(remove)
    published.length = 0
    stop = true
    window.dispatchEvent(new Event('resize'))
    const callback = raf.mock.calls.at(-1)?.[0]

    if (!callback) {
      throw new Error('Expected shared observation')
    }

    callback(performance.now())

    expect(published).toEqual([])
    raf.mockRestore()
  })
})
