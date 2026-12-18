import { components } from '../motion/computed-value.ts'
import type { ActiveTrack } from './browser-executor.ts'
import type { LayerResolution } from '../composition/layers.ts'
import { finishedProperty } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import { decodeProperty, probeDestination } from '../motion/property-codec.ts'
import { propertyRule } from '../motion/property-rules.ts'
import type { ExecutionEnvironment } from './execution-contracts.ts'
import {
  ownsAnyComponent,
  type EffectId,
  type ReceiverPresentationChange,
  type TrackPlan,
} from './presentation-planner.ts'

/** A request can own several native effects when CSS expands a shorthand. */
type Request = Set<TrackPlan['id']>

function address({ track, sourceProperty }: TrackPlan) {
  return layerPropertyKey(track.target, sourceProperty)
}

/**
 * Sample native transform interpolation in the receiver's current CSS context.
 * Equal endpoint matrices can hide whole turns or compensating scale factors.
 */
function stationaryTransform(element: HTMLElement, first: string, last: string) {
  const duration = 1000
  const probe = element.animate({ transform: [first, last] }, { duration, fill: 'both' })

  try {
    probe.pause()
    probe.currentTime = 0

    const style = getComputedStyle(element)
    const origin = style.transform

    probe.currentTime = duration

    if (style.transform !== origin) {
      return false
    }

    probe.currentTime = duration / 2

    if (style.transform !== origin) {
      return false
    }

    // A product of n linearly interpolated scales has degree at most n.
    // Aim for n + 1 distinct positions including the three already checked.
    // Without Typed OM, count authored functions conservatively and use all
    // samples if a variable could expand to an unknown number of factors.
    const list = element.computedStyleMap?.().get('transform')?.toString()
    const degree = list
      ? components(list).length
      : /var\(/i.test(first + last)
        ? Infinity
        : Math.max(first.split('(').length, last.split('(').length) - 1

    // Even turns return to the origin at halfway. Include an irrational
    // fraction and bound synchronous reads for unusually long lists.
    const samples = [Math.SQRT1_2, 0.25, 0.75, 0.125, 0.375, 0.625, 0.875]

    for (const progress of samples.slice(0, Math.max(1, degree - 2))) {
      probe.currentTime = duration * progress

      if (style.transform !== origin) {
        return false
      }
    }

    return true
  } finally {
    probe.cancel()
  }
}

// The native spring easing maps normalized time to progress. Each authored
// interior offset lies between its first (0) and last (1) samples. Interpolate
// the first crossing so even a short excursion is observed at its actual time.
function waypointTime(entry: ActiveTrack, offset: number) {
  const { durationMs, progress } = entry

  if (!progress) {
    return durationMs * offset
  }

  const right = progress.findIndex((point) => point.value >= offset)
  const a = progress[right - 1]
  const b = progress[right]
  const fraction = (offset - a.value) / (b.value - a.value)

  return durationMs * (a.time + fraction * (b.time - a.time))
}

/** Times of interior turning points of a tween interval. Built-in CSS
 * easings are monotonic, but cubicBezier can cross a size constraint
 * and return entirely before or after the midpoint. */
function turningPoints(easing: string | undefined) {
  if (!easing?.startsWith('cubic-bezier(')) {
    return []
  }

  const [x1, y1, x2, y2] = easing.slice(13, -1).split(',').map(Number)

  // Solve y'(t) / 3 = a t² + 2 b t + y1, then map curve parameter t
  // to elapsed time with x(t). A negative discriminant has no real roots.
  const a = 3 * y1 - 3 * y2 + 1
  const b = y2 - 2 * y1
  const root = Math.sqrt(b * b - a * y1)
  const parameters = a === 0 ? [-y1 / (2 * b)] : [(-b - root) / a, (-b + root) / a]

  return parameters
    .filter((t) => t > 0 && t < 1)
    .map((t) => 3 * (1 - t) * t * ((1 - t) * x1 + t * x2) + t ** 3)
}

/** Already-equivalent literal values that cannot diverge as the box changes. */
function independentOfLayout(candidate: ActiveTrack) {
  const first = candidate.frames[0].value
  // stationary() only accepts two authored frames.
  const last = candidate.track.keyframes[1].value

  if (first === last) {
    return true
  }

  if (candidate.track.property === 'opacity') {
    return Number.isFinite(parseFloat(first)) && Number.isFinite(parseFloat(last))
  }

  // Even a percentage translation is independent of its basis at zero.
  return (
    candidate.track.property === 'translate' &&
    [first, last].every((value) =>
      components(value).every((part) => /^[-+]?(?:0+|0*\.0+)(?:px|%)?$/i.test(part)),
    )
  )
}

/**
 * One generation per observed property, owned by a single Motion instance.
 * Generation identity stays valid through queued delivery, until cancellation
 * or replacement. Motions without handlers do no completion bookkeeping.
 */
export class PropertyCompletions {
  readonly #requests = new Map<string, Request>()
  readonly #watched: ReadonlySet<string>

  private constructor(watched: ReadonlySet<string>) {
    this.#watched = watched
  }

  static forDefinition(definition: Definition) {
    const watched = new Set<string>()

    for (const layer of definition.layers) {
      for (const handler of [...(layer.transitions ?? []), ...(layer.occurrences ?? [])]) {
        const key = handler.event && finishedProperty(handler.event)

        if (key) {
          watched.add(key)
        }
      }
    }

    return watched.size ? new PropertyCompletions(watched) : undefined
  }

  cancel() {
    this.#requests.clear()
  }

  /** Entering a new state can request exactly the previous timing and endpoint. */
  retargets(from: LayerResolution, to: LayerResolution, forced: ReadonlySet<string>) {
    const result = new Set(forced)

    for (const target of to.presentation.targets) {
      for (const property of target.properties) {
        const key = layerPropertyKey(target.name, property.name)

        if (
          !this.#watched.has(key) ||
          from.states.get(property.owner) === to.states.get(property.owner)
        ) {
          continue
        }

        const state = to.selection?.find(({ layer }) => layer.name === property.owner)?.state
        const declaration = state?.targets.find((entry) => entry.name === target.name)

        if (declaration?.properties.some((entry) => entry.name === property.name)) {
          result.add(key)
        }
      }
    }

    return result
  }

  /** Compare rendered endpoints after the entire presentation's style writes.
   * The first frame retains the displayed start captured before the update.
   * Intermediate frames and carried momentum still require playback. */
  stationary(element: HTMLElement, plan: TrackPlan) {
    if (!this.#watched.has(address(plan)) || plan.track.keyframes.length !== 2) {
      return false
    }

    if (plan.trajectory?.(0).velocity.some((velocity) => velocity !== 0)) {
      return false
    }

    const first = plan.frames[0].value
    // Spring frames may have been sampled against an earlier percentage basis.
    const last = plan.track.keyframes.at(-1)!.value

    if (first === last) {
      return true
    }

    const property = plan.track.property

    if (property === 'transform') {
      return stationaryTransform(element, first, last)
    }

    function endpoint(value: string) {
      return probeDestination(element, property, value, () => {
        return propertyRule(property)
          ? decodeProperty(element, property)?.values
          : [getComputedStyle(element).getPropertyValue(property)]
      })
    }

    const origin = endpoint(first)
    const destination = endpoint(last)

    return !!origin && origin.every((value, index) => value === destination?.[index])
  }

  /** Recheck coincident endpoints with the prepared group paused at zero. */
  checkIntermediateFrames(prepared: readonly ActiveTrack[], candidates: Set<ActiveTrack>) {
    const pending = new Set([...candidates].filter((entry) => !independentOfLayout(entry)))

    const check = () => {
      for (const candidate of pending) {
        if (!this.stationary(candidate.element, candidate)) {
          candidates.delete(candidate)
          pending.delete(candidate)
        }
      }
    }

    check()

    if (!pending.size) {
      return
    }

    // Intrinsic sizing, sibling constraints and inherited styles can couple
    // receivers anywhere in the presentation. Seek each effect once per
    // time and inspect all pending endpoints against the same layout.
    const times = new Set<number>()
    const boundaries = new Set<number>()

    for (const entry of prepared) {
      boundaries.add(entry.durationMs)

      const frames = entry.track.keyframes

      for (const [index, frame] of frames.entries()) {
        if (index + 1 < frames.length) {
          for (const fraction of turningPoints(frame.easing)) {
            const offset = frame.offset + fraction * (frames[index + 1].offset - frame.offset)
            times.add(entry.durationMs * offset)
          }
        }

        if (frame.offset > 0 && frame.offset < 1) {
          const time = waypointTime(entry, frame.offset)
          times.add(time)
          boundaries.add(time)
        }
      }
    }

    // A single easing can overshoot between keyframes. Constraints such
    // as width and max-width can also cross between two different durations.
    let previous = 0

    for (const end of [...boundaries].toSorted((a, b) => a - b)) {
      times.add((previous + end) / 2)
      previous = end
    }

    try {
      for (const time of times) {
        for (const { animation } of prepared) {
          animation.currentTime = time
        }

        check()

        if (!pending.size) {
          break
        }
      }
    } finally {
      for (const { animation } of prepared) {
        animation.currentTime = 0
      }
    }
  }

  /** Commit only after successful native effect installation and final style writes. */
  accept(
    changes: readonly ReceiverPresentationChange[],
    cancel: readonly EffectId[],
    instant: ReadonlySet<string>,
    environment: ExecutionEnvironment,
  ) {
    const requested = new Map<string, Request>()
    const cancelled = new Set(cancel)

    for (const key of instant) {
      if (this.#watched.has(key)) {
        requested.set(key, new Set())
      }
    }

    for (const { receiver, preparation, active, start } of changes) {
      // A changed shorthand expands to every canonical address, including
      // longhands still owned by a higher declaration. Only retire a physical
      // effect when the accepted plan cancels it.
      for (const effect of active) {
        if (cancelled.has(effect.id)) {
          this.#requests.delete(layerPropertyKey(effect.track.target, effect.sourceProperty))
        }
      }

      // Queued completions no longer have an effect to cancel.
      for (const key of [...preparation.removedProperties, ...preparation.changed]) {
        this.#requests.delete(key)
      }

      // A handler ahead of a queued completion may cover the original
      // declaration with a logical alias without changing its authored value.
      // The same target can still contribute in a different writing mode.
      for (const { name } of receiver.addresses) {
        const key = layerPropertyKey(receiver.target, name)

        if (this.#requests.get(key)?.size !== 0) {
          continue
        }

        const retained = changes.some(
          ({ receiver: other }) =>
            other.target === receiver.target && ownsAnyComponent(other.addresses, name),
        )

        if (!retained) {
          this.#requests.delete(key)
        }
      }

      for (const plan of start) {
        const key = address(plan)

        if (!this.#watched.has(key)) {
          continue
        }

        const effects = requested.get(key) ?? new Set()
        requested.set(key, effects)

        effects.add(plan.id)
      }
    }

    for (const [key, effects] of requested) {
      this.#requests.set(key, effects)

      if (!effects.size) {
        this.#notify(key, effects, environment)
      }
    }
  }

  finish(entry: TrackPlan, environment: ExecutionEnvironment) {
    const key = address(entry)
    const effects = this.#requests.get(key)

    if (effects?.delete(entry.id) && !effects.size) {
      this.#notify(key, effects, environment)
    }
  }

  #notify(key: string, request: Request, environment: ExecutionEnvironment) {
    environment.notify({
      time: performance.now(),
      snapshots: new Map(),
      event: key,
      // The runtime checks once at dequeue. Consume this generation so later
      // unrelated updates do not recheck ownership of a delivered completion.
      isCurrent: () => {
        if (this.#requests.get(key) !== request) {
          return false
        }

        return this.#requests.delete(key)
      },
    })
  }
}
