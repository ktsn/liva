import { releaseResources } from '../evaluation/resource-cleanup.ts'
import type { MotionHooks } from './feature.ts'
import type {
  LayerLayoutResolution,
  LayerResolution,
  LayerSelectionInput,
} from '../composition/layers.ts'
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
    if (seen.has(feature.id)) {
      return
    }

    seen.add(feature.id)

    for (const dependency of feature.requires ?? []) {
      register(dependency)
    }

    resolved.push(feature)
  }

  for (const feature of features) {
    register(feature)
  }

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
    const result: LayerLayoutResolution = {}

    for (const derive of hooks) {
      Object.assign(result, derive(input))
    }

    return result
  }
}

/** Resolves ordered presentation through the installed live or candidate hooks. */
export function presentationResolver<T extends LivePresentationInput>(
  features: readonly ((input: T) => LayerResolution)[],
) {
  return (input: T) => {
    let resolution = orderedResolution(input.resolution, input.definition)

    for (const resolve of features) {
      resolution = resolve({ ...input, resolution })
    }

    return resolution
  }
}

/** Preserves ordered overlapping hooks for manually assembled integrations. */
function combineExternalHooks(hooks: readonly MotionHooks[]): MotionHooks {
  const release = (action: (hook: MotionHooks) => void) =>
    releaseResources(hooks.map((hook) => () => action(hook)))

  return {
    configure: (definition, values) =>
      hooks.forEach((hook) => hook.configure?.(definition, values)),
    validateUpdate: (input) => hooks.flatMap((hook) => hook.validateUpdate?.(input) ?? []),
    preparePresentation: (time) => hooks.forEach((hook) => hook.preparePresentation?.(time)),
    releaseBindings: (time) => release((hook) => hook.releaseBindings?.(time)),
    onPresentationContextChanged: () => release((hook) => hook.onPresentationContextChanged?.()),
    dispose: () => release((hook) => hook.dispose?.()),
    releaseGeometry: () => release((hook) => hook.releaseGeometry?.()),
    optionalTargets: (definition) =>
      new Set(hooks.flatMap((hook) => [...(hook.optionalTargets?.(definition) ?? [])])),
    allowsIncompleteBindings: (definition) =>
      hooks.some((hook) => hook.allowsIncompleteBindings?.(definition)),
    retainedBindings: () => hooks.flatMap((hook) => hook.retainedBindings?.() ?? []),
    hasRetainedPresentation: () => hooks.some((hook) => hook.hasRetainedPresentation?.()),
    ownsStyle: (element, property) => hooks.some((hook) => hook.ownsStyle?.(element, property)),
    planPresentation: (input) => {
      const contributions = hooks.flatMap((hook) => hook.planPresentation?.(input) ?? [])
      return {
        layers: contributions.flatMap(({ layers }) => layers),
        accept: () => {
          for (const contribution of contributions) {
            contribution.accept?.()
          }
        },
      }
    },
    effectOwner: (receiver, property) => {
      for (const hook of hooks) {
        const owner = hook.effectOwner?.(receiver, property)

        if (owner) {
          return owner
        }
      }
      return undefined
    },
    cancelTransientEffects: (reason) => release((hook) => hook.cancelTransientEffects?.(reason)),
    onInitialize: () => hooks.forEach((hook) => hook.onInitialize?.()),
    onResolutionAccepted: () => hooks.forEach((hook) => hook.onResolutionAccepted?.()),
    beforeStyleCommit: () => hooks.forEach((hook) => hook.beforeStyleCommit?.()),
    afterEffectsStarted: (effects) => hooks.forEach((hook) => hook.afterEffectsStarted?.(effects)),
    beforeStyleWrite: (element, property) =>
      hooks.forEach((hook) => hook.beforeStyleWrite?.(element, property)),
    aroundStyleWrite: (element, property, write) => {
      let action = write
      for (const hook of hooks.toReversed()) {
        const around = hook.aroundStyleWrite

        if (!around) {
          continue
        }

        const next = action
        action = () => around(element, property, next)
      }
      action()
    },
    beforeStyleRestore: (elements) => {
      const restorations = hooks.flatMap((hook) => hook.beforeStyleRestore?.(elements) ?? [])
      return () => releaseResources(restorations.toReversed())
    },
  }
}

/** Builds per-Motion feature state and hands only browser hooks to the executor. */
export function installMotionFeatures(
  browser: import('./browser-executor.ts').BrowserExecutor,
  features: MotionFeatures,
  setupApp: (feature: Feature) => AppFeature | undefined,
) {
  return installPreparedMotionFeatures(
    browser,
    resolveFeatures(features),
    setupApp,
    combineExternalHooks,
  )
}

export function installPreparedMotionFeatures(
  browser: import('./browser-executor.ts').BrowserExecutor,
  selected: MotionFeatures,
  setupApp: (feature: Feature) => AppFeature | undefined,
  combine?: typeof combineExternalHooks,
) {
  const hooks: MotionFeature[] = []
  browser.installHooks(
    combine?.(hooks) ?? {},
    selected.find((feature) => feature.playback)?.playback,
  )

  // The executor can release acquired hooks if a later setup fails.
  for (const feature of selected) {
    const hook = setupApp(feature)?.setupMotion?.({ browser })

    if (hook) {
      hooks.push(hook)

      if (!combine) {
        browser.addLiveHooks(hook)
      }
    }
  }

  return hooks
}
