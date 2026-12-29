import type { PreviewOperation, RuntimeInspection } from '../../execution/inspection-contracts.ts'
import {
  resolveComposition,
  ownedTransition,
  layerTrackTemplates,
  completeLayerTrack,
  type Composition,
  type CompositionTransition,
  type DeriveLayerResolution,
  type LayerResolution,
} from '../../composition/layers.ts'
import { renderTransition, type VariableValues } from '../../evaluation/expression.ts'
import type { Definition } from '../../model/definition.ts'
import type { ResolvedTrack } from '../../composition/resolve.ts'
import type {
  InspectionExecutionPort,
  RuntimeDiagnostic,
} from '../../execution/execution-contracts.ts'
import { evaluateCandidate } from './candidate-evaluation.ts'
import type { ResolvedMotionRuntime } from '../../execution/motion-runtime.ts'
import type { MotionFeatures } from '../../execution/motion-features.ts'
import type { CandidatePresentationInput, Feature } from '../../execution/feature.ts'
import { planPreviewPresentation, PreviewExecution } from './preview-execution.ts'
import { observeReceiverDeclarations } from '../../execution/receiver-declarations.ts'
import { captureLifecycleDefinition, resolveLifecycleTracks } from '../../execution/lifecycle.ts'
import {
  planTrackObservations,
  planTrack,
  trackTiming,
  presentationWrites,
  layerPropertyKey,
  type PresentationFacts,
  type ReceiverAddresses,
  type TrackPlan,
} from '../../execution/presentation-planner.ts'

type PreviewPort = Pick<
  PreviewExecution,
  'beginPreview' | 'abortPreview' | 'apply' | 'completePreview'
>

interface PreviewCapabilities {
  readonly features: MotionFeatures
  readonly derive: DeriveLayerResolution
  readonly resolvePresentation: (input: CandidatePresentationInput) => LayerResolution
  readonly playback: Feature['playback']
}

/**
 * Evaluates isolated candidate definitions and coordinates inspection/paused previews.
 * The preview feature manages candidate calls and the temporary presentation session.
 * Inspection never accepts live inputs, advances state history, or emits events.
 */
export class PreviewInspection implements RuntimeInspection {
  readonly #runtime: ResolvedMotionRuntime
  readonly #execution: InspectionExecutionPort
  readonly #preview: PreviewPort
  readonly #report: (diagnostic: RuntimeDiagnostic) => void

  readonly #capabilities: PreviewCapabilities

  constructor(
    runtime: ResolvedMotionRuntime,
    execution: InspectionExecutionPort,
    report: (diagnostic: RuntimeDiagnostic) => void,
    capabilities: PreviewCapabilities,
    preview: PreviewPort,
  ) {
    this.#runtime = runtime
    this.#execution = execution
    this.#report = report
    this.#capabilities = capabilities
    this.#preview = preview
  }

