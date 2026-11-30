export { PresenceOperation } from './features/presence/presence-operation.ts'
export type { PresenceResult } from './execution/presence-contracts.ts'
export type { PreviewOperation, RuntimeInspection } from './execution/inspection-contracts.ts'
export type { RuntimeDiagnostic } from './execution/execution-contracts.ts'

// Definition IR and validation are shared by compiler, integration and editor.
export { decodeBundle } from './model/definition.ts'
export type {
  Timing,
  Frame,
  Expression,
  CssValue,
  Declaration,
  Target,
  Layer,
  Transition,
  Definition,
} from './model/definition.ts'
export { isRecord, isArrayOf, isDefinition } from './model/validation.ts'
export { ROOT_TARGET } from './model/targets.ts'
export type { RenderedFrame, RenderedState } from './model/presentation.ts'

// Deliberate calculation entry points for compiler presence and editor timelines/provenance.
export {
  hasLifecycle,
  lifecycleTransitions,
  resolveLifecycleTracks,
} from './execution/lifecycle.ts'
export { layerTargets, compositionTransitions } from './composition/layers.ts'
export type { Composition, CompositionTransition, LayerResolution } from './composition/layers.ts'
export {
  compositionLayerSelection,
  targetTiming,
  resolveLayerCascade,
  transitionPropertySources,
} from './composition/layer-cascade.ts'
export type { PropertySource, TimingSource } from './composition/layer-cascade.ts'
export { renderFrame, resolveComposition, resolveLayerTracks } from './full-resolution.ts'
export { sampleSpring } from './features/spring/spring.ts'

export type { LayoutAxes } from './model/layout.ts'
