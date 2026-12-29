import { PresenceOperation } from '../presence/presence-operation.ts'

// Vue exposes no flush ID. Only synchronous Vue entry points share a reservation.
// A later callback may use its own reservation without extending the batch.
function historyUpdates() {
  let pending: object | undefined
  let current: object | undefined

  return {
    current: () => current,
    reserve() {
      if (!pending) {
        pending = {}
        queueMicrotask(() => {
          pending = undefined
        })
      }
      const update = pending
      return (apply: () => void) => {
        const previous = current
        current = update
        try {
          apply()
        } finally {
          current = previous
        }
      }
    },
  }
}

export function previewUpdates() {
  const updates = historyUpdates()
  const reservations = new WeakMap<PresenceOperation, ReturnType<typeof updates.reserve>>()

  const Operation: typeof PresenceOperation = class ReservedOperation extends PresenceOperation {
    constructor(...args: ConstructorParameters<typeof PresenceOperation>) {
      super(...args)
      reservations.set(this, updates.reserve())
    }

    override play() {
      // Every instance is registered in the constructor before initialize or play.
      reservations.get(this)!(() => super.play())
    }
  }

  return {
    current: updates.current,
    Operation,
    wrap<T>(this: void, apply: (inputs: T) => void) {
      return (inputs: T) => updates.reserve()(() => apply(inputs))
    },
  }
}
