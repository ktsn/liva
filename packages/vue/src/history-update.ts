import type { InjectionKey } from 'vue'

// Vue exposes no flush ID. Only synchronous Vue entry points share a reservation.
// A later callback may use its own reservation without extending the batch.
export function historyUpdates() {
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

export const historyKey: InjectionKey<ReturnType<typeof historyUpdates>> = Symbol()