  targetElement(target: string) {
    return new Map(this.#execution.representativeTargets()).get(target)
  }

  matchesReceivers(receivers: readonly { id: number; target: string; animated: boolean }[]) {
    const facts = this.#execution.presentationFacts()
    return (
      !this.#runtime.isDisposed &&
      !facts.suspended &&
      facts.receivers.length === receivers.length &&
      facts.receivers.every(
        ({ id, target }, index) =>
          id === receivers[index].id &&
          target === receivers[index].target &&
          // A v-show leave retains the binding even when an ancestor now hides it.
          (!receivers[index].animated ||
            this.#execution.receiver(id).element.checkVisibility({ visibilityProperty: true })),
      )
    )
  }

  #evaluateCandidate<T>(definition: Definition, transform: (values: VariableValues) => T) {
    return evaluateCandidate(
      this.#runtime,
      this.#capabilities.features,
      definition,
      transform,
      new Map(this.#execution.representativeTargets()),
    )
  }

  #resolveComposition(
    definition: Definition,
    values: VariableValues,
    composition: Composition,
    from?: Composition,
    transitions?: readonly CompositionTransition[],
  ) {
    return this.#capabilities.resolvePresentation({
      observeReceivers: (resolution, targets) => this.#observeReceivers(resolution, targets),
      definition,
      resolution: resolveComposition(
        definition,
        values,
        composition,
        from,
        transitions,
        this.#capabilities.derive,
      ),
      values,
      time: performance.now(),
    })
  }

  #observeReceivers(resolution: LayerResolution, targets: ReadonlySet<string>) {
    return observeReceiverDeclarations(this.#execution, resolution, targets)
  }

  /** Numeric/displayed observations are requested only after canonical ownership is known. */
  #planTracks(
    sources: readonly {
      readonly receiver: number
      readonly source: ResolvedTrack
      readonly declarations?: ReceiverAddresses['addresses']
    }[],
    facts: PresentationFacts,
    fill: TrackPlan['fill'],
    initial?: Parameters<RuntimeInspection['previewComposition']>[5],
  ) {
    const { playback } = this.#capabilities
    const timings = new Map(sources.map(({ source }) => [source, trackTiming(source, playback)]))
    const expanded = this.#execution.expandTracks(sources)
    // A shorthand can have a different displayed start on each physical component.
    // Resolve the recorded ordinal only within its logical target, after expansion.
    const candidates = initial
      ? expanded.flatMap((candidate) => {
          const { track, source, receiver } = candidate
          const start = initial.find(
            (item) =>
              item.target === track.target &&
              item.property === source.property &&
              item.component === track.property &&
              facts.receivers.filter((entry) => entry.target === item.target)[item.index]?.id ===
                receiver,
          )
          if (!start) {
            return []
          }
          const value = start.value
          if (value === undefined) {
            return [candidate]
          }
          return [
            {
              ...candidate,
              track: {
                ...track,
                keyframes: track.keyframes.map((frame, index) =>
                  index === 0 ? { ...frame, value } : frame,
                ),
              },
            },
          ]
        })
      : expanded
    if (initial && candidates.length !== initial.length) {
      throw new Error('The recorded properties are unavailable in this definition.')
    }
    const observations = planTrackObservations(candidates, facts.active, false)
    const snapshots = this.#execution.observeTracks(observations.requests)
    const start: TrackPlan[] = []

    for (const snapshot of snapshots) {
      // The executor preserves each request's source and ownership facts. All requests
      // passed the ownership filter, so these plans cannot be omitted; timings are cached above.
      start.push(planTrack(snapshot, timings.get(snapshot.source)!, fill, playback)!)
    }

    return { changed: observations.changed, start }
  }

  /** Captures lifecycle expressions against an explicit ordinary composition; candidate-only calls are released after validation. */
  inspectLifecycle(
    phase: 'enter' | 'leave',
    composition: Composition,
    definition = this.#runtime.definition,
  ) {
    return this.#evaluateCandidate(definition, (values) => ({
      presentation: this.#resolveComposition(definition, values, composition).presentation,
      transition: captureLifecycleDefinition(definition, phase, values),
    }))
  }

  /** Resolves explicit layer/state selections and selected transitions without advancing live guards/history. Reports and rethrows invalid candidates. */
  inspectComposition(
    composition: Composition,
    from?: Composition,
    transitions: readonly CompositionTransition[] = [],
    definition = this.#runtime.definition,
  ): LayerResolution {
    try {
      return this.#evaluateCandidate(definition, (values) => {
        const resolution = this.#resolveComposition(
          definition,
          values,
          composition,
          from,
          transitions,
        )

        return {
          ...resolution,
          transitions: new Map(
            [...resolution.transitions].flatMap(([name, transition]) => {
              const owned = ownedTransition(
                transition.transition,
                name,
                resolution.presentation.targets,
              )

              if (!owned) {
                return []
              }

              const rendered = renderTransition(owned, values)

              return [
                [
                  name,
                  {
                    ...transition,
                    transition: {
                      timing: rendered.timing,
                      targets: rendered.targets.map((target) => ({
                        name: target.name,
                        timingProperties: target.timingProperties,
                        timing: target.timing,
                        properties: target.properties.map((property) => ({
                          name: property.name,
                          timing: property.timing,
                          keyframes: property.keyframes?.map((frame) => ({
                            offset: frame.offset,
                            value: frame.value,
                            easing: frame.easing,
                          })),
                        })),
                      })),
                    },
                  },
                ] as const,
              ]
            }),
          ),
        }
      })
    } catch (error) {
      this.#report({ code: 'runtime.inspection', message: String(error), error })
      throw error
    }
  }

  /**
   * Prepares a paused preview of explicit compositions/candidate IR through the common
   * planner. Supersedes prior preview effects; the returned handle owns only this
   * preview. Preparation failure restores application presentation, reports its
   * original cause, and throws. Requires a mounted, valid receiver registration.
   */
  previewComposition(
    from: Composition,
    to: Composition,
    transitions: readonly CompositionTransition[] = [],
    definition = this.#runtime.definition,
    phase?: 'enter' | 'leave',
    initial?: Parameters<RuntimeInspection['previewComposition']>[5],
  ): PreviewOperation {
    if (this.#runtime.isDisposed || this.#execution.bindingFacts.suspended) {
      throw new Error('Composition preview requires a mounted layer instance')
    }

    const preview = this.#preview

    try {
      const candidate = this.#evaluateCandidate(definition, (values) => {
        const previous = this.#resolveComposition(definition, values, from)
        const next = this.#resolveComposition(definition, values, to, from, transitions)
        const lifecycle = phase ? captureLifecycleDefinition(definition, phase, values) : undefined

        return { values, previous, next, lifecycle }
      })
      const { values, previous, next, lifecycle } = candidate
      const facts = this.#execution.presentationFacts()
      preview.beginPreview(presentationWrites(previous, facts.receivers))

      const templates = new Map(
        facts.receivers.map((receiver) => {
          const targetResolution = {
            ...next,
            presentation: {
              ...next.presentation,
              targets: next.presentation.targets.filter(
                (target) => target.name === receiver.target,
              ),
            },
          }
          const tracks = phase
            ? []
            : [
                ...layerTrackTemplates(
                  previous,
                  targetResolution,
                  values,
                  (message) => this.#report({ code: 'runtime.endpoint', message }),
                  () => true,
                ),
              ]

          return [receiver.target, tracks] as const
        }),
      )
      const requests = facts.receivers.flatMap((receiver) => {
        const properties = phase
          ? (lifecycle?.targets
              .filter((target) => target.name === receiver.target)
              .flatMap((target) => target.properties.map((property) => property.name)) ?? [])
          : // Every logical target was assigned its templates above.
            templates
              .get(receiver.target)!
              .filter((track) => track.implicitStart)
              .map((track) => track.property)

        return properties.map((property) => ({ receiver: receiver.id, property }))
      })
      const displayed = new Map(
        this.#execution
          .observeDisplayed(requests)
          .map((value) => [layerPropertyKey(String(value.receiver), value.property), value.value]),
      )
      const sources = facts.receivers.flatMap((receiver) => {
        const read = (property: string) =>
          displayed.get(layerPropertyKey(String(receiver.id), property))
        const tracks = phase
          ? resolveLifecycleTracks(phase, lifecycle, next.presentation, (target, property) =>
              target === receiver.target ? read(property) : undefined,
            )
          : // Explicit starts need no displayed value; every implicit start was requested above.
            templates
              .get(receiver.target)!
              .map((template) =>
                completeLayerTrack(
                  template,
                  template.implicitStart ? read(template.property)! : '',
                ),
              )

        return tracks.map((source) => ({
          receiver: receiver.id,
          source: phase || initial ? { ...source, implicitStart: false } : source,
        }))
      })
      // Lifecycle declarations have their own ownership. Ordinary previews share the application cascade.
      const addresses = phase
        ? []
        : this.#observeReceivers(next, new Set(sources.map(({ source }) => source.target)))
      const tracks = this.#planTracks(
        sources.map((source) => ({
          ...source,
          declarations: addresses.find(
            (receiver) =>
              receiver.id === source.receiver && receiver.target === source.source.target,
          )?.addresses,
        })),
        facts,
        phase === 'leave' ? 'both' : 'backwards',
        initial,
      )
      preview.apply(planPreviewPresentation(next, facts.receivers, tracks.start))

      return preview.completePreview()
    } catch (cause) {
      try {
        preview.abortPreview()
      } catch (error) {
        this.#report({ code: 'runtime.preview-cleanup', message: String(error), error })
      }
      const error = new Error('Could not prepare composition preview', { cause })
      this.#report({ code: 'runtime.preview', message: error.message, error })

      throw error
    }
  }

  /** Previews enter/leave against an ordinary baseline without joining Vue presence completion or changing live state. */
  previewLifecycle(
    phase: 'enter' | 'leave',
    composition = this.#runtime.composition,
    definition = this.#runtime.definition,
  ): PreviewOperation {
    return this.previewComposition(composition, composition, [], definition, phase)
  }
}
