import type {
  CssValue,
  Declaration,
  Definition,
  Expression,
  Frame,
  LetBinding,
  Target,
  Timing,
  Transition,
} from '@liva-ui/runtime'
import {
  definitionTargetNames,
  hasLifecycle,
  standardFeatures,
  standardFeatureScope,
  type RuntimeValue,
} from '@liva-ui/runtime/internal'

const knownConstants = new Set(Object.keys(standardFeatureScope.constants))

/** A feature can own multiple qualified names such as math.abs and math.sqrt. */
function callOwners(kind: 'functions' | 'reactive') {
  const owners = new Map<string, string>()

  for (const feature of standardFeatures) {
    for (const name of Object.keys(feature.scope?.()[kind] ?? {})) {
      owners.set(name, feature.id)
    }
  }

  return owners
}

export const functionFeatures = callOwners('functions')
const reactiveFeatures = callOwners('reactive')

export interface Features {
  readonly constants: Set<string>
  readonly functions: Set<string>
  readonly reactive: Set<string>
  spring: boolean
  layout: boolean
  controllers: boolean
  presence: boolean
}

function selectedFeatureIds(facts: Features) {
  const ids = [
    ...facts.constants,
    ...[...facts.functions].filter((id) => id !== 'spring'),
    ...facts.reactive,
  ]

  if (facts.spring) {
    ids.push('spring')
  }

  if (facts.controllers) {
    ids.push('controller')
  }

  if (facts.layout) {
    ids.push('layout')
  }

  if (facts.presence) {
    ids.push('presence')
  }

  return ids
}

/** Emits the block's union of static imports and the selected features for each Motion. */
export function emitFeatures(
  definitions: readonly Definition[],
  folded?: ReadonlyMap<Expression, RuntimeValue>,
) {
  const imports = new Map<string, Set<string>>()
  const featureById = new Map(standardFeatures.map((feature) => [feature.id, feature]))

  const motions = definitions.map((definition) => {
    const facts = motionFeatures(definition, folded)
    const selected = new Map<string, string>()
    const seen = new Set<string>()
    function register(id: string, feature = featureById.get(id)) {
      if (seen.has(id)) {
        return
      }

      seen.add(id)

      if (folded) {
        for (const required of feature?.requires ?? []) {
          register(required.id, required)
        }
      }

      const file =
        feature?.module ?? id.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
      const name =
        id === 'spring' && folded && !facts.functions.has('spring')
          ? 'springPlaybackFeature'
          : `${id}Feature`
      const bindings = imports.get(file) ?? new Set<string>()
      bindings.add(name)
      imports.set(file, bindings)
      selected.set(id, name)
    }

    for (const id of selectedFeatureIds(facts)) {
      register(id)
    }

    const names = [...selected.values()]

    return `[${JSON.stringify(definition.name)}]: [${names.join(', ')}]`
  })

  return {
    imports: [...imports]
      .map(
        ([file, bindings]) =>
          `import { ${[...bindings].join(', ')} } from "liva:runtime/features/${file}";`,
      )
      .join('\n'),
    motions: `{ ${motions.join(', ')} }`,
  }
}

/** Collects capabilities for every reachable or inactive declaration of one validated Motion. */
export function motionFeatures(
  definition: Definition,
  folded?: ReadonlyMap<Expression, RuntimeValue>,
): Features {
  const features: Features = {
    constants: new Set(),
    functions: new Set(),
    reactive: new Set(),
    spring: false,
    layout: false,
    controllers: false,
    presence: hasLifecycle(definition),
  }

  const scope = new Set([
    ...definitionTargetNames(definition),
    ...(definition.parameters ?? []).map(({ name }) => name),
    ...(definition.letBindings ?? []).map(({ name }) => name),
  ])

  const expression = (node?: Expression) => {
    if (!node) {
      return
    }

    const constant = folded?.get(node)
    if (typeof constant === 'object') {
      if (constant.kind === 'spring-duration' || constant.kind === 'spring-physics') {
        features.spring = true
      }

      return
    }

    switch (node.kind) {
      case 'object':
        for (const property of node.properties) {
          expression(property.value)
        }

        break
      case 'reference': {
        const [name] = node.path

        if (!scope.has(name) && knownConstants.has(name)) {
          features.constants.add(name)
        }

        break
      }
      case 'call': {
        const name = node.function

        // The compiler rejects calls to parameters, targets and let values.
        const pure = functionFeatures.get(name)
        const reactive = reactiveFeatures.get(name)

        if (pure) {
          features.functions.add(pure)
        }

        if (reactive) {
          features.reactive.add(reactive)
        }

        if (name === 'spring') {
          features.spring = true
        }

        for (const argument of node.arguments) {
          expression(argument.value)
        }

        break
      }
      case 'binary':
        expression(node.left)
        expression(node.right)
        break
      case 'unary':
        expression(node.operand)
        break
    }
  }

  const timing = (provider: { timing?: Timing; timingExpression?: Expression }) => {
    if (provider.timing && provider.timing.kind !== 'tween') {
      features.spring = true
    }

    expression(provider.timingExpression)
  }

  const css = (value: CssValue) => {
    if (value.kind === 'template') {
      for (const part of value.parts) {
        if (typeof part !== 'string') {
          expression(part)
        }
      }
    }
  }

  const frame = (item: Frame) => {
    expression(item.easingExpression)
    css(item.value)
  }

  const bindings = (items?: readonly LetBinding[]) => {
    for (const binding of items ?? []) {
      expression(binding.initializer)
    }
  }

  const transition = (item?: Transition) => {
    if (!item) {
      return
    }

    bindings(item.letBindings)
    timing(item)

    for (const target of item.targets) {
      timing(target)

      for (const property of target.properties) {
        if (property.name === '$layout') {
          features.layout = true
        }

        timing(property)

        for (const value of property.keyframes ?? []) {
          frame(value)
        }
      }
    }
  }

  const declarations = (targets: readonly Target<Declaration>[]) => {
    for (const target of targets) {
      timing(target)

      for (const property of target.properties) {
        timing(property)

        if ('kind' in property) {
          features.layout = true
          continue
        }

        const value = property.value

        switch (value.kind) {
          case 'binding':
            features.controllers = true
            expression(value.expression)
            break
          case 'keyframes':
            for (const item of value.frames) {
              frame(item)
            }

            break
          default:
            css(value)
        }
      }
    }
  }

  bindings(definition.letBindings)

  for (const event of definition.events ?? []) {
    expression(event.when)
  }

  for (const layer of definition.layers) {
    bindings(layer.letBindings)
    timing(layer)
    expression(layer.when)
    declarations(layer.targets)

    for (const state of layer.states ?? []) {
      bindings(state.letBindings)
      timing(state)
      declarations(state.targets)
    }

    for (const occurrence of layer.occurrences ?? []) {
      bindings(occurrence.letBindings)
      expression(occurrence.event)
      expression(occurrence.when)
    }

    for (const guarded of layer.transitions ?? []) {
      bindings(guarded.letBindings)
      expression(guarded.event)
      expression(guarded.when)
      transition(guarded.transition)
    }
  }

  transition(definition.enter)
  transition(definition.leave)

  return features
}
