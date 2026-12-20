import { localProgram, type OrderedLetBinding } from '../../evaluation/let-bindings.ts'
import type { VariableValues } from '../../evaluation/scope.ts'
import type { Definition, Expression } from '../../model/definition.ts'
import { definitionFacts } from '../../model/targets.ts'

/** Include inactive layer and state aliases without instantiating local calls. */
function controllerLocalNodes(definition: Definition, values: VariableValues) {
  return definition.layers.flatMap((layer) =>
    [layer, ...(layer.states ?? [])].flatMap((scope) =>
      scope.letBindings?.length ? localProgram(values, scope.letBindings).nodes : [],
    ),
  )
}

/** Follow whole-value aliases in a cycle-checked graph. Preview also records
 * the receiver for each reference along the way to the originating controller.
 */
export function controllerOrigin(nodes: readonly OrderedLetBinding[]) {
  const aliases = new Map<string, Expression>()

  for (const {
    definition: { name, initializer },
  } of nodes) {
    if (initializer.kind === 'reference' && initializer.path.length === 1) {
      aliases.set(name, initializer)
    }
  }

  return (expression: Expression, visit?: (name: string) => void) => {
    while (expression.kind === 'reference' && expression.path.length === 1) {
      const [name] = expression.path
      visit?.(name)
      const next = aliases.get(name)

      if (!next) {
        break
      }

      expression = next
    }

    return expression
  }
}

/** Resolve through local aliases before binding the receiver. The original call
 * may already exist while the layer declaring the alias is still inactive.
 */
export function controllerDeclarations(definition: Definition, values: VariableValues) {
  const origin = controllerOrigin(controllerLocalNodes(definition, values))

  return definitionFacts(definition).controllers.map(({ target, property }) => ({
    target,
    property: property.name,
    expression: origin(property.value.expression),
  }))
}
