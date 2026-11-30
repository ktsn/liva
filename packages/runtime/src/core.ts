export { MotionRuntime } from './execution/motion-runtime.ts'
export { BrowserExecutor } from './execution/browser-executor.ts'
export { installMotionFeatures, resolveFeatures } from './execution/motion-features.ts'
export { PresenceEntry } from './features/presence/presence-entry.ts'
export type { PresenceBindingEntry } from './execution/presence-contracts.ts'
export type { MotionFeatures } from './execution/motion-features.ts'
export type {
  AppFeature,
  Cleanup,
  DomMutation,
  Feature,
  FeatureAppContext,
  FeatureRoot,
  MotionFeature,
  MotionInputs,
} from './execution/feature.ts'
export type { RuntimeDiagnostic } from './execution/execution-contracts.ts'
export { rootTargetBindings, ROOT_TARGET } from './model/targets.ts'
export { releaseResources } from './evaluation/resource-cleanup.ts'
export { decodeBundle } from './model/definition.ts'
export type { Definition } from './model/definition.ts'
