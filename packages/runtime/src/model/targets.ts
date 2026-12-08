import { isCssProperty } from './definition.ts'
import type { Declaration, Definition, Property, Expression, Target } from './definition.ts'

/** Serialized name of the built-in motion root target. */
export const ROOT_TARGET = 'self'

/** Resolve adapter bindings with the motion root reserved against named overrides. */
export function rootTargetBindings<T>(
  root: T,
  named: Iterable<readonly [string, T]>,
): (readonly [string, T])[] {
  // Preserve repeated names: lifecycle targets may bind multiple DOM elements,
  // and the instance validates duplicates when lifecycle support is absent.
  return [[ROOT_TARGET, root], ...[...named].filter(([name]) => name !== ROOT_TARGET)]
}

/** Every potential authored receiver, including targets with only layout declarations. */
export function declarationTargets(definition: Definition): readonly Target<Declaration>[] {
  return definition.layers.flatMap((layer) => [
    ...layer.targets,
    ...(layer.states ?? []).flatMap((state) => state.targets),
  ])
}

type ControllerDeclaration = {
  readonly target: string
  readonly property: Property & {
    readonly value: { readonly kind: 'binding'; readonly expression: Expression }
  }
}

export interface DefinitionFacts {
  readonly names: readonly string[]
  readonly required: readonly string[]
  readonly projected: readonly string[]
  readonly controllers: readonly ControllerDeclaration[]
}

const compiledFacts = new WeakMap<Definition, DefinitionFacts | null>()

export function collectDefinitionFacts(definition: Definition): DefinitionFacts {
  const names = new Set([ROOT_TARGET])
  const required = new Set<string>()
  const projected: string[] = []
  const controllers: ControllerDeclaration[] = []

  for (const { name, properties } of declarationTargets(definition)) {
    names.add(name)
    if (properties.length) required.add(name)
    if (properties.some((property) => !isCssProperty(property))) projected.push(name)
    for (const property of properties) {
      if (isCssProperty(property) && property.value.kind === 'binding')
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The check above narrows the CSS property and its nested binding value together.
        controllers.push({ target: name, property: property as ControllerDeclaration['property'] })
    }
  }

  return { names: [...names], required: [...required], projected, controllers }
}

export function hasDefinitionFacts(definition: Definition) {
  return !!compiledFacts.get(definition)
}

export function expectDefinitionFacts(definition: Definition) {
  compiledFacts.set(definition, null)
}

export function retainDefinitionFacts(definition: Definition, facts: DefinitionFacts) {
  compiledFacts.set(definition, facts)
}

export function definitionFacts(definition: Definition): DefinitionFacts {
  const facts = compiledFacts.get(definition)

  if (facts === null) throw new Error('Missing compiled Liva definition facts')

  return facts ?? collectDefinitionFacts(definition)
}

/** Target-valued names in Motion scope, including names declared in inactive states. */
export function definitionTargetNames(definition: Definition): ReadonlySet<string> {
  return new Set(definitionFacts(definition).names)
}
