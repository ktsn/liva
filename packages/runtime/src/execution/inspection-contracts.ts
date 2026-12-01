import type { Composition, CompositionTransition, LayerResolution } from '../composition/layers.ts'
import type { Definition, Transition } from '../model/definition.ts'

/**
 * Controls one paused preview. Seeking uses elapsed milliseconds, clamps negatives
 * to zero, ignores non-finite values and supports moving backwards. Ending restores
 * the accepted application presentation and external CSS. Both operations become
 * no-ops after termination, supersession, rebinding or disposal. Browser failures
 * propagate to the caller.
 */
export interface PreviewOperation {
  seek(milliseconds: number): void
  end(): void
}

/** Resolves and previews explicit compositions without advancing live Motion state. */
export interface RuntimeInspection {
  /** Resolves an enter or leave transition against the supplied ordinary composition. */
  inspectLifecycle(
    phase: 'enter' | 'leave',
    composition: Composition,
    definition?: Definition,
  ): { presentation: LayerResolution['presentation']; transition: Transition | undefined }

  /** Resolves the selected layers and transitions. Invalid candidates are reported and rethrown. */
  inspectComposition(
    composition: Composition,
    from?: Composition,
    transitions?: readonly CompositionTransition[],
    definition?: Definition,
  ): LayerResolution

  /** Starts a paused preview on mounted receivers, superseding the prior preview. */
  previewComposition(
    from: Composition,
    to: Composition,
    transitions?: readonly CompositionTransition[],
    definition?: Definition,
    phase?: 'enter' | 'leave',
  ): PreviewOperation

  /** Previews an enter or leave transition without participating in host removal. */
  previewLifecycle(
    phase: 'enter' | 'leave',
    composition?: Composition,
    definition?: Definition,
  ): PreviewOperation
}
