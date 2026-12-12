import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { PreviewOperation } from '../../execution/inspection-contracts.ts'
import type { LayerResolution } from '../../composition/layers.ts'
import {
  planTrack,
  planTrackObservations,
  presentationWrites,
  trackTiming,
  type PresentationFacts,
  type PresentationPlan,
  type ReceiverFacts,
  type StyleWrite,
  type TrackPlan,
} from '../../execution/presentation-planner.ts'
import type {
  ActiveTrack,
  BrowserExecutor,
  PresentationSession,
} from '../../execution/browser-executor.ts'
import { isLayoutStyleProperty } from '../../layout/style-properties.ts'
import { trackLayoutStyleSource } from '../../layout/style-observation.ts'
import { holdControllerSnapshots } from './controller-preview.ts'

/** Owns the temporary presentation and its captured controller observations. */
export class PreviewExecution implements PresentationSession {
  readonly #host: BrowserExecutor
  #previewRevision = 0
  #snapshotReleases?: (() => void)[]
  mode: PresentationSession['mode'] = 'live'

  constructor(host: BrowserExecutor) {
    this.#host = host
  }

  releaseSnapshots() {
    const releases = this.#snapshotReleases
    this.#snapshotReleases = undefined

    if (releases) {
      releaseResources(releases)
    }
  }

  reset() {
    this.mode = 'live'
  }

  beginPreview(writes: readonly StyleWrite[]) {
    this.#host.releaseGeometry()
    this.#previewRevision++

    if (!this.#snapshotReleases) {
      this.#snapshotReleases = []

      for (const release of holdControllerSnapshots(this.#host.definition, this.#host.values)) {
        this.#snapshotReleases.push(release)
      }
    }

    this.#host.presented.clear()
    this.mode = 'preparing-preview'
    this.#host.cancel(true, true)
    this.#host.restore()
    this.#host.propertyMotion.reset()
    this.#host.dirtyProperties.clear()
    this.mode = 'preparing-preview'
    this.#host.presentationContextChanged()
    this.#host.applyWrites(writes)
  }

  /** Restores ordinary ownership from displayed CSS before accepting another input delta. */
  abortPreview() {
    this.#previewRevision++
    this.#host.cancel()
    this.#host.restore()
    this.#host.environment?.refreshOwnership()
    this.#host.environment?.reconcile()
  }

  end(): void {
    if (this.mode === 'live') {
      return
    }

    this.abortPreview()
  }

  apply(plan: PresentationPlan) {
    this.#host.applyPlan(plan, undefined, {
      startTransient: (effects) => {
        this.mode = 'preview'

        for (const effect of effects) {
          effect.animation.pause()
          effect.animation.currentTime = 0

          // A paused native clock still affects descendant layout reads on seek.
          if (isLayoutStyleProperty(effect.track.property)) {
            trackLayoutStyleSource(effect.element, effect.animation)
          }
        }
      },
    })
  }

  motionChanged(): boolean {
    if (this.mode === 'live') {
      return false
    }

    const plan = planPreviewMotionChange(this.#host.layerResolution, this.#host.presentationFacts())

    if (plan) {
      this.#host.applyPlan(plan)
    }

    return true
  }

  /** Retargets live effects underneath the paused preview without touching its styles. */
  retarget(effects: readonly ActiveTrack[]) {
    const candidates = effects.map((entry) => ({
      receiver: entry.receiver,
      source: {
        ...entry.track,
        sourceProperty: entry.sourceProperty,
        sourceDestination: entry.sourceDestination,
      },
      track: entry.track,
      declarations: [],
    }))
    const observations = planTrackObservations(
      candidates,
      this.#host.presentationFacts().active.filter((entry) => !entry.preview),
      true,
    )
    // Empty declarations guarantee that the planner accepts each retained track.
    const start = this.#host
      .observeTracks(observations.requests)
      .map((snapshot) =>
        planTrack(
          snapshot,
          trackTiming(snapshot.source, this.#host.playback),
          'both',
          this.#host.playback,
        )!,
      )

    this.#host.applyPlan(
      {
        resolution: this.#host.layerResolution,
        mode: 'live',
        cancel: effects.map((entry) => entry.id),
        restore: false,
        preserveLifecycle: true,
        writes: [],
        start,
      },
      undefined,
      {
        reuseHandles(prepared) {
          // Observations, plans, and prepared effects preserve the order of the input tracks.
          for (const [index, entry] of prepared.entries()) {
            const retained = effects[index].animation

            // The old native handle stays lower in the browser's composite order.
            const replacement = entry.animation
            retained.effect = replacement.effect
            retained.playbackRate = replacement.playbackRate
            replacement.cancel()
            entry.animation = retained
          }
        },
      },
    )
  }

  /** Issues a generation-scoped capability; continuing live leave effects are never scrubbed. */
  completePreview(): PreviewOperation {
    const revision = this.#previewRevision
    const effects = new Set(
      this.#host.active.filter((entry) => entry.preview).map((entry) => entry.id),
    )
    const current = () => revision === this.#previewRevision && this.mode === 'preview'

    return Object.freeze({
      seek: (milliseconds: number) => {
        if (!current() || !Number.isFinite(milliseconds)) {
          return
        }

        for (const entry of this.#host.active) {
          if (entry.preview && effects.has(entry.id)) {
            entry.animation.currentTime = Math.max(0, milliseconds)
          }
        }
      },
      end: () => {
        if (current()) {
          this.end()
        }
      },
    })
  }
}

/** Preview acceptance is isolated from application composition and always supports manual seeking. */
export function planPreviewPresentation(
  resolution: LayerResolution,
  receivers: readonly ReceiverFacts[],
  start: readonly TrackPlan[],
): PresentationPlan {
  return {
    resolution,
    mode: 'preview',
    cancel: [],
    restore: true,
    preserveLifecycle: false,
    writes: presentationWrites(resolution, receivers),
    start,
  }
}

/** Settles ordinary effects under reduced motion while preserving manual seeking. */
export function planPreviewMotionChange(
  resolution: LayerResolution,
  facts: PresentationFacts,
): PresentationPlan | undefined {
  if (!facts.reduced) {
    return undefined
  }

  const cancel = facts.active.filter((effect) => !effect.preview).map((effect) => effect.id)

  if (!cancel.length) {
    return undefined
  }

  return {
    resolution,
    mode: 'maintenance',
    cancel,
    restore: false,
    preserveLifecycle: true,
    writes: [],
    start: [],
    resetMotion: false,
  }
}
