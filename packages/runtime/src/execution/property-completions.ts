import { splitCss } from '../motion/css-parts.ts'
import { materializeEffect } from './native-effect.ts'
import { getOrAdd } from '../evaluation/map.ts'
import { boxSize } from '../motion/box-size.ts'
import { components, numeric } from '../motion/computed-value.ts'
import type { ActiveTrack } from './browser-executor.ts'
import type { LayerResolution } from '../composition/layers.ts'
import type { ResolvedTrack } from '../composition/resolve.ts'
import { finishedProperty, finishedScope } from '../evaluation/events.ts'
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
      if (
        /^(?:none|(?:matrix|scale|rotate|skew)\w*\((?:deg|grad|rad|turn|[-+.\d,e%\s])+\))$/i.test(
          part,
        )
      ) {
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
 * Track scalar variables and defer unrecognized expressions to the browser.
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
  const computed = getComputedStyle(candidate.element)
  const variables = new Map<string, string>()
  const values = [first, last].map((value) => {
    // Only substitute simple fallbacks for dependency detection. Deeper
    // expressions stay on the native path, including nested variables.
    const expression = value.replace(
      /var\(\s*(--[\w-]+)\s*,((?:[^()]|\([^()]*\))*)\)/gi,
      (_, name: string, fallback: string) => {
        const current = computed.getPropertyValue(name)
        variables.set(name, current)

        return current || fallback
      },
    )

    style.removeProperty(property)
    style.setProperty(property, expression)

    return style.getPropertyValue(property) || value
  })

  const inputs = [...variables]
  const variablesChanged = () =>
    inputs.some(([name, value]) => computed.getPropertyValue(name) !== value)
  const fixed = inputs.length ? variablesChanged : undefined
  const kind = propertyRule(property)?.kind

  if (
    (kind === 'scale' || kind === 'opacity' || kind === 'rotate') &&
    values.every((value) => /^(?:none|deg|grad|rad|turn|calc|[-+.\de%\s()*/])+$/i.test(value))
  ) {
    return fixed
  }

  const axes =
    (property === 'translate' || property === 'transform') && translationAxes(property, values)

  if (!axes) {
    return () => true
  }

  if (!axes.length) {
    return fixed
  }

  // A switch from content-box to border-box changes the reference even
  // when the outer dimensions stay constant throughout playback.
  if (!usesBorderBox(computed)) {
    return () => true
  }

  // A pixel height alone does not fix the reference box. A width change
  // can reflow content against an intrinsic limit or alter percentage padding.
  const sizes = axes.map((axis) => boxSize(computed, axis))

  return () =>
    variablesChanged() ||
    !usesBorderBox(computed) ||
    axes.some((axis, index) => boxSize(computed, axis) !== sizes[index])
}

function percentageBasis(
  element: HTMLElement,
  style: CSSStyleDeclaration,
  axis: 'width' | 'height',
) {
  const root = element.ownerDocument.documentElement

  let parent = element.parentElement

  while (parent && getComputedStyle(parent).display === 'contents') {
    parent = parent.parentElement
  }

  if (style.position === 'absolute' || style.position === 'fixed' || !parent) {
    const containingBlock = element.offsetParent ?? root
    const clientSize = ({ width: 'clientWidth', height: 'clientHeight' } as const)[axis]

    return containingBlock[clientSize]
  }

  return boxSize(getComputedStyle(parent), axis, 'content-box')
}

type ProbeTrack = ActiveTrack & { readonly elapsed?: number }

function seek(group: readonly ProbeTrack[], time: number) {
  for (const { animation, elapsed = 0 } of group) {
    animation.currentTime = time + elapsed
  }
}

/**
 * A minimum size can hide a short excursion except near the instant a
 * preferred size crosses its maximum. Sample both unclamped values in
 * the receiver's CSS context, including per-keyframe easing and units.
 */
