import { createEventValue } from '../../evaluation/events.ts'
import type { ReactiveSubscription, RuntimeValue } from '../../evaluation/reactive-value.ts'

interface DragValue {
  readonly released: boolean
  readonly active: boolean
  readonly offset: { readonly x: number; readonly y: number }
}

export function drag(args: Readonly<Record<string, RuntimeValue>>): ReactiveSubscription {
  const target = args.target

  if (typeof target !== 'object' || typeof target.name !== 'string') {
    throw new Error('drag requires a target value')
  }

  const targetName = target.name

  const release = createEventValue()
  let value: DragValue = { active: false, released: false, offset: { x: 0, y: 0 } }

  const subscription: ReactiveSubscription = {
    get value() {
      return { active: value.active, released: value.released, offset: value.offset, release }
    },
    bind(targets, update) {
      const element = targets.get(targetName)

      if (!element) {
        return () => {}
      }

      const cleanup = bindDrag(element, (next) => {
        value = next
        const snapshot = subscription.value

        update(
          snapshot,
          next.released
            ? {
                time: performance.now(),
                snapshots: new Map([[subscription, snapshot]]),
                event: release,
              }
            : undefined,
        )
      })

      return () => {
        cleanup()
        value = { ...value, active: false, released: false }
      }
    },
  }

  return subscription
}

function bindDrag(element: HTMLElement, update: (value: DragValue) => void): () => void {
  let pointer: number | undefined
  let origin = { x: 0, y: 0 }
  let offset = { x: 0, y: 0 }

  const finish = (event: PointerEvent) => {
    if (pointer === undefined || event.pointerId !== pointer) {
      return
    }

    const captured = pointer
    pointer = undefined

    if (element.hasPointerCapture(captured)) {
      element.releasePointerCapture(captured)
    }

    if (event.type === 'pointerup') {
      offset = { x: event.clientX - origin.x, y: event.clientY - origin.y }
    }

    update({ active: false, released: event.type === 'pointerup', offset })
  }

  const down = (event: PointerEvent) => {
    if (pointer !== undefined || !event.isPrimary || event.button !== 0) {
      return
    }

    element.setPointerCapture(event.pointerId)
    pointer = event.pointerId
    origin = { x: event.clientX, y: event.clientY }
    offset = { x: 0, y: 0 }
    update({ active: true, released: false, offset })
  }

  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointer) {
      return
    }

    offset = { x: event.clientX - origin.x, y: event.clientY - origin.y }
    update({ active: true, released: false, offset })
  }

  const listeners = [
    ['pointerdown', down],
    ['pointermove', move],
    ['pointerup', finish],
    ['pointercancel', finish],
    ['lostpointercapture', finish],
  ] as const

  for (const [type, listener] of listeners) {
    element.addEventListener(type, listener)
  }

  return () => {
    for (const [type, listener] of listeners) {
      element.removeEventListener(type, listener)
    }

    if (pointer !== undefined && element.hasPointerCapture(pointer)) {
      element.releasePointerCapture(pointer)
    }

    pointer = undefined
  }
}
