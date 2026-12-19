import type {
  FunctionArguments,
  PreparedUpdate,
  ReactiveCall,
  RuntimeValue,
} from '../../evaluation/reactive-value.ts'
import {
  controllerSnapshot,
  type ControllerAddress,
  type PropertyController,
} from '../../motion/controllers.ts'
import { decodeProperty } from '../../motion/property-codec.ts'
import {
  DIRECT_SAMPLE_WINDOW_MS,
  acceptedSample,
  recentVelocity,
  type Sample,
} from '../../motion/sample-history.ts'

/** Validated input mapping; scalar/vector shape and selected component stay fixed per call. */
type Configuration = {
  readonly input: readonly number[]
  readonly sensitivity: number
  readonly mask: number
}

/** Displayed origin and raw input captured when relative control starts or sensitivity rebases. */
type Session = { readonly origin: readonly number[]; readonly input: readonly number[] }

/** Bounded per-component movement history; unchanged axes retain their own sampling times. */
type History = { readonly last: Sample; readonly previous?: Sample }

/** Reads a finite scalar or exact X/Y input record; invalid shapes and options throw. */
function configuration(args: FunctionArguments): Configuration {
  const sensitivity = args.sensitivity ?? 1
  const component = args.component

  if (typeof sensitivity !== 'number' || !Number.isFinite(sensitivity)) {
    throw new Error('link sensitivity must be finite')
  }

  if (component !== undefined && component !== 'x' && component !== 'y') {
    throw new Error('link component must be x or y')
  }

  const input = args.input
  let mask: number
  let values: number[]

  if (typeof input === 'number') {
    mask = component === 'x' ? 1 : component === 'y' ? 2 : 0
    values = mask === 1 ? [input, 0, 0] : mask === 2 ? [0, input, 0] : [input]
  } else if (
    typeof input === 'object' &&
    typeof input.x === 'number' &&
    typeof input.y === 'number' &&
    Object.keys(input).length === 2 &&
    component === undefined
  ) {
    values = [input.x, input.y, 0]
    mask = 3
  } else {
    throw new Error('link input must be a number or an X/Y numeric record')
  }

  if (!values.every(Number.isFinite)) {
    throw new Error('link input must be finite')
  }

  return { input: values, sensitivity, mask }
}

/** Applies sensitivity to already positioned canonical components, rejecting overflow. */
function mapped(config: Configuration): readonly number[] {
  const result = config.input.map((value) => value * config.sensitivity)

  if (!result.every(Number.isFinite)) {
    throw new Error('link mapped input must be finite')
  }

  return result.map((value) => (value === 0 ? 0 : value))
}

/** Exposes canonical scalar values or an immutable X/Y/Z record in component order. */
function readable(values: readonly number[], vector: boolean): RuntimeValue {
  return vector ? Object.freeze({ x: values[0], y: values[1], z: values[2] }) : values[0]
}

/**
 * Owns one link call's mapping, relative-control session, and committed input history.
 * Velocity is derived from input updates, never from frame polling or other owners'
 * animations. Displayed positions are read on demand. Prepared updates leave live
 * state intact until accepted. The receiving owner applies proposed CSS writes;
 * release transfers input velocity to PropertyMotion for the next spring.
 */
class Link implements ReactiveCall, PropertyController {
  #current: Configuration
  #address?: ControllerAddress
  #element?: HTMLElement
  #session?: Session
  #snapshotHolds = 0
  #published: RuntimeValue
  #history: readonly History[]
  #cleanup?: () => void
  readonly #warnings = new Set<string>()

  /** Creates an unbound mapped-input observation; invalid or overflowing inputs throw. */
  constructor(args: FunctionArguments) {
    this.#current = configuration(args)
    this.#history = this.#restHistory(performance.now())
    this.#published = this.#capture(this.#current, performance.now())
  }

  /** Fresh object literals with the same X/Y input preserve the live attachment in a preview. */
  matchesArguments(args: FunctionArguments) {
    const next = configuration(args)

    return (
      next.mask === this.#current.mask &&
      next.sensitivity === this.#current.sensitivity &&
      next.input.every((component, index) => component === this.#current.input[index])
    )
  }

  /** Last published immutable observation, carrying this call's controller capability. */
  get value(): RuntimeValue {
    return this.#published
  }

  /** Assigns one receiving address; repeated configuration may refresh its motion/report owner. */
  configure(address: ControllerAddress) {
    if (
      this.#address &&
      (this.#address.target !== address.target || this.#address.property !== address.property)
    ) {
      throw new Error('A controller may attach to exactly one target/property address')
    }

    this.#address = address
  }

  /** Reads the receiving property's canonical components, or undefined while unreadable/unbound. */
  #actual() {
    const element = this.#element
    const address = this.#address

    if (!element || !address) {
      return undefined
    }

    const decoded = decodeProperty(element, address.property)

    return decoded
  }

  /** Reports a visible undecodable property once; missing or non-rendered targets are normal. */
  #diagnose() {
    const element = this.#element
    const address = this.#address

    if (
      !element ||
      !address ||
      decodeProperty(element, address.property) ||
      !element.isConnected ||
      element.getClientRects().length === 0
    ) {
      return
    }

    const message = `Cannot observe controller property: ${address.target}.${address.property}`

    if (!this.#warnings.has(message)) {
      this.#warnings.add(message)
      address.report(message)
    }
  }

