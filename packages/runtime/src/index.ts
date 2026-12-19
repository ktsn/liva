export { MotionRuntime, ResolvedMotionRuntime } from './execution/motion-runtime.ts'
export { BrowserExecutor } from './execution/browser-executor.ts'
export {
  installMotionFeatures,
  installPreparedMotionFeatures,
  resolveFeatures,
} from './execution/motion-features.ts'
export type { MotionFeatures } from './execution/motion-features.ts'
export type {
  AppFeature,
  Cleanup,
  Feature,
  FeatureAppContext,
  FeatureRoot,
  MotionFeature,
  MotionInputs,
} from './execution/feature.ts'
export { releaseResources } from './evaluation/resource-cleanup.ts'

export { PresenceEntry } from './features/presence/presence-entry.ts'
export { PresenceOperation } from './features/presence/presence-operation.ts'
export type { PresenceBindingEntry, PresenceResult } from './execution/presence-contracts.ts'
export type { PreviewOperation, RuntimeInspection } from './execution/inspection-contracts.ts'
export type { RuntimeDiagnostic } from './execution/execution-contracts.ts'

// Definition IR and validation are shared by compiler, integration and editor.
export { decodeBundle, loadGeneratedBundle } from './model/definition.ts'
export type {
  Timing,
  Frame,
  Expression,
  LetBinding,
  CssValue,
  Declaration,
  Target,
  Layer,
  Transition,
  GuardedTransition,
  Definition,
} from './model/definition.ts'
export { isRecord, isArrayOf, isDefinition } from './model/validation.ts'
export { rootTargetBindings, ROOT_TARGET } from './model/targets.ts'
export type { RenderedFrame, RenderedState } from './model/presentation.ts'

// Deliberate calculation entry points for compiler presence and editor timelines/provenance.
export {
  hasLifecycle,
  lifecycleTransitions,
  resolveLifecycleTracks,
} from './execution/lifecycle.ts'
export {
  layerTargets,
  compositionTransitions,
  matchesTransitionSource,
} from './composition/layers.ts'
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

export {
  definitionRecords,
  isExpressionRecord,
  type LayerTable,
  type LetTable,
  type TargetRows,
} from './composition/compiled-layers.ts'
export { type LayerSelection, resolveDeclarationCascade } from './composition/layer-cascade.ts'
export { isCssProperty } from './model/definition.ts'

export { parameterValues, prepareLetBindingNodes } from './evaluation/let-bindings.ts'

export {
  definitionRecordAddresses,
  prepareLayerProgram,
} from './composition/prepare-layer-program.ts'

export {
  evaluateScalar,
  finite,
  evaluateLocal,
  evaluateBuiltinReference,
  evaluatedArguments,
  evaluateReactive,
} from './evaluation/expression.ts'
