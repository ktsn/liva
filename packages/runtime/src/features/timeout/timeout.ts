import { createEventValue } from '../../evaluation/events.ts'
import type { FunctionArguments, ReactiveSubscription } from '../../evaluation/reactive-value.ts'

/**
 * Emits once after a finite, nonnegative delay in milliseconds, asynchronously
 * even for zero. The call store retains this subscription while duration is
 * unchanged and binds a fresh one only after validating the new arguments.
 */
export function timeout({ duration }: FunctionArguments): ReactiveSubscription {
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
    throw new Error('timeout duration requires nonnegative finite milliseconds')
  }

  const elapsed = createEventValue()
  const value = { elapsed }
  let expired = false

  return {
    value,
    bind(_targets, publish) {
      if (expired) {
        return () => {}
      }

      const deadline = performance.now() + duration
      let active = true

      // Native timer delays are signed 32-bit integers. Recheck the deadline
      // after each chunk, including fractional delays rounded down by the host.
      function tick() {
        if (!active) {
          return
        }

        const time = performance.now()
        const remaining = deadline - time

        if (remaining > 0) {
          timer = setTimeout(tick, Math.min(remaining, 2_147_483_647))
          return
        }

        expired = true
        const notification = { time, snapshots: new Map(), event: elapsed, isCurrent: () => active }
        publish(value, notification)
      }

      let timer = setTimeout(tick, Math.min(duration, 2_147_483_647))

      return () => {
        active = false
        clearTimeout(timer)
      }
    },
  }
}
