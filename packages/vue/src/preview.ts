import { inject, type App, type InjectionKey } from 'vue'
import { PresenceOperation, type Feature, type FeatureAppContext } from '@liva-ui/runtime'
import { bindPreviewUpdates } from '@liva-ui/runtime/internal'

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

const operationKey: InjectionKey<typeof PresenceOperation> = Symbol()

export function presenceOperation() {
  return inject(operationKey, undefined)
}

export function installPreview(
  app: App,
  roots: FeatureAppContext['roots'],
  features?: readonly Feature[],
) {
  if (!features?.some((feature) => feature.id === 'preview')) {
    return undefined
  }

  const updates = historyUpdates()
  bindPreviewUpdates(roots, updates.current)
  const reservations = new WeakMap<PresenceOperation, ReturnType<typeof updates.reserve>>()

  class ReservedOperation extends PresenceOperation {
    constructor(...args: ConstructorParameters<typeof PresenceOperation>) {
      super(...args)
      reservations.set(this, updates.reserve())
    }

    override play() {
      // Every instance is registered in the constructor before initialize or play.
      reservations.get(this)!(() => super.play())
    }
  }

  app.provide(operationKey, ReservedOperation)

  return <T>(apply: (inputs: T) => void) =>
    (inputs: T) =>
      updates.reserve()(() => apply(inputs))
}
