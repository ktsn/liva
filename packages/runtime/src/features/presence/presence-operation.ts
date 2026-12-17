import type { EffectOwner } from '../../execution/feature.ts'
import type { EffectId } from '../../execution/presentation-planner.ts'
import {
  presenceCaptureIdentity,
  type PresenceCapture,
  type PresencePhase,
  type PresenceResult,
} from '../../execution/presence-contracts.ts'

export interface LifecycleCaptureOptions {
  readonly element?: HTMLElement
  readonly interrupted?: boolean
  readonly properties?: readonly string[]
}

/** Internal browser capabilities. No elements, tracks or native effects cross this boundary. */
export interface PresenceParticipant {
  release(captures: readonly PresenceCapture[]): void
  initialize(
    operation: PresenceOperation,
    phase: PresencePhase,
    captures: readonly PresenceCapture[],
  ): void
  play(operation: PresenceOperation): void
  end(
    operation: PresenceOperation,
    result: PresenceResult,
    captures: readonly PresenceCapture[],
  ): void
}

/** Carries the participant and phase privately while the executor retains the captured work. */
class ParticipantCapture implements PresenceCapture {
  readonly [presenceCaptureIdentity] = true
  readonly #registration: {
    readonly participant: PresenceParticipant
    readonly phase: PresencePhase
  }

  constructor(participant: PresenceParticipant, phase: PresencePhase) {
    this.#registration = { participant, phase }
  }

  static registration(capture: unknown) {
    return typeof capture === 'object' && capture !== null && #registration in capture
      ? capture.#registration
      : undefined
  }
}

/** Creates an opaque handle to one participant's work for the given presence phase. */
export function createPresenceCapture(
  participant: PresenceParticipant,
  phase: PresencePhase,
): PresenceCapture {
  return Object.freeze(new ParticipantCapture(participant, phase))
}

/**
 * Boundary completion barrier across captured participants. Executors own their
 * effects and replace the group's effect IDs when retargeting. initialize
 * releases captured effects, supersedes the previous operation, then initializes
 * every participant before first paint. play seals startup, including empty work.
 * Unexpected failures are reported and settle as failed; initialize also rethrows.
 */
export class PresenceOperation implements EffectOwner {
  readonly #effects = new Set<EffectId>()
  #sealed = false
  #ended = false
  #scheduled = false
  readonly #participants = new Map<PresenceParticipant, PresenceCapture[]>()
  #initialized = false
  #started = false
  #resolve!: (result: PresenceResult) => void
  readonly finished = new Promise<PresenceResult>((resolve) => {
    this.#resolve = resolve
  })
  get completion() {
    return this
  }

  readonly #phase: PresencePhase
  private readonly report: (error: unknown) => void

  constructor(
    captures: readonly PresenceCapture[],
    phase: PresencePhase,
    report: (error: unknown) => void = console.error,
  ) {
    this.#phase = phase
    this.report = report

    const seen = new Set<PresenceCapture>()

    for (const capture of captures) {
      if (seen.has(capture)) {
        continue
      }

      seen.add(capture)
      const registration = ParticipantCapture.registration(capture)

      if (!registration) {
        throw new Error('Unknown presence capture')
      }

      if (registration.phase !== phase) {
        throw new Error('Presence capture phase does not match operation')
      }

      const { participant } = registration
      const owned = this.#participants.get(participant) ?? []

      owned.push(capture)
      this.#participants.set(participant, owned)
    }
  }

  get retainOnDispose() {
    return this.#phase === 'leave'
  }

  get isFinished() {
    return this.#ended
  }

  replaceEffects(previous: readonly EffectId[], next: readonly EffectId[]) {
    this.replace(previous, next)
  }

  replace(previous: readonly EffectId[], next: readonly EffectId[]) {
    if (this.#ended) {
      return
    }

    for (const id of previous) {
      this.#effects.delete(id)
    }

    for (const id of next) {
      this.#effects.add(id)
    }

    this.#check()
  }

  finish(effect: EffectId) {
    this.replace([effect], [])
  }

  seal() {
    this.#sealed = true
    this.#check()
  }

  end(result: PresenceResult) {
    if (this.#ended) {
      return
    }

    this.#ended = true
    this.#effects.clear()
    this.complete(result)
  }

  #check() {
    if (this.#scheduled || !this.#sealed || this.#ended) {
      return
    }

    this.#scheduled = true
    queueMicrotask(() => {
      this.#scheduled = false

      if (!this.#ended && this.#effects.size === 0) {
        this.end('completed')
      }
    })
  }

  initialize(previous?: PresenceOperation) {
    if (this.isFinished || this.#initialized) {
      return
    }

    this.#initialized = true

    try {
      for (const [participant, captures] of this.#participants) {
        participant.release(captures)
      }

      previous?.cancel('superseded')

      for (const [participant, captures] of this.#participants) {
        participant.initialize(this, this.#phase, captures)
      }
    } catch (error) {
      this.fail(error)

      throw error
    }
  }

  play() {
    if (this.isFinished || this.#started) {
      return
    }

    this.#started = true

    try {
      this.initialize()

      if (this.isFinished) {
        return
      }

      for (const participant of this.#participants.keys()) {
        participant.play(this)
      }

      this.seal()
    } catch (error) {
      this.fail(error)
    }
  }

  /** Reports a browser failure while resolving the operation's failed result. */
  fail(error: unknown) {
    if (this.isFinished) {
      return
    }

    this.end('failed')
    this.report(error)
  }

  cancel(reason: 'superseded' | 'owner-teardown') {
    this.end(reason)
  }

  private complete(result: PresenceResult) {
    for (const [participant, captures] of this.#participants) {
      try {
        participant.end(this, result, captures)
      } catch (error) {
        this.report(error)
      }
    }

    this.#participants.clear()
    this.#resolve(result)
  }
}
