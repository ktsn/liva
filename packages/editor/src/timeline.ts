import * as address from './source-address.ts'
import {
  sampleSpring,
  resolveLayerTracks,
  type LayerResolution,
  type Definition,
  type Frame,
  type RenderedFrame,
  type Timing,
  type Transition,
  renderFrame,
  type RenderedState,
  resolveLifecycleTracks,
} from '@liva-ui/runtime'

export type LifecyclePhase = 'enter' | 'leave'

export interface TimelineTrack {
  fromValue?: string
  toValue?: string
  lifecycle?: LifecyclePhase
  target: string
  property: string
  path: string
  timing?: Timing
  duration: number
  diagnostic?: string
  frames: readonly RenderedFrame[]
  explicit: readonly RenderedFrame[]
}

export function compositionTimelineTracks(
  from: LayerResolution,
  to: LayerResolution,
): TimelineTrack[] {
  const tracks = resolveLayerTracks(
    from,
    to,
    {},
    (target, property) =>
      from.presentation.targets
        .find((item) => item.name === target)
        ?.properties.find((item) => item.name === property)?.value ?? '',
    () => {},
    () => true,
  )

  return to.presentation.targets.flatMap((target) =>
    target.properties.map((property) => {
      const track = tracks.find(
        (item) => item.target === target.name && item.property === property.name,
      )
      const initial =
        from.presentation.targets
          .find((item) => item.name === target.name)
          ?.properties.find((item) => item.name === property.name)?.value ?? ''
      const timing = track?.timing
      let duration = 0
      let diagnostic: string | undefined

      try {
        duration = timing
          ? timing.kind === 'tween'
            ? timing.durationMs
            : sampleSpring(timing).durationMs
          : 0
      } catch (error) {
        diagnostic = String(error)
      }
      const transitionFrames = to.transitions
        .get(property.owner)
        ?.transition.targets.find((item) => item.name === target.name)
        ?.properties.find((item) => item.name === property.name)?.keyframes
      const explicit =
        transitionFrames?.map((frame) => renderFrame(frame, {})) ?? property.keyframes ?? []

      return {
        target: target.name,
        property: property.name,
        path: `${target.name}/${property.name}`,
        timing,
        duration,
        diagnostic,
        fromValue: initial,
        toValue: property.value,
        frames: track?.keyframes ?? [
          { offset: 0, value: initial },
          { offset: 1, value: property.value },
        ],
        explicit,
      }
    }),
  )
}

export function compositionLifecycleTracks(
  name: string,
  phase: LifecyclePhase,
  presentation: RenderedState,
  transition: Transition | undefined,
): TimelineTrack[] {
  type Row = {
    target: string
    property: string
    value: string
    explicit?: readonly Frame[]
    track?: ReturnType<typeof resolveLifecycleTracks>[number]
  }

  // Preserve presentation order, then append properties found only in the lifecycle.
  const pairs = new Map<string, Row>()

  function rowFor(target: string, property: string): Row {
    const key = `${target}/${property}`
    let row = pairs.get(key)

    if (!row) {
      row = { target, property, value: '' }
      pairs.set(key, row)
    }

    return row
  }

  for (const target of presentation.targets) {
    for (const property of target.properties) {
      rowFor(target.name, property.name).value = property.value
    }
  }

  for (const target of transition?.targets ?? []) {
    for (const property of target.properties) {
      rowFor(target.name, property.name).explicit = property.keyframes
    }
  }

  const resolved = resolveLifecycleTracks(
    phase,
    transition,
    presentation,
    (target, property) => rowFor(target, property).value,
  )

  for (const track of resolved) {
    rowFor(track.target, track.property).track = track
  }

  return [...pairs.values()].map(({ target, property, value, explicit, track }) => {
    const timing = track?.timing
    const frames = track?.keyframes ?? [
      { offset: 0, value },
      { offset: 1, value },
    ]
    let duration = 0
    let diagnostic: string | undefined

    try {
      duration = timing
        ? timing.kind === 'spring-physics'
          ? sampleSpring(timing).durationMs
          : timing.durationMs
        : 0
    } catch (error) {
      diagnostic = String(error)
    }

    return {
      lifecycle: phase,
      target,
      property,
      path: address.property(address.target(address.lifecycle(name, phase), target), property),
      timing,
      duration,
      diagnostic,
      frames,
      explicit: explicit?.map((frame) => renderFrame(frame, {})) ?? [],
      fromValue: frames.find((frame) => frame.offset === 0)?.value,
      toValue: phase === 'enter' ? value : frames.find((frame) => frame.offset === 1)?.value,
    }
  })
}

export function timingText(timing: Timing): string {
  if (timing.kind === 'tween' && timing.durationMs === 0) {
    return 'Instant'
  }

  if (timing.kind === 'tween') {
    return `Tween: ${timing.durationMs} ms, ${timing.easing}`
  }

  if (timing.kind === 'spring-duration') {
    return `Spring: ${timing.durationMs} ms, bounce ${timing.bounce}`
  }

  return `Spring: stiffness ${timing.stiffness}, damping ${timing.damping}, mass ${timing.mass}`
}

/** Preserve compiler-owned expression trees while creating the local editor model. */
export function editableDefinition(definition: Definition): Definition {
  return structuredClone(definition)
}
