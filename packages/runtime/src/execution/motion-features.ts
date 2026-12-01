import type { LayerResolution, LayerSelectionInput } from '../composition/layers.ts'
import type {
  AppFeature,
  Feature,
  FeatureScope,
  LivePresentationInput,
  MotionFeature,
} from './feature.ts'
import { orderedResolution } from './presentation-planner.ts'

/** Capabilities selected for one Motion, including inactive declarations. */
export type MotionFeatures = readonly Feature[]

/** Dependencies are installed once per Motion, before features that use them. */
export function resolveFeatures(features: MotionFeatures): MotionFeatures {
  const seen = new Set<string>()
  const resolved: Feature[] = []

  const register = (feature: Feature) => {
    if (seen.has(feature.id)) return

    seen.add(feature.id)

    for (const dependency of feature.requires ?? []) register(dependency)

    resolved.push(feature)
  }

  for (const feature of features) register(feature)

  return resolved
}

export function featureScope(features: MotionFeatures): FeatureScope {
  const scope: FeatureScope = { constants: {}, functions: {}, reactive: {} }

  for (const feature of features) {
    const names = feature.scope?.()

    Object.assign(scope.constants, names?.constants)
    Object.assign(scope.functions, names?.functions)
    Object.assign(scope.reactive, names?.reactive)
  }

  return scope
}

export function deriveLayers(features: MotionFeatures) {
  const hooks = features.flatMap((feature) => feature.derive ?? [])

  return (input: LayerSelectionInput) => {
    const result: Partial<Pick<LayerResolution, 'layout'>> = {}

    for (const derive of hooks) Object.assign(result, derive(input))

    return result
  }
}

/** Resolves ordered presentation through the installed live or candidate hooks. */
export function presentationResolver<T extends LivePresentationInput>(
  features: readonly ((input: T) => LayerResolution)[],
) {
  return (input: T) => {
    let resolution = orderedResolution(input.resolution, input.definition)

    for (const resolve of features) resolution = resolve({ ...input, resolution })

    return resolution
  }
}

/** Builds per-Motion feature state and hands only browser hooks to the executor. */
export function installMotionFeatures(
  browser: import('./browser-executor.ts').BrowserExecutor,
  features: MotionFeatures,
  setupApp: (feature: Feature) => AppFeature | undefined,
) {
  const selected = resolveFeatures(features)
  const hooks: MotionFeature[] = []
  browser.installHooks(hooks, selected.find((feature) => feature.playback)?.playback)

  // The executor can release acquired hooks if a later setup fails.
  for (const feature of selected) {
    const hook = setupApp(feature)?.setupMotion?.({ browser })

    if (hook) hooks.push(hook)
  }

  return hooks
}
