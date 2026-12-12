import type { RuntimeValue } from '../evaluation/reactive-value.ts'
import type { MotionHistory } from './motion-history.ts'

/**
 * One receiving target/property and its owner's motion history/diagnostic channel.
 * The owner validates adapter/property compatibility before configuration and uses
 * the same performance.now()-compatible millisecond clock for acquisition and writes.
 */
export interface ControllerAddress {
  readonly target: string
  readonly property: string
  readonly motion: MotionHistory
  readonly report: (message: string) => void
}

/**
 * Capability behind readable controller snapshots; copying a record does not copy
 * ownership. Configure one address before binding its reactive call, then acquire
 * when it becomes the effective owner. The host applies control() writes and records
 * them through the configured MotionHistory, releasing when ownership ends.
 * Receiving-element cleanup belongs to the ReactiveCall's bind/dispose API.
 */
export interface PropertyController {
  /** Assigns the receiving address; a different target/property after configuration throws. */
  configure(address: ControllerAddress): void

  /** Captures a readable displayed origin at time in milliseconds; repeated acquisition is inert. */
  acquire(time: number): void

  /** Ends direct ownership and hands fresh input velocity to motion history at time in ms. */
  release(time?: number): void

  /** Holds a published observation. The caller releases it before ordinary reads resume. */
  holdSnapshot(time: number): () => void

  /** Proposes a write while control is active/readable; the host owns applying and recording it. */
  control():
    | { readonly element: HTMLElement; readonly property: string; readonly value: string }
    | undefined
}

/** Exposes the record's own fields and keeps the capability private to the snapshot identity. */
class ControllerSnapshot {
  readonly [name: string]: RuntimeValue
  readonly #controller: PropertyController

  constructor(controller: PropertyController, value: Readonly<Record<string, RuntimeValue>>) {
    this.#controller = controller
    Object.defineProperties(this, Object.getOwnPropertyDescriptors(value))
    Object.freeze(this)
  }

  static controller(value: unknown): PropertyController | undefined {
    return typeof value === 'object' && value !== null && #controller in value
      ? value.#controller
      : undefined
  }
}

/**
 * Creates a frozen snapshot with the record's own fields and its controller.
 * Scalar observations throw because they cannot supply readable fields.
 */
export function controllerSnapshot(
  controller: PropertyController,
  value: RuntimeValue,
): RuntimeValue {
  if (typeof value !== 'object') {
    throw new Error('Controller snapshots must expose readable records')
  }

  return new ControllerSnapshot(controller, value)
}

/** Returns the snapshot's capability; ordinary, copied, or forged values throw. */
export function propertyController(value: RuntimeValue): PropertyController {
  const controller = ControllerSnapshot.controller(value)

  if (!controller) {
    throw new Error('Property attachment requires a controller capability')
  }

  return controller
}