  /** Projects input deltas from a captured origin, preserving unselected physical axes. */
  private projection(
    config: Configuration,
    session = this.#session,
  ): readonly number[] | undefined {
    if (!session) {
      return undefined
    }

    const mask = config.mask || 1
    return session.origin.map((value, index) =>
      mask & (1 << index)
        ? value + (config.input[index] - session.input[index]) * config.sensitivity
        : value,
    )
  }

  /** Starts each input component at rest without carrying movement across control sessions. */
  #restHistory(time: number): readonly History[] {
    return mapped(this.#current).map((value) => ({ last: { value, time } }))
  }

  /** Estimates mapped-input units/ms from fresh history; acquisition/configuration resets start at rest. */
  #inputVelocity(value: readonly number[], time: number, reset: boolean): readonly number[] {
    if (reset) {
      return value.map(() => 0)
    }

    // Each axis derives from its own last change.
    // A movement on Y must not shorten X's sampling interval or expire its hold.
    return value.map((entry, index) => {
      const { last, previous } = this.#history[index]

      if (entry !== last.value) {
        return time - last.time < DIRECT_SAMPLE_WINDOW_MS
          ? recentVelocity(last, { value: entry, time }, time)
          : 0
      }

      return recentVelocity(previous, last, time)
    })
  }

  /**
   * Builds an immutable candidate observation without accepting configuration or
   * session changes. Attached positions use CSS px/deg; unreadable targets expose
   * mapped input. Velocity always uses mapped input units per millisecond, with
   * unmapped axes at rest, regardless of the currently displayed animation.
   */
  #capture(
    config: Configuration,
    time: number,
    session = this.#session,
    projectInput = false,
  ): RuntimeValue {
    const actual = this.#actual()
    const projected = actual && projectInput ? this.projection(config, session) : undefined
    const input = mapped(config)
    const velocity = this.#inputVelocity(
      input,
      time,
      config.sensitivity !== this.#current.sensitivity,
    )
    const values = projected ?? actual?.values ?? input

    return controllerSnapshot(this, {
      value: readable(values, config.mask !== 0),
      velocity: readable(velocity, config.mask !== 0),
      attached: actual !== undefined,
    })
  }

  /** Reads at the supplied millisecond timestamp, or returns the held observation. */
  readSnapshot(context: { readonly time: number }): RuntimeValue {
    return this.#snapshotHolds > 0 ? this.#published : this.#capture(this.#current, context.time)
  }

  /**
   * Prepares a candidate snapshot on the observation clock. Invalid input, shape
   * changes, or invalid projected CSS throw before live state changes. Commit accepts
   * the mapping/session/history together; discard leaves the active pose untouched.
   */
  prepareUpdate(args: FunctionArguments, context = { time: performance.now() }): PreparedUpdate {
    const next = configuration(args)

    if (next.mask !== this.#current.mask) {
      throw new Error('link component and input shape are fixed')
    }

    const actual = this.#actual()
    const session =
      this.#session && next.sensitivity !== this.#current.sensitivity && actual
        ? { origin: actual.values, input: next.input }
        : this.#session
    const projected = actual ? this.projection(next, session) : undefined

    if (
      projected &&
      (!projected.every(Number.isFinite) ||
        (this.#address && !CSS.supports(this.#address.property, actual!.serialize(projected))))
    ) {
      throw new Error('link input produces an invalid property value')
    }

    const value = this.#capture(next, context.time, session, true)

    const apply = () => {
      const nextMapped = mapped(next)
      const sensitivityChanged = next.sensitivity !== this.#current.sensitivity

      // A sensitivity change rebases velocity even if the new raw input happens
      // to produce the same mapped value; that equality must not retain old motion.
      this.#history = nextMapped.map((entry, index) => {
        const history = this.#history[index]
        return acceptedSample(history, entry, context.time, sensitivityChanged) ?? history
      })

      this.#current = next
      // An unreadable target ends the old relative session only on acceptance.
      // A discarded preparation must not lose the origin of live control.
      this.#session = typeof value === 'object' && value.attached === true ? session : undefined
      this.#published = value
    }

    let restore: (() => void) | undefined

    return {
      value,
      stageControl: () => {
        // Spring preparation needs this frame's terminal position and velocity.
        // Keep the previous origin and immutable samples until it succeeds.
        const current = this.#current
        const history = this.#history
        const previousSession = this.#session
        const published = this.#published

        restore = () => {
          this.#current = current
          this.#history = history
          this.#session = previousSession
          this.#published = published
        }

        apply()
      },
      commit: () => {
        if (!restore) {
          apply()
        }
      },
      discard: () => restore?.(),
    }
  }

  /** Captures the displayed origin/input once per session; unreadable targets remain uncontrolled. */
  acquire(time: number) {
    if (this.#session) {
      return
    }

    const actual = this.#actual()

    if (!actual || !this.#element || !this.#address) {
      return
    }

    this.#session = { origin: actual.values, input: this.#current.input }
    this.#history = this.#restHistory(time)
    this.#address.motion.beginControl(this.#element, this.#address.property, time)
  }

  /** Ends control, transferring fresh mapped-input velocity at the supplied millisecond time. */
  release(time = performance.now()) {
    if (this.#session && this.#element && this.#address) {
      this.#address.motion.endControl(
        this.#element,
        this.#address.property,
        this.#inputVelocity(mapped(this.#current), time, false),
        time,
        this.#history.map((history) => history.last.time),
      )
    }

    this.#session = undefined
  }

  /** Holds the published observation at the supplied time until the returned owner releases it. */
  holdSnapshot(time: number) {
    if (this.#snapshotHolds === 0) {
      this.#published = this.#capture(this.#current, time)
    }

    this.#snapshotHolds++
    let held = true

    return () => {
      if (!held) {
        return
      }

      held = false
      this.#snapshotHolds--
    }
  }

  /** Proposes a CSS write for the active readable session; the caller applies and records it. */
  control() {
    this.#diagnose()
    const actual = this.#actual()
    const values = actual ? this.projection(this.#current) : undefined

    if (!actual) {
      this.#session = undefined
    }

    if (!actual || !values || !this.#element || !this.#address) {
      return undefined
    }

    const value = actual.serialize(values)

    return { element: this.#element, property: this.#address.property, value }
  }

  /**
   * Binds the receiving element for on-demand reads without scheduling frames or
   * notifications. Cleanup is idempotent and restores mapped fallback observations.
   * Diagnostics may synchronously dispose/rebind; a failed bind releases its own
   * receiver before propagating the error.
   */
  bind(targets: ReadonlyMap<string, HTMLElement>): () => void {
    this.#cleanup?.()

    let active = true

    const cleanup = () => {
      if (!active) {
        return
      }

      active = false

      this.#element = undefined
      this.#session = undefined
      this.#history = this.#restHistory(performance.now())
      this.#published = this.#capture(this.#current, performance.now())
    }

    // Install cleanup ownership before diagnostics, whose callback may rebind.
    this.#cleanup = cleanup

    try {
      this.#element = this.#address ? targets.get(this.#address.target) : undefined
      this.#published = this.#capture(this.#current, performance.now())
      this.#diagnose()
    } catch (error) {
      cleanup()
      throw error
    }

    return cleanup
  }

  /** Releases the receiving element once; repeated disposal is harmless. */
  dispose() {
    this.#cleanup?.()
  }
}

/**
 * Creates a reactive controller from finite scalar input or an exact {x, y} record.
 * Optional component='x'/'y' selects a translate axis for scalar input; shape/component
 * stay fixed, while finite sensitivity (default 1, including zero/negative values)
 * may change. Snapshots contain immutable value, velocity, and attached fields.
 * Positions sample the receiver on evaluation, or mapped input when unavailable.
 * Velocity comes only from committed input updates, in mapped units per millisecond;
 * samples expire after DIRECT_SAMPLE_WINDOW_MS, including unchanged-input releases.
 * No frames or notifications are scheduled for stationary input or running animations.
 *
 * The caller must pair scalar adapters with numeric dimensions/inset longhands
 * or scalar rotate, and vector/component adapters with translate.
 * Configure before binding, acquire before controlling, then apply and
 * record proposed writes through the address's PropertyMotion on the same clock.
 * Invalid inputs and updates throw; unreadable targets retain mapped fallback values.
 */
export function link(args: FunctionArguments): ReactiveCall {
  return new Link(args)
}
