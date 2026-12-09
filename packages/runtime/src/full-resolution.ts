import {
  resolveComposition as composition,
  resolveLayers as layers,
  resolveLayerTracks as tracks,
} from './composition/layers.ts'
import {
  deriveLayout,
  resolveLayoutConfigurations as persistentLayout,
} from './features/layout/layout-resolution.ts'
import { renderFrame as frame, type VariableValues } from './evaluation/expression.ts'
import { withBuiltins } from './evaluation/interpreter.ts'
import { evaluationScope } from './evaluation/scope.ts'
import { standardFeatureScope } from './standard-features.ts'

/** Supplies the standard built-ins when values have no existing Motion scope. */
export function builtinValues(values: VariableValues): VariableValues {
  return evaluationScope(values) ? values : withBuiltins(values, standardFeatureScope)
}

/** Evaluates a frame's CSS value and easing with the standard evaluation scope. */
export function renderFrame(...[source, values]: Parameters<typeof frame>) {
  return frame(source, builtinValues(values))
}

/** Resolves standalone compositions with the full standard evaluation environment. */
export function resolveComposition(
  ...[definition, values, selected, from, transitions]: Parameters<typeof composition>
) {
  return composition(definition, builtinValues(values), selected, from, transitions, deriveLayout)
}

/** Applies live selection and layout to caller-supplied values. */
export function resolveLayers(
  ...[definition, values, previous, advance, event]: Parameters<typeof layers>
) {
  return layers(definition, builtinValues(values), previous, advance, event, (input) =>
    deriveLayout({ ...input, prepared: false }),
  )
}

/** Resolves directional tracks for a standalone composition. */
export function resolveLayerTracks(
  ...[previous, next, values, ...options]: Parameters<typeof tracks>
) {
  return tracks(previous, next, builtinValues(values), ...options)
}

/** Resolves persistent layout for standalone callers with the standard evaluation environment. */
export function resolveLayoutConfigurations(
  ...[definition, values, selected, transitions]: Parameters<typeof persistentLayout>
) {
  return persistentLayout(definition, builtinValues(values), selected, transitions)
}