function addCrossings(
  times: Set<number>,
  axis: 'width' | 'height',
  size: ProbeTrack,
  prepared: readonly ProbeTrack[],
  boundaries: readonly number[],
  linear: boolean,
) {
  const { element } = size
  const minimum = 'min-' + axis

  // Reading width itself would already include min/max constraints. Project
  // its frames onto the matching minimum while reading the computed lengths.
  const probe = materializeEffect({ ...size, track: { ...size.track, property: minimum } }, element)
  const style = getComputedStyle(element)

  const difference = (time: number) => {
    probe.currentTime = time + (size.elapsed ?? 0)

    // Percentage limits can depend on another active effect, even when
    // the limit itself is static. Read both sides at the same instant.
    seek(prepared, time)

    const preferred = style.getPropertyValue(minimum)
    const limit = style.getPropertyValue('max-' + axis)
    const reference =
      preferred.includes('%') || limit.includes('%') ? percentageBasis(element, style, axis) : 0

    // Intrinsic/unsupported sizes still participate in the ordinary native
    // probes, but cannot supply a numeric crossing.
    return (numeric(preferred, reference) ?? NaN) - (numeric(limit, reference) ?? NaN)
  }

  function crossing(lo: number, hi: number, left: number, right: number) {
    if (linear) {
      // CSS may clamp a negative endpoint before we read it. Verify the
      // linear estimate against native interpolation before trusting it.
      const estimate = lo + ((hi - lo) * left) / (left - right)

      if (difference(estimate) === 0) {
        return estimate
      }
    }

    // Sixteen halvings narrow a one-second interval to under 0.016 ms.
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2

      if (difference(mid) * left > 0) {
        lo = mid
      } else {
        hi = mid
      }
    }

    return (lo + hi) / 2
  }

  try {
    let start = 0
    let left = difference(start)

    for (const end of boundaries) {
      const right = difference(end)

      if (left * right < 0) {
        times.add(crossing(start, end, left, right))
      }

      start = end
      left = right
    }
  } finally {
    probe.cancel()
  }
}

// A scalar spring's native easing is piecewise linear. Its extrema
// occur at sample boundaries, even without authored waypoints.
function springExtrema(progress: TrackPlan['progress']) {
  const extrema: number[] = []

  if (progress) {
    for (let i = 1; i < progress.length - 1; i++) {
      const { value, time } = progress[i]

      if ((value - progress[i - 1].value) * (progress[i + 1].value - value) < 0) {
        extrema.push(time)
      }
    }
  }

  return extrema
}

/** Milliseconds shared by all watched properties. Check each boundary
 * and interval once. Independent extrema and size crossings remain in the
 * schedule even when another track divides an interval. */
function probeTimes(prepared: readonly ProbeTrack[]) {
  const times = new Set<number>()
  const boundaries = new Set<number>()

  for (const entry of prepared) {
    const { durationMs, progress } = entry
    const frames = entry.track.keyframes
    const delay = -(entry.elapsed ?? 0)
    let previous = 0

    for (let i = 1; i < frames.length; i++) {
      const start = frames[i - 1]
      const offset = frames[i].offset
      const end = Math.max(0, delay + (offset === 1 ? durationMs : waypointTime(entry, offset)))

      boundaries.add(end)
      times.add((previous + end) / 2)
      previous = end

      for (const fraction of turningPoints(start.easing)) {
        times.add(delay + durationMs * (start.offset + fraction * (offset - start.offset)))
      }
    }

    for (const fraction of springExtrema(progress)) {
      times.add(delay + fraction * durationMs)
    }
  }

  // Different tracks can also constrain each other between their boundaries.
  let previous = 0

  for (const end of [...boundaries].toSorted((a, b) => a - b)) {
    times.add(end)
    times.add((previous + end) / 2)
    previous = end
  }

  return [...times].filter((time) => time > 0).toSorted((a, b) => a - b)
}

/** A constant cap cannot introduce another extremum between two size
 * samples. For an unanimated cap, track its used value during the shared
 * layout reads so only a moving limit needs its own crossing search. */
