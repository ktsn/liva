import { expect, it, vi } from 'vite-plus/test'
import { userEvent } from 'vite-plus/test/browser'
import { drag } from './drag.ts'
import type { ReactiveNotification } from '../../evaluation/events.ts'
import type { RuntimeValue } from '../../evaluation/reactive-value.ts'

it.each([1, {}])('rejects a drag argument without a named target (%j)', (target) => {
  expect(() => drag({ target })).toThrow('requires a target')
})

it('keeps its initial state when the target has no DOM binding', () => {
  const subscription = drag({ target: { name: 'body' } })
  const cleanup = subscription.bind(new Map(), () => {
    throw new Error('An absent target cannot emit updates')
  })

  cleanup()

  expect(subscription.value).toMatchObject({
    active: false,
    released: false,
    offset: { x: 0, y: 0 },
  })
})

it('tracks real pointer movement, release and cleanup independently for each target', async () => {
  const source = document.createElement('div')
  const destination = document.createElement('div')

  source.style.cssText =
    'position:fixed;left:20px;top:20px;width:40px;height:40px;background:red;touch-action:none'
  destination.style.cssText =
    'position:fixed;left:120px;top:80px;width:40px;height:40px;background:blue'
  document.body.append(source, destination)

  const subscription = drag({ target: { name: 'body' } })
  const updates: RuntimeValue[] = []
  const added = vi.spyOn(source, 'addEventListener')
  const removed = vi.spyOn(source, 'removeEventListener')
  let cleanup: (() => void) | undefined

  try {
    cleanup = subscription.bind(new Map([['body', source]]), (value) => updates.push(value))
    const registrations = added.mock.calls.slice()

    source.dispatchEvent(new PointerEvent('pointermove', { pointerId: 99 }))
    source.dispatchEvent(new PointerEvent('pointerup', { pointerId: 99 }))
    source.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 99 }))
    source.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 99, isPrimary: false }))
    source.dispatchEvent(
      new PointerEvent('pointerdown', { pointerId: 99, isPrimary: true, button: 2 }),
    )

    expect(updates).toEqual([])

    await userEvent.dragAndDrop(source, destination)

    expect(updates).toContainEqual(
      expect.objectContaining({ active: true, released: false, offset: { x: 0, y: 0 } }),
    )
    expect(subscription.value).toMatchObject({
      active: false,
      released: true,
      offset: { x: 100, y: 60 },
    })

    cleanup()

    expect(subscription.value).toMatchObject({
      active: false,
      released: false,
      offset: { x: 100, y: 60 },
    })

    const count = updates.length

    await userEvent.dragAndDrop(source, destination)

    expect(updates).toHaveLength(count)

    // A cleared pointer ID can silence leaked move and finish listeners.
    type Registration = Parameters<typeof source.removeEventListener>
    const identity = ([type, listener, options]: Registration) => ({
      type,
      listener,
      capture: typeof options === 'boolean' ? options : (options?.capture ?? false),
    })

    expect(removed.mock.calls.map(identity)).toEqual(
      expect.arrayContaining(registrations.map(identity)),
    )
  } finally {
    added.mockRestore()
    removed.mockRestore()
    cleanup?.()
    source.remove()
    destination.remove()
  }
})

it.each(['cleanup', 'capture-lost'] as const)(
  'ends an active pointer subscription on %s',
  async (mode) => {
    const source = document.createElement('div')
    const destination = document.createElement('div')

    // After capture ends, selection can turn the next drag into native dragstart and pointercancel.
    source.style.cssText =
      'position:fixed;left:20px;top:20px;width:40px;height:40px;touch-action:none;user-select:none'
    destination.style.cssText = 'position:fixed;left:120px;top:80px;width:40px;height:40px'
    document.body.append(source, destination)

    const subscription = drag({ target: { name: 'body' } })
    const targets = new Map([['body', source]])
    const capture: boolean[] = []
    let pointerId: number
    source.addEventListener('pointerdown', (event) => {
      pointerId = event.pointerId
    })

    const cleanup = subscription.bind(targets, (value) => {
      if (mode === 'cleanup' && typeof value === 'object' && value.active) {
        capture.push(source.hasPointerCapture(pointerId))
        cleanup()
        capture.push(source.hasPointerCapture(pointerId))
      }
    })
    const loseCapture = (event: PointerEvent) => {
      if (mode === 'capture-lost' && source.hasPointerCapture(event.pointerId)) {
        source.releasePointerCapture(event.pointerId)
      }
    }
    source.addEventListener('pointermove', loseCapture)

    try {
      await userEvent.dragAndDrop(source, destination)

      expect(subscription.value).toMatchObject({ active: false, released: false })

      if (mode === 'capture-lost') {
        source.removeEventListener('pointermove', loseCapture)
        cleanup()
      }

      let releases = 0
      const unbind = subscription.bind(targets, (_, notification) => {
        if (notification?.event) {
          releases++
        }
      })

      try {
        await userEvent.dragAndDrop(source, destination)

        expect(capture).toEqual(mode === 'cleanup' ? [true, false] : [])
        expect(releases).toBe(1)
      } finally {
        unbind()
      }
    } finally {
      cleanup()
      source.remove()
      destination.remove()
    }
  },
)

it('emits one typed release with terminal pointer-up displacement independently of the last move', async () => {
  const source = document.createElement('div')
  const destination = document.createElement('div')
  source.style.cssText =
    'position:fixed;left:20px;top:20px;width:40px;height:40px;touch-action:none'
  destination.style.cssText = 'position:fixed;left:120px;top:80px;width:40px;height:40px'
  document.body.append(source, destination)
  const subscription = drag({ target: { name: 'body' } })
  const initial = subscription.value
  const occurrences: ReactiveNotification[] = []
  const cleanup = subscription.bind(new Map([['body', source]]), (_value, notification) => {
    if (notification?.event) {
      occurrences.push(notification)
    }
  })
  source.addEventListener('pointermove', (event) => {
    if (!source.hasPointerCapture(event.pointerId)) {
      return
    }

    source.dispatchEvent(new PointerEvent('pointerup', { pointerId: event.pointerId + 1 }))

    source.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: event.pointerId, clientX: 177, clientY: 109 }),
    )
  })

  try {
    await userEvent.dragAndDrop(source, destination)

    expect(occurrences).toHaveLength(1)
    expect(occurrences[0].event).toBeDefined()
    expect(occurrences[0].event).toBe(typeof initial === 'object' ? initial.release : undefined)
    expect(occurrences[0].snapshots.get(subscription)).toMatchObject({
      active: false,
      released: true,
      offset: { x: 137, y: 69 },
    })
    expect(subscription.value).toMatchObject({ released: true, offset: { x: 137, y: 69 } })
  } finally {
    cleanup()
    source.remove()
    destination.remove()
  }
})
