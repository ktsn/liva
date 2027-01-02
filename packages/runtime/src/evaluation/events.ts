import type { Expression } from '../model/definition.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import type { ReactiveSubscription, RuntimeValue } from './reactive-value.ts'

/**
 * Observations captured for one notification at a shared millisecond timestamp.
 * Subscription identity keys the readable snapshots so consumers can evaluate a
 * consistent event-time view instead of rereading independently changing sources.
 */
export interface ReactiveNotification {
  readonly time: number
  readonly snapshots: ReadonlyMap<ReactiveSubscription, RuntimeValue>
  readonly event?: RuntimeValue
  /** Recheck a cancelable source generation when its turn to run arrives. */
  readonly isCurrent?: () => boolean
}

/** Creates a distinct token that event conditions match by reference. */
export function createEventValue(): RuntimeValue {
  return Object.freeze({})
}

/** The compiler qualifies a finished value only at an on block.
 * A leading separator keeps scope tokens distinct from property addresses. */
export function finishedScope(expression: Expression) {
  if (expression.kind === 'reference' && expression.path[0] === '#finished') {
    return '\0' + expression.path.slice(1).join('\0')
  }

  return undefined
}

/** Direct completion references use the same logical address as playback. */
export function finishedProperty(expression: Expression) {
  if (
    expression.kind === 'reference' &&
    expression.path.length === 3 &&
    expression.path[2] === 'finished'
  ) {
    return layerPropertyKey(expression.path[0], expression.path[1])
  }

  return undefined
}