function sizeConstraints(prepared: readonly ProbeTrack[]) {
  const limits = new Map<HTMLElement, Map<string, ProbeTrack>>()

  for (const entry of prepared) {
    const {
      element,
      track: { property },
    } = entry

    if (property.startsWith('max-')) {
      const [axis] = propertyAddresses(element, property.slice(4))

      getOrAdd(limits, element, () => new Map()).set(axis, entry)
    }
  }

  const moving: {
    entry: ProbeTrack
    axis: 'width' | 'height'
    maximum?: ProbeTrack
  }[] = []
  const observations = new Set<() => void>()

  for (const entry of prepared) {
    const axis = entry.track.property

    if (axis !== 'width' && axis !== 'height') {
      continue
    }

    const maximum = limits.get(entry.element)?.get(axis)

    if (maximum) {
      moving.push({ entry, axis, maximum })

      continue
    }

    const { element } = entry
    const style = getComputedStyle(element)
    const property = 'max-' + axis

    if (style.getPropertyValue(property) === 'none') {
      continue
    }

    const read = () => {
      const limit = style.getPropertyValue(property)

      return numeric(limit, limit.includes('%') ? percentageBasis(element, style, axis) : 0)
    }
    const initial = read()

    const observe = () => {
      if (read() !== initial) {
        moving.push({ entry, axis })
        observations.delete(observe)
      }
    }

    observations.add(observe)
  }

  return {
    moving,
    observe() {
      for (const observe of observations) {
        observe()
      }
    },
  }
}

// Resolved CSSOM sizes lose the distinction between fit-content and a
// fixed length. Without Typed OM only trust explicit inline sizes.
function specifiedSize(element: HTMLElement, axis: 'width' | 'height') {
  return element.computedStyleMap?.().get(axis)?.toString() ?? element.style[axis]
}

function fixedBasis(parent: HTMLElement, axis: 'width' | 'height') {
  // Intrinsic limits can override even an explicit pixel size. Stretching
  // blocks also inherit any dependence on content from their ancestors.
  for (let block: HTMLElement | null = parent; block; block = block.parentElement) {
    const style = getComputedStyle(block)
    const size = specifiedSize(block, axis)

    if (
      (style.display !== 'block' && !(block === parent && style.display === 'flex')) ||
      style.cssFloat !== 'none' ||
      style.position === 'absolute' ||
      style.position === 'fixed' ||
      /content|stretch|anchor/.test(
        style.getPropertyValue('min-' + axis) + style.getPropertyValue('max-' + axis),
      )
    ) {
      return false
    }

    if (size.endsWith('px')) {
      return true
    }

    if (axis !== 'width' || (size !== 'auto' && !size.endsWith('%'))) {
      return false
    }
  }

  return true
}

/**
 * Split block siblings and fixed-height flex items that neither grow nor shrink.
 * A local width may still change the element's height, so always run the
 * native comparison there. Keep intrinsic containers and shared layouts
 * together so that a change on one receiver can affect another.
 */
function independentBlocks(prepared: readonly ProbeTrack[]) {
  const parent = prepared[0].element.parentElement

  if (!parent || !fixedBasis(parent, 'width')) {
    return undefined
  }

  const groups = new Map<HTMLElement, ProbeTrack[]>()

  for (const entry of prepared) {
    if (entry.element.parentElement !== parent) {
      return undefined
    }

    getOrAdd(groups, entry.element, () => []).push(entry)
  }

  if (groups.size < 2) {
    return undefined
  }

  const flex = getComputedStyle(parent).display === 'flex'

  for (const [element, group] of groups) {
    const style = getComputedStyle(element)

    if (
      style.display !== 'block' ||
      style.cssFloat !== 'none' ||
      style.position === 'absolute' ||
      style.position === 'fixed' ||
      (flex &&
        // A zero flex factor can change indirectly through a CSS variable.
        // Only split tracks that leave flex participation unchanged.
        (group.some(
          ({ track }) => !/^(width|max-width|translate|transform|opacity)$/.test(track.property),
        ) ||
          style.flexGrow !== '0' ||
          style.flexShrink !== '0' ||
          !specifiedSize(element, 'height').endsWith('px'))) ||
      !group.some(({ track }) => track.property === 'width')
    ) {
      return undefined
    }
  }

  return groups
}

