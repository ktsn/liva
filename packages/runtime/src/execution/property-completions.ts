import { splitCss } from '../motion/css-parts.ts'
import { materializeEffect } from './native-effect.ts'
import { getOrAdd } from '../evaluation/map.ts'
import { boxSize } from '../motion/box-size.ts'
import { components, numeric } from '../motion/computed-value.ts'
import type { ActiveTrack } from './browser-executor.ts'
import type { LayerResolution } from '../composition/layers.ts'
import { finishedProperty } from '../evaluation/events.ts'
import type { Definition } from '../model/definition.ts'
import { layerPropertyKey } from '../model/presentation.ts'
import { decodeProperty, probeDestination, propertyAddresses } from '../motion/property-codec.ts'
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

// For HTML elements, view-box and border-box use the border box. Other
// references may move independently of it, including as padding animates.
function usesBorderBox(style: CSSStyleDeclaration) {
  return style.transformBox === 'view-box' || style.transformBox === 'border-box'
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
    // Chromium can serialize percentage translations against the border
    // box even when it paints them relative to the content box.
    const pose = () => {
      if (usesBorderBox(style)) {
        return style.transform
      }

      const { x, y } = element.getBoundingClientRect()

      return `${style.transform} ${x} ${y}`
    }

    const origin = pose()

    probe.currentTime = duration

    if (pose() !== origin) {
      return false
    }

    probe.currentTime = duration / 2

    if (pose() !== origin) {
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

      if (pose() !== origin) {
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

/** Collect percentage-dependent dimensions from browser-normalized CSS.
 * Unknown functions or relative units keep full native comparisons. */
function translationAxes(property: string, values: readonly string[]) {
  const axes = new Set<'width' | 'height'>()

  for (const value of values) {
    const parts = components(value)

    if (property === 'translate') {
      if (!add(parts)) {
        return undefined
      }

      continue
    }

    for (const part of parts) {
      // Fixed matrix, angle and scale components carry no box reference.
      if (/^(?:none|(?:matrix|scale|rotate)\w*\([-+.\d,e%\s]+\))$/i.test(part)) {
        continue
      }

      const match = /^translate(x|y|3d)?\((.*)\)$/i.exec(part)

      if (!match) {
        return undefined
      }

      const args = splitCss(match[2], ',')

      if (!add(match[1]?.toLowerCase() === 'y' ? ['0', ...args] : args)) {
        return undefined
      }
    }
  }

  return [...axes]

  function add(args: string[]) {
    return args.every((arg, index) => {
      if (!/^(?:none|px|[-+.\de%\s()*/]|calc)+$/i.test(arg)) {
        return false
      }

      if ([...arg.matchAll(/([\d.]+(?:e[+-]?\d+)?)%/gi)].some((match) => Number(match[1]) !== 0)) {
        axes.add(index === 0 ? 'width' : 'height')
      }

      return true
    })
  }
}

/**
 * Decide when a previously coincident pair needs another native comparison.
 * Literal ratios cannot change with layout. A translation made of px and %
 * depends only on the border-box dimensions used by its nonzero percentages.
 * Leave variables, inherited values and other units to native resolution.
 */
function contextCheck(candidate: ActiveTrack) {
  const first = candidate.frames[0].value
  // stationary() only accepts two authored frames.
  const last = candidate.track.keyframes[1].value

  if (first === last) {
    return undefined
  }

  // Parse specified CSS before splitting components. The browser accepts
  // adjoining tokens such as 0%100% and canonicalizes exponents and angles.
  const { property } = candidate.track
  const style = candidate.element.ownerDocument.createElement('div').style
  const values = [first, last].map((value) => {
    style.setProperty(property, value)

    return style.getPropertyValue(property)
  })
  const kind = propertyRule(property)?.kind
  const computed = getComputedStyle(candidate.element)

  if (kind === 'scale' || kind === 'opacity' || kind === 'rotate') {
    const variables = new Map<string, string>()
    const fixed = values.every((value) => {
      const expression = value.replace(
        /var\(\s*(--[\w-]+)\s*,\s*([-+.\de%]+)\s*\)/gi,
        (_, name: string, fallback: string) => {
          const current = computed.getPropertyValue(name)
          variables.set(name, current)

          return current || fallback
        },
      )

      return /^(?:none|deg|grad|rad|turn|calc|[-+.\de%\s()*/])+$/i.test(expression)
    })

    if (fixed) {
      const inputs = [...variables]

      return inputs.length
        ? () => inputs.some(([name, value]) => computed.getPropertyValue(name) !== value)
        : undefined
    }
  }

  const axes =
    (property === 'translate' || property === 'transform') && translationAxes(property, values)

  if (!axes) {
    return () => true
  }

  if (!axes.length) {
    return undefined
  }

  const sizes = axes.map((axis) => boxSize(computed, axis))

  return () =>
    !usesBorderBox(computed) || axes.some((axis, index) => boxSize(computed, axis) !== sizes[index])
}

/**
 * A minimum size can hide a short excursion except near the instant a
 * preferred size crosses its maximum. Sample both unclamped values in
 * the receiver's CSS context, including per-keyframe easing and units.
 */
function addCrossings(
  times: Set<number>,
  axis: 'width' | 'height',
  size: ActiveTrack,
  maximum: ActiveTrack,
) {
  const { element } = size
  const minimum = 'min-' + axis

  // Reading width itself would already include min/max constraints. Project
  // its frames onto the matching minimum while reading the computed lengths.
  const probe = materializeEffect({ ...size, track: { ...size.track, property: minimum } }, element)
  const style = getComputedStyle(element)
  const clientSize = ({ width: 'clientWidth', height: 'clientHeight' } as const)[axis]

  const difference = (time: number) => {
    probe.currentTime = time
    maximum.animation.currentTime = time

    const preferred = style.getPropertyValue(minimum)
    const limit = style.getPropertyValue(maximum.track.property)
    let reference = 0

    if (preferred.includes('%') || limit.includes('%')) {
      // Absolute positioning uses the padding box of its containing block.
      const positioned = style.position === 'absolute' || style.position === 'fixed'
      const root = element.ownerDocument.documentElement
      const parent = (positioned ? element.offsetParent : element.parentElement) ?? root

      reference = positioned
        ? parent[clientSize]
        : boxSize(getComputedStyle(parent), axis, 'content-box')
    }

    // Intrinsic/unsupported sizes still participate in the ordinary native
    // probes, but cannot supply a numeric crossing.
    return (numeric(preferred, reference) ?? NaN) - (numeric(limit, reference) ?? NaN)
  }

  try {
    const boundaries = new Set<number>()

    for (const entry of [size, maximum]) {
      for (const frame of entry.track.keyframes) {
        boundaries.add(frame.offset * entry.durationMs)
      }
    }

    let start = 0
    let left = difference(start)

    for (const end of [...boundaries].toSorted((a, b) => a - b)) {
      const right = difference(end)

      if (left * right < 0) {
        // Locate the change of sign using actual browser interpolation.
        // Sixteen halvings narrow a one-second interval to under 0.016 ms.
        let lo = start
        let hi = end

        for (let i = 0; i < 16; i++) {
          const mid = (lo + hi) / 2

          if (difference(mid) * left > 0) {
            lo = mid
          } else {
            hi = mid
          }
        }

        times.add((lo + hi) / 2)
      }

      start = end
      left = right
    }
  } finally {
    probe.cancel()
    maximum.animation.currentTime = 0
  }
}

/** Milliseconds shared by all watched properties. Check each boundary
 * and interval once. Independent extrema and size crossings remain in the
 * schedule even when another track divides an interval. */
function probeTimes(prepared: readonly ActiveTrack[]) {
  const times = new Set<number>()
  const boundaries = new Set<number>()
  const sizes = new Map<
    HTMLElement,
    Map<string, { axis: 'width' | 'height'; entry: ActiveTrack }>
  >()

  for (const entry of prepared) {
    const property = entry.track.property

    if (property === 'width' || property === 'height') {
      getOrAdd(sizes, entry.element, () => new Map()).set(property, { axis: property, entry })
    }

    const { durationMs, progress } = entry
    const frames = entry.track.keyframes

    for (let i = 1; i < frames.length; i++) {
      const start = frames[i - 1]
      const offset = frames[i].offset
      const end = offset === 1 ? durationMs : waypointTime(entry, offset)

      boundaries.add(end)

      for (const fraction of turningPoints(start.easing)) {
        times.add(durationMs * (start.offset + fraction * (offset - start.offset)))
      }
    }

    // A scalar spring's native easing is piecewise linear. Its extrema
    // occur at sample boundaries, even without any authored waypoints.
    if (progress) {
      for (let i = 1; i < progress.length - 1; i++) {
        const { value, time } = progress[i]

        if ((value - progress[i - 1].value) * (progress[i + 1].value - value) < 0) {
          times.add(time * durationMs)
        }
      }
    }
  }

  for (const entry of prepared) {
    const property = entry.track.property

    if (property.startsWith('max-')) {
      const [axis] = propertyAddresses(entry.element, property.slice(4))
      const size = sizes.get(entry.element)?.get(axis)

      if (size) {
        addCrossings(times, size.axis, size.entry, entry)
      }
    }
  }

  // Different tracks can also constrain each other between their boundaries.
  let previous = 0

  for (const end of [...boundaries].toSorted((a, b) => a - b)) {
    times.add(end)
    times.add((previous + end) / 2)
    previous = end
  }

  return [...times].toSorted((a, b) => a - b)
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
    const pending = new Map<ActiveTrack, () => boolean>()

    for (const candidate of candidates) {
      const changed = contextCheck(candidate)

      if (!changed) {
        continue
      }

      if (this.stationary(candidate.element, candidate)) {
        pending.set(candidate, changed)
      } else {
        candidates.delete(candidate)
      }
    }

    if (!pending.size) {
      return
    }

    // Intrinsic sizing, sibling constraints and inherited styles can couple
    // receivers anywhere in the presentation. Seek only once per time.
    try {
      for (const time of probeTimes(prepared)) {
        for (const { animation } of prepared) {
          animation.currentTime = time
        }

        for (const [candidate, changed] of pending) {
          if (changed() && !this.stationary(candidate.element, candidate)) {
            candidates.delete(candidate)
            pending.delete(candidate)
          } else if (time >= candidate.durationMs) {
            // Later changes cannot affect a request that already finished.
            pending.delete(candidate)
          }
        }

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
