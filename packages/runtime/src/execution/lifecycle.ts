import { evaluateLocals } from '../evaluation/let-bindings.ts'
import type { Definition, Timing, Transition } from '../model/definition.ts'
import type { RenderedState, RenderedFrame } from '../model/presentation.ts'
import {
  renderFrame,
  renderTransition,
  renderTransitionTrack,
  renderTiming,
  type VariableValues,
} from '../evaluation/expression.ts'
import { evaluationScope } from '../evaluation/scope.ts'
import type { ResolvedTrack } from '../composition/resolve.ts'
import {
  targetTiming,
  timingProvider,
  transitionPropertySources,
} from '../composition/layer-cascade.ts'
import { normalizeFrames } from '../composition/resolve.ts'

export function lifecycleTransitions(
  definition: Definition,
  phase: 'enter' | 'leave',
): readonly Transition[] {
  const transition = definition[phase]

  return transition ? [transition] : []
}

export function hasLifecycle(definition: Definition): boolean {
  return !!(definition.enter || definition.leave)
}

/** Select and render only the lifecycle that is starting, leaving inactive expressions unevaluated. */
export function captureLifecycleDefinition(
  definition: Definition,
  phase: 'enter' | 'leave',
  values: VariableValues,
): Transition | undefined {
  const transition = definition[phase]

  if (!transition) {
    return undefined
  }

  evaluateLocals(values, transition.letBindings, true)

  return renderTransition(transition, values)
}

/**
 * Resolves a captured transition, whose frame expressions have already become literals.
 * Undefined presentation means the target is absent; an empty value may use State CSS.
 */
export function resolveLifecycleTracks(
  phase: 'enter' | 'leave',
  transition: Transition | undefined,
  state: RenderedState,
  presentation: (target: string, property: string) => string | undefined,
): ResolvedTrack[] {
  const tracks: ResolvedTrack[] = []

  for (const target of transition?.targets ?? []) {
    for (const property of target.properties) {
      const displayed = presentation(target.name, property.name)

      if (displayed === undefined) {
        continue
      }

      const timing = transitionPropertySources(transition, target.name, property.name).timing
        ?.timing

      tracks.push(
        lifecycleTrack(
          phase,
          target.name,
          property.name,
          timing,
          displayed,
          state,
          property.keyframes?.map((frame) => renderFrame(frame, {})),
          true,
        ),
      )
    }
  }

  return tracks
}

/** Captures rendered frames once and defers receiving-element observation until validation. */
export function captureLifecycleTracks(
  phase: 'enter' | 'leave',
  transition: Transition | undefined,
  state: RenderedState,
  values: VariableValues,
  displayed: (target: string, property: string) => string | undefined,
): ResolvedTrack[] {
  if (!transition) {
    return []
  }

  const validate = evaluationScope(values) !== undefined
  const defaultTiming = renderTiming(transition, values)
  const prepared = transition.targets.flatMap((target) => {
    const targetDefault = renderTiming(target, values)
    return target.properties.map((property) => {
      const shared = targetTiming(target, property.name)
      const timing = renderTiming(timingProvider(property, shared), values)
      return {
        target: target.name,
        property: property.name,
        timing: timing ?? (shared ? targetDefault : undefined) ?? defaultTiming,
        frames: property.keyframes?.map((frame) => renderFrame(frame, values)),
      }
    })
  })

  return prepared.flatMap(({ target, property, timing, frames }) => {
    const start = displayed(target, property)
    return start === undefined
      ? []
      : [lifecycleTrack(phase, target, property, timing, start, state, frames, validate)]
  })
}

function lifecycleTrack(
  phase: 'enter' | 'leave',
  target: string,
  property: string,
  timing: Timing | undefined,
  displayed: string,
  state: RenderedState,
  explicit: readonly RenderedFrame[] | undefined,
  validate: boolean,
): ResolvedTrack {
  if (!timing) {
    throw new Error(`Missing lifecycle timing: ${target}.${property}`)
  }

  const baseline =
    state.targets
      .find((item) => item.name === target)
      ?.properties.find((item) => item.name === property)?.value ?? displayed
  const frames = normalizeFrames(
    phase === 'leave' ? displayed || baseline : baseline,
    baseline,
    explicit,
    timing,
    validate,
  )
  return {
    target,
    property,
    timing,
    keyframes: frames,
    implicitStart: phase === 'leave' && !explicit?.some((frame) => frame.offset === 0),
    destinationValue: phase === 'enter' ? baseline : frames.at(-1)!.value,
  }
}

/**
 * Evaluates one matching authored declaration, preserving a captured displayed start
 * when rebased. Without a matching declaration, retains the supplied captured track.
 * No values are sampled or changed; expression/timing errors propagate.
 */
export function evaluateLifecycleTrack(
  phase: 'enter' | 'leave',
  source: Transition | undefined,
  state: RenderedState,
  values: VariableValues,
  captured: ResolvedTrack,
  rebased = false,
): ResolvedTrack {
  const sources = transitionPropertySources(source, captured.target, captured.property)

  if (!source || !sources.target || !sources.property) {
    return captured
  }

  const evaluated = renderTransitionTrack(sources, source, values)
  const rendered = lifecycleTrack(
    phase,
    sources.target.name,
    sources.property.name,
    evaluated.timing,
    captured.keyframes[0].value,
    state,
    evaluated.keyframes,
    evaluationScope(values) !== undefined,
  )

  return rebased
    ? {
        ...rendered,
        keyframes: rendered.keyframes.map((frame, index) =>
          index === 0 ? { ...frame, value: captured.keyframes[0].value } : frame,
        ),
      }
    : rendered
}