/** Find additional instants to check, in milliseconds of the watched playback. */
function crossingTimes(
  prepared: readonly ProbeTrack[],
  intervals: readonly number[],
  constraints: ReturnType<typeof sizeConstraints>['moving'],
  until: number,
) {
  const times = new Set<number>()
  const parent = prepared[0].element.parentElement
  const siblings = prepared.every(({ element }) => element.parentElement === parent)

  for (const { entry, axis, maximum } of constraints) {
    // With a fixed parent size the two percentage expressions share a
    // constant basis even if sibling layout (e.g. flex) couples their used
    // sizes. Only the final verification needs to seek the entire group.
    const fixed = siblings && parent && fixedBasis(parent, axis)
    const length = fixed ? /^(?:px|calc|[-+.\de%\s()*/])+$/i : /^(?:px|calc|[-+.\de\s()*/])+$/i

    if (
      maximum &&
      [entry, maximum].every(({ frames }) => frames.every(({ value }) => length.test(value)))
    ) {
      const pair = [entry, maximum]
      const linear = pair.every(
        ({ frames, easing, durationMs, elapsed }) =>
          !elapsed &&
          easing === 'linear' &&
          frames.length === 2 &&
          frames[0].easing === 'linear' &&
          durationMs === entry.durationMs,
      )
      const end = Math.min(until, Math.max(entry.durationMs, maximum.durationMs))
      const boundaries = linear ? [end] : [...probeTimes(pair).filter((time) => time < end), end]

      addCrossings(times, axis, entry, [maximum], boundaries, linear)
    } else {
      addCrossings(
        times,
        axis,
        entry,
        prepared,
        intervals.filter((time) => time <= until),
        false,
      )
    }
  }

  return times
}

/**
 * One generation per observed property, owned by a single Motion instance.
 * Generation identity stays valid through queued delivery, until cancellation
 * or replacement. Motions without handlers do no completion bookkeeping.
 */
export class PropertyCompletions {
  readonly #requests = new Map<string, Request>()
  readonly #watched = new Set<string>()
  readonly #scopes = new Map<string, CompletionScope>()

  static forDefinition(definition: Definition) {
    const tracker = new PropertyCompletions()

    for (const layer of definition.layers) {
      for (const handler of [...(layer.transitions ?? []), ...(layer.occurrences ?? [])]) {
        const event = handler.event
        if (!event) {
          continue
        }

        const scope = finishedScope(event)
        if (scope && event.kind === 'reference') {
          const state = event.path[2]
          const declarations = [layer, ...(layer.states ?? [])].filter(
            (item) => !state || (item !== layer && item.name === state),
          )
          const keys = new Set(
            declarations.flatMap((item) =>
              item.targets.flatMap((target) =>
                target.properties.map((property) => layerPropertyKey(target.name, property.name)),
              ),
            ),
          )

          tracker.#scopes.set(scope, new CompletionScope(scope, layer.name, state, keys))
          continue
        }

        const key = finishedProperty(event)

        if (key) {
          tracker.#watched.add(key)
        }
      }
    }

    return tracker.#watched.size || tracker.#scopes.size ? tracker : undefined
  }

  cancel() {
    this.#requests.clear()
    for (const scope of this.#scopes.values()) {
      scope.cancel()
    }
  }

