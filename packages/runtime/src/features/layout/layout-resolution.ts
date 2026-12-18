import { selectedLayerProgram } from '../../composition/compiled-layers.ts'
import {
  compositionLayerSelection,
  resolveDeclarationCascade,
  transitionPropertySources,
  type DeclarationSource,
  type LayerSelection,
} from '../../composition/layer-cascade.ts'
import type { Composition, ResolvedTransition } from '../../composition/layers.ts'
import { renderTiming, type VariableValues } from '../../evaluation/expression.ts'
import {
  isCssProperty,
  type Declaration,
  type Definition,
  type Target,
} from '../../model/definition.ts'
import type {
  LayoutDeclaration,
  LayoutDeclarationSource,
  LayoutTimingSource,
  ResolvedLayoutConfiguration,
} from '../../model/layout.ts'

function isLayoutDeclaration(declaration: Declaration): declaration is LayoutDeclaration {
  return !isCssProperty(declaration)
}

function targetHasLayout(target: Target<Declaration>): boolean {
  return target.properties.some(isLayoutDeclaration)
}

function sourceIdentity(source: DeclarationSource<LayoutDeclaration>): LayoutDeclarationSource {
  return {
    layer: source.layer.name,
    state: source.state?.name,
    target: source.target.name,
    declaration: source.property,
  }
}

/**
 * Resolves layout at a geometry-change boundary from accepted inputs and selection.
 * This does not advance guards/state machines, read elements, or create CSS tracks.
 * Later declarations replace the entire selection; timing inherits independently.
 * Pass selected directional transitions only for the transaction that selected them;
 * the default resolves persistent declaration timing for unrelated geometry changes.
 * It never replays a previous state transition or changes state/event history.
 * Composition/transitions must be accepted selections from resolveLayers or
 * resolveComposition. Invalid timing expressions and unknown states throw.
 */
export function resolveLayoutConfigurations(
  definition: Definition,
  values: VariableValues,
  composition: Composition,
  transitions: ReadonlyMap<string, ResolvedTransition> = new Map(),
): readonly ResolvedLayoutConfiguration[] {
  return resolveSelectedLayout(
    [...compositionLayerSelection(definition, composition)],
    values,
    transitions,
  )
}

/** Adapts resolved layout settings to the layer selection hook. */
export const deriveLayout: import('../../composition/layers.ts').DeriveLayerResolution = ({
  selection,
  values,
  transitions,
  prepared,
}) => ({
  layout: resolveSelectedLayout(selection, values, transitions, prepared),
})

export function resolveSelectedLayout(
  selection: readonly LayerSelection[],
  values: VariableValues,
  transitions: ReadonlyMap<string, ResolvedTransition>,
  prepared = false,
): readonly ResolvedLayoutConfiguration[] {
  if (prepared) {
    const bindings = new Map<string, ResolvedLayoutConfiguration>()

    for (const { layer, state } of selection) {
      for (const [name, entries] of selectedLayerProgram(layer, state).layout) {
        for (const [property, provider] of entries) {
          // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The layout column of the generated program contains only layout declarations.
          const declaration = property as LayoutDeclaration
          const timing = renderTiming(provider, values)
          bindings.set(name, {
            target: name,
            axes: declaration.axes,
            timing: timing ?? bindings.get(name)?.timing,
            source: { layer: layer.name, state: state?.name, target: name, declaration },
            declarations: [],
            explicitTransform: false,
          })
        }
      }
    }

    for (const binding of bindings.values()) {
      const directional = transitions.get(binding.source.layer)?.transition
      const provider = transitionPropertySources(directional, binding.target, '$layout').timing

      if (provider) {
        bindings.set(binding.target, { ...binding, timing: renderTiming(provider, values) })
      }
    }

    return [...bindings.values()]
  }

  // Ordinary CSS-only updates need no layout ownership/provenance calculation.
  // Test declarations rather than enabled axes: an explicit none still has provenance.
  if (
    !selection.some(
      ({ layer, state }) =>
        layer.targets.some(targetHasLayout) || state?.targets.some(targetHasLayout),
    )
  ) {
    return []
  }

  const ownership = resolveDeclarationCascade(
    isCssProperty,
    selection,
    () => true,
    () => undefined,
  )
  const transformTargets = new Set(
    ownership
      .filter((target) => target.properties.some((property) => property.name === 'transform'))
      .map((target) => target.name),
  )
  const layouts = resolveDeclarationCascade(
    isLayoutDeclaration,
    selection,
    ({ property }) => property.axes,
    (source) => ({ timing: renderTiming(source.declaration, values), source }),
  )

  return layouts.flatMap((target) =>
    target.properties.map((property) => {
      const directional = transitions.get(property.source.layer.name)
      const override = transitionPropertySources(directional?.transition, target.name, '$layout')
      const provider = override.timing
      const timing = provider ? renderTiming(provider, values) : property.timing?.timing

      // Rendering may promote an inherited target timing to a property. Look
      // up the original provider for provenance, but keep the evaluated value.
      const original = directional?.declaration ?? directional
      const source = directional?.declaration
        ? transitionPropertySources(directional.declaration.transition, target.name, '$layout')
        : override
      const inherited = property.timing?.source
      const timingSource: LayoutTimingSource | undefined =
        provider && original
          ? {
              layer: property.source.layer.name,
              transition: property.source.layer.transitions?.indexOf(original),
              target: source.timing === original.transition ? undefined : source.target?.name,
              property: source.timing === source.property ? '$layout' : undefined,
            }
          : inherited
            ? {
                layer: inherited.layer.name,
                state: inherited.state?.name,
                target: inherited.target?.name,
                property: inherited.property?.name,
              }
            : undefined

      return {
        target: target.name,
        axes: property.value,
        timing,
        timingSource,
        source: sourceIdentity(property.source),
        declarations: property.declarations.map(sourceIdentity),
        explicitTransform: transformTargets.has(target.name),
      }
    }),
  )
}
