import {
  definitionRecords,
  type LayerTable,
  type LetTable,
  type TargetRows,
  type DefinitionTable,
} from './compiled-layers.ts'
import { resolveDeclarationCascade, type LayerSelection } from './layer-cascade.ts'
import { isCssProperty, type Declaration, type Definition } from '../model/definition.ts'
import { prepareLetBindingNodes } from '../evaluation/let-bindings.ts'
import { collectDefinitionFacts } from '../model/targets.ts'

/** Index the same serialized IR tree that the playback loader will traverse. */
export function definitionRecordAddresses(
  definitions: readonly Definition[],
): ReadonlyMap<object, number> {
  return new Map(definitionRecords(definitions).map((record, index) => [record, index]))
}

/** Plans data-only sources using addresses from these definitions in serialization order. */
export function prepareLayerProgram(
  definitions: readonly Definition[],
  records = definitionRecordAddresses(definitions),
) {
  const orders = new Map<Declaration, number>()

  for (const definition of definitions) {
    for (const layer of definition.layers) {
      for (const scope of [layer, ...(layer.states ?? [])]) {
        for (const target of scope.targets) {
          for (const property of target.properties) {
            orders.set(property, orders.size)
          }
        }
      }
    }
  }

  const groups = (
    selected: LayerSelection,
    choose: (declaration: Declaration) => declaration is Declaration,
    include?: (declaration: Declaration) => boolean,
  ): readonly TargetRows[] =>
    resolveDeclarationCascade(
      choose,
      [selected],
      (source) => source.property,
      (source) => source.declaration,
      include,
    ).map(({ name, properties }) => [
      name,
      properties.map(({ value, timing }) => [
        records.get(value)!,
        timing ? records.get(timing)! : -1,
        orders.get(value)!,
      ]),
    ])

  const table: LayerTable[] = []
  const lets: LetTable[] = []
  const facts: DefinitionTable[] = []

  for (const definition of definitions) {
    const { names, required, projected, controllers } = collectDefinitionFacts(definition)
    facts.push([
      records.get(definition)!,
      names,
      required,
      projected,
      controllers.map(({ target, property }) => [target, records.get(property)!]),
    ])
    if (definition.letBindings?.length) {
      lets.push([
        records.get(definition)!,
        prepareLetBindingNodes(definition.letBindings).map(({ definition: binding }) =>
          records.get(binding)!,
        ),
      ])
    }
    for (const layer of definition.layers) {
      for (const state of layer.states?.length ? layer.states : [undefined]) {
        const selected = { layer, state }
        const css = groups(selected, isCssProperty)
        const fallback = groups(
          selected,
          isCssProperty,
          (property) => !isCssProperty(property) || property.value.kind !== 'binding',
        )
        const layout = groups(
          selected,
          (declaration): declaration is Declaration => !isCssProperty(declaration),
        )
        table.push([
          records.get(state ?? layer)!,
          css,
          JSON.stringify(css) === JSON.stringify(fallback) ? null : fallback,
          layout,
        ])
      }
    }
  }

  return [table, lets, facts] as const
}