  #observes(key: string, owner: string | undefined, state: string | undefined) {
    return this.#watched.has(key) || this.#matching(key, owner, state).length > 0
  }

  #matching(key: string, owner: string | undefined, state: string | undefined) {
    return [...this.#scopes.values()].filter((scope) => scope.matches(key, owner, state))
  }

  /** Entering a new state can request exactly the previous timing and endpoint. */
  retargets(from: LayerResolution, to: LayerResolution, forced: ReadonlySet<string>) {
    const result = new Set(forced)

    for (const target of to.presentation.targets) {
      for (const property of target.properties) {
        const key = layerPropertyKey(target.name, property.name)

        if (
          !this.#observes(key, property.owner, to.states.get(property.owner)) ||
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
    if (
      !this.#observes(address(plan), plan.track.owner, plan.track.ownerState) ||
      plan.track.keyframes.length !== 2
    ) {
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

    function read() {
      return propertyRule(property)
        ? decodeProperty(element, property)?.values
        : [getComputedStyle(element).getPropertyValue(property)]
    }

    function endpoint(value: string) {
      return probeDestination(element, property, value, read)
    }

    const origin = endpoint(first)
    const destination = endpoint(last)

    const matches = (sample: ReturnType<typeof read>) =>
      !!origin && origin.every((value, index) => value === sample?.[index])

    if (!matches(destination)) {
      return false
    }

    // A min/max constraint can conceal both endpoints while an overshoot
    // still moves the property itself. Read its actual interpolation.
    const extrema = [...turningPoints(plan.frames[0].easing), ...springExtrema(plan.progress)]

    if (!extrema.length) {
      return true
    }

    const probe = materializeEffect(plan, element)
    try {
      return extrema.every((fraction) => {
        probe.currentTime = fraction * plan.durationMs
        return matches(read())
      })
    } finally {
      probe.cancel()
    }
  }

  /** Recheck coincident endpoints with the prepared group paused at zero. */
  checkIntermediateFrames(
    prepared: readonly ActiveTrack[],
    candidates: Set<ActiveTrack>,
    retained: readonly ActiveTrack[],
  ) {
    const pending = new Map<ActiveTrack, () => boolean>()

    for (const candidate of candidates) {
      const check = contextCheck(candidate)

      if (check) {
        pending.set(candidate, check)
      }
    }

    if (!pending.size) {
      return
    }

    // Intrinsic sizing, sibling constraints and inherited styles can couple
    // receivers anywhere in the presentation. Seek only once per time.
    const sample = (time: number, group: readonly ActiveTrack[]) => {
      seek(group, time)

      for (const candidate of group) {
        if (
          time <= candidate.durationMs &&
          pending.get(candidate)?.() &&
          !this.stationary(candidate.element, candidate)
        ) {
          candidates.delete(candidate)
          pending.delete(candidate)
        }
      }
    }

    const deadline = (group: readonly ActiveTrack[]) =>
      group.reduce(
        (last, entry) => (pending.has(entry) ? Math.max(last, entry.durationMs) : last),
        0,
      )

    // Probe copies from the live playheads. Seeking the original animations
    // could settle their finished promises or change their playback clocks.
    const timeline: ProbeTrack[] = [...prepared]
    try {
      for (const entry of retained) {
        const animation = materializeEffect(entry, entry.element)
        timeline.push({ ...entry, animation, elapsed: Number(entry.animation.currentTime) })
      }

      const groups = independentBlocks(timeline)

      for (const group of groups?.values() ?? [timeline]) {
        const intervals = probeTimes(group)
        const constraints = sizeConstraints(group)

        for (const time of intervals) {
          if (time > deadline(group)) {
            break
          }

          sample(time, group)
          constraints.observe()
        }

        const until = deadline(group)

        if (until && constraints.moving.length) {
          for (const time of crossingTimes(group, intervals, constraints.moving, until)) {
            sample(time, group)
          }
        }
      }
    } finally {
      for (const { animation } of timeline.slice(prepared.length)) {
        animation.cancel()
      }

      for (const { animation } of prepared) {
        animation.currentTime = 0
      }
    }
  }

  /** Commit only after successful native effect installation and final style writes. */
  accept(
    previous: LayerResolution,
    next: LayerResolution,
    changes: readonly ReceiverPresentationChange[],
    cancel: readonly EffectId[],
    instant: ReadonlyMap<string, ResolvedTrack>,
    environment: ExecutionEnvironment,
  ) {
    const requested = new Map<string, Request>()
    const cancelled = new Set(cancel)

    const immediate = new Set<CompletionScope>()

    for (const scope of this.#scopes.values()) {
      scope.update(previous, next, cancel)
    }

    for (const [key, track] of instant) {
      for (const scope of this.#matching(key, track.owner, track.ownerState)) {
        immediate.add(scope)
      }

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
        for (const scope of this.#matching(key, plan.track.owner, plan.track.ownerState)) {
          scope.add(plan.id)
        }

        if (!this.#watched.has(key)) {
          continue
        }

        const effects = requested.get(key) ?? new Set()
        requested.set(key, effects)

        effects.add(plan.id)
      }
    }

    // Presence can notify synchronously. Publish the entire generation
    // before a handler can replace another property in this batch.
    for (const [key, effects] of requested) {
      this.#requests.set(key, effects)
    }

    const completed = [...immediate].map((scope) => scope.complete())

    for (const [key, effects] of requested) {
      if (!effects.size) {
        this.#notify(key, effects, environment)
      }
    }

    for (const notify of completed) {
      notify?.(environment)
    }
  }

  interrupt(entry: TrackPlan) {
    for (const scope of this.#scopes.values()) {
      scope.remove(entry.id)
    }
  }

  finish(entry: TrackPlan, environment: ExecutionEnvironment) {
    const completed = [...this.#scopes.values()].map((scope) =>
      scope.remove(entry.id) ? scope.complete() : undefined,
    )
    const key = address(entry)
    const effects = this.#requests.get(key)

    if (effects?.delete(entry.id) && !effects.size) {
      this.#notify(key, effects, environment)
    }

    for (const notify of completed) {
      notify?.(environment)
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

/** A completed batch belongs to the subscription. Removing a settled
 * declaration on state exit must not cancel the enclosing layer's event.
 * Only leaving the scope or starting a new batch supersedes delivery. */
class CompletionScope {
  // A shorthand may lose just one component. Keep waiting for each
  // surviving physical effect even when the property event is cancelled.
  readonly #members = new Set<EffectId>()
  #generation?: object

  readonly #event: string
  readonly #layer: string
  readonly #state: string | undefined
  readonly #keys: ReadonlySet<string>

  constructor(event: string, layer: string, state: string | undefined, keys: ReadonlySet<string>) {
    this.#event = event
    this.#layer = layer
    this.#state = state
    this.#keys = keys
  }

  matches(key: string, owner: string | undefined, state: string | undefined) {
    return this.#layer === owner && (!this.#state || this.#state === state) && this.#keys.has(key)
  }

  update(previous: LayerResolution, next: LayerResolution, cancelled: readonly EffectId[]) {
    for (const id of cancelled) {
      this.remove(id)
    }

    if (
      this.#state
        ? next.states.get(this.#layer) !== this.#state ||
          (previous.reentered !== next.reentered && next.reentered?.has(this.#layer))
        : !(next.states.has(this.#layer) || next.composition.layers[this.#layer])
    ) {
      this.cancel()
    }
  }

  cancel() {
    this.#members.clear()
    this.#generation = undefined
  }

  remove(id: EffectId) {
    return this.#members.delete(id)
  }

  add(id: EffectId) {
    this.#members.add(id)
    this.#generation = undefined
  }

  complete() {
    if (this.#members.size) {
      return undefined
    }

    const generation = {}
    this.#generation = generation

    return (environment: ExecutionEnvironment) => {
      environment.notify({
        time: performance.now(),
        snapshots: new Map(),
        event: this.#event,
        isCurrent: () => {
          if (this.#generation !== generation) {
            return false
          }

          this.cancel()
          return true
        },
      })
    }
  }
}
