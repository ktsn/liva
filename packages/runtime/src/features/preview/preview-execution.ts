import type { PreviewOperation } from '../../execution/inspection-contracts.ts'
import type { LayerResolution } from '../../composition/layers.ts'
import {
  presentationWrites,
  type PresentationPlan,
  type ReceiverFacts,
  type StyleWrite,
  type TrackPlan,
} from '../../execution/presentation-planner.ts'
import type { BrowserExecutor } from '../../execution/browser-executor.ts'

export class PreviewExecution {
  readonly #host: Pick<
    BrowserExecutor,
    | 'releaseGeometry'
    | 'setPreviewMode'
    | 'presented'
    | 'presentationMode'
    | 'cancel'
    | 'restore'
    | 'propertyMotion'
    | 'dirtyProperties'
    | 'presentationContextChanged'
    | 'applyWrites'
    | 'environment'
    | 'active'
  >

  constructor(
    host: Pick<
      BrowserExecutor,
      | 'releaseGeometry'
      | 'setPreviewMode'
      | 'presented'
      | 'presentationMode'
      | 'cancel'
      | 'restore'
      | 'propertyMotion'
      | 'dirtyProperties'
      | 'presentationContextChanged'
      | 'applyWrites'
      | 'environment'
      | 'active'
    >,
  ) {
    this.#host = host
  }

  #previewRevision = 0

  beginPreview(writes: readonly StyleWrite[]) {
    this.#host.releaseGeometry()
    this.#previewRevision++

    this.#host.setPreviewMode(true)

    this.#host.presented.clear()
    this.#host.presentationMode = 'preparing-preview'
    this.#host.cancel(true, true)
    this.#host.restore()
    this.#host.propertyMotion.reset()
    this.#host.dirtyProperties.clear()
    this.#host.presentationMode = 'preparing-preview'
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

  endCompositionPreview(): void {
    if (this.#host.presentationMode === 'live') return

    this.abortPreview()
  }

  /** Issues a generation-scoped capability; continuing live leave effects are never scrubbed. */
  completePreview(): PreviewOperation {
    const revision = this.#previewRevision
    const effects = new Set(
      this.#host.active.filter((entry) => entry.preview).map((entry) => entry.id),
    )
    const current = () =>
      revision === this.#previewRevision && this.#host.presentationMode === 'preview'

    return Object.freeze({
      seek: (milliseconds: number) => {
        if (!current() || !Number.isFinite(milliseconds)) return

        for (const entry of this.#host.active) {
          if (entry.preview && effects.has(entry.id))
            entry.animation.currentTime = Math.max(0, milliseconds)
        }
      },
      end: () => {
        if (current()) this.endCompositionPreview()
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
