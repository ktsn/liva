import { isLayoutAxes } from './layout.ts'
import type {
  Definition,
  Declaration,
  Layer,
  MotionParameter,
  ParameterType,
  Expression,
  LetBinding,
  Frame,
  CssValue,
  PropertyValue,
  PropertyTransition,
  State,
  Target,
  Timing,
  Transition,
} from './definition.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isArrayOf<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(check)
}

function isTiming(value: unknown): value is Timing {
  if (!isRecord(value)) {
    return false
  }

  switch (value.kind) {
    case 'tween':
      return typeof value.durationMs === 'number' && typeof value.easing === 'string'
    case 'spring-duration':
      return typeof value.durationMs === 'number' && typeof value.bounce === 'number'
    case 'spring-physics':
      return (
        typeof value.stiffness === 'number' &&
        typeof value.damping === 'number' &&
        typeof value.mass === 'number'
      )
    default:
      return false
  }
}

function hasOnlyFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).every((name) => fields.includes(name))
}

function isCssValue(value: unknown): value is CssValue {
  if (!isRecord(value)) {
    return false
  }

  switch (value.kind) {
    case 'literal':
      return hasOnlyFields(value, ['kind', 'value']) && typeof value.value === 'string'
    case 'template':
      return (
        hasOnlyFields(value, ['kind', 'parts']) &&
        Array.isArray(value.parts) &&
        value.parts.every((part: unknown) => typeof part === 'string' || isExpression(part))
      )
    default:
      return false
  }
}

function isPropertyValue(value: unknown): value is PropertyValue {
  if (!isRecord(value)) {
    return false
  }

  switch (value.kind) {
    case 'literal':
    case 'template':
      return isCssValue(value)
    case 'binding':
      return hasOnlyFields(value, ['kind', 'expression']) && isExpression(value.expression)
    case 'keyframes':
      return (
        hasOnlyFields(value, ['kind', 'frames']) &&
        isArrayOf(value.frames, isFrame) &&
        value.frames.some((frame) => frame.offset === 1)
      )
    default:
      return false
  }
}

export function isFrame(value: unknown): value is Frame {
  return (
    isRecord(value) &&
    hasOnlyFields(value, ['offset', 'value', 'easing', 'easingExpression']) &&
    typeof value.offset === 'number' &&
    isCssValue(value.value) &&
    (value.easingExpression === undefined || isExpression(value.easingExpression)) &&
    (value.easing === undefined || typeof value.easing === 'string')
  )
}

function isPropertyTransition(value: unknown, layoutTiming = true): value is PropertyTransition {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    (value.name !== '$layout' ||
      (layoutTiming && hasOnlyFields(value, ['name', 'timing', 'timingExpression']))) &&
    (value.timingExpression === undefined || isExpression(value.timingExpression)) &&
    (value.timing === undefined || isTiming(value.timing)) &&
    (value.keyframes === undefined ||
      (value.name !== '$layout' && isArrayOf(value.keyframes, isFrame)))
  )
}

function hasTimingProperties(value: Record<string, unknown>): boolean {
  return (
    value.timingProperties === undefined ||
    (Array.isArray(value.timingProperties) &&
      value.timingProperties.every((name: unknown) => typeof name === 'string'))
  )
}

function isTransitionTarget(
  value: unknown,
  layoutTiming: boolean,
): value is Target<PropertyTransition> {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    hasTimingProperties(value) &&
    (value.timingExpression === undefined || isExpression(value.timingExpression)) &&
    isArrayOf(value.properties, (property): property is PropertyTransition =>
      isPropertyTransition(property, layoutTiming),
    )
  )
}

function isTransition(value: unknown, layoutTiming = true): value is Transition {
  return (
    isRecord(value) &&
    (value.letBindings === undefined || isArrayOf(value.letBindings, isLetBinding)) &&
    (value.timingExpression === undefined || isExpression(value.timingExpression)) &&
    (value.timing === undefined || isTiming(value.timing)) &&
    isArrayOf(value.targets, (target): target is Target<PropertyTransition> =>
      isTransitionTarget(target, layoutTiming),
    )
  )
}

function isExpression(value: unknown, depth = 0): value is Expression {
  if (!isRecord(value) || depth > 256) {
    return false
  }

  switch (value.kind) {
    case 'object':
    case 'call': {
      const entries = value.kind === 'object' ? value.properties : value.arguments

      return (
        (value.kind === 'object'
          ? hasOnlyFields(value, ['kind', 'properties'])
          : typeof value.function === 'string') &&
        Array.isArray(entries) &&
        entries.every(
          (entry: unknown) =>
            isRecord(entry) &&
            typeof entry.name === 'string' &&
            isExpression(entry.value, depth + 1),
        )
      )
    }
    case 'number':
      return typeof value.value === 'number' && Number.isFinite(value.value)
    case 'boolean':
      return typeof value.value === 'boolean'
    case 'string':
      return typeof value.value === 'string'
    case 'reference':
      return (
        Array.isArray(value.path) &&
        value.path.length > 0 &&
        value.path.every((part: unknown) => typeof part === 'string')
      )
    case 'unary':
      return (
        typeof value.operator === 'string' &&
        ['!', '+', '-'].includes(value.operator) &&
        isExpression(value.operand, depth + 1)
      )
    case 'binary':
      return (
        typeof value.operator === 'string' &&
        [
          '+',
          '-',
          '*',
          '/',
          '%',
          '<',
          '<=',
          '>',
          '>=',
          '==',
          '!=',
          '===',
          '!==',
          '&&',
          '||',
        ].includes(value.operator) &&
        isExpression(value.left, depth + 1) &&
        isExpression(value.right, depth + 1)
      )
    default:
      return false
  }
}

function isLetBinding(value: unknown): value is LetBinding {
  return isRecord(value) && typeof value.name === 'string' && isExpression(value.initializer)
}

function isStyleScope(value: unknown): value is State {
  return (
    isRecord(value) &&
    (value.letBindings === undefined || isArrayOf(value.letBindings, isLetBinding)) &&
    typeof value.name === 'string' &&
    (value.timingExpression === undefined || isExpression(value.timingExpression)) &&
    Array.isArray(value.targets) &&
    value.targets.every(
      (target: unknown) =>
        isRecord(target) &&
        typeof target.name === 'string' &&
        hasTimingProperties(target) &&
        (target.timingExpression === undefined || isExpression(target.timingExpression)) &&
        Array.isArray(target.properties) &&
        target.properties.every(isDeclaration),
    )
  )
}

function isDeclaration(value: unknown): value is Declaration {
  if (!isRecord(value)) {
    return false
  }

  const timing =
    (value.timing === undefined || isTiming(value.timing)) &&
    (value.timingExpression === undefined || isExpression(value.timingExpression))

  if (value.kind === 'layout') {
    return (
      hasOnlyFields(value, ['kind', 'name', 'axes', 'timing', 'timingExpression']) &&
      value.name === '$layout' &&
      isLayoutAxes(value.axes) &&
      timing
    )
  }

  return (
    hasOnlyFields(value, ['name', 'value', 'timing', 'timingExpression']) &&
    typeof value.name === 'string' &&
    !value.name.startsWith('$') &&
    isPropertyValue(value.value) &&
    timing
  )
}

function isLayer(value: unknown): value is Layer {
  return (
    isStyleScope(value) &&
    isRecord(value) &&
    (value.when === undefined || isExpression(value.when)) &&
    (value.states === undefined || isArrayOf(value.states, isStyleScope)) &&
    (value.initialState === undefined || typeof value.initialState === 'string') &&
    (value.occurrences === undefined ||
      (Array.isArray(value.occurrences) &&
        value.occurrences.every(
          (item: unknown) =>
            isRecord(item) &&
            typeof item.name === 'string' &&
            isExpression(item.event) &&
            (item.letBindings === undefined || isArrayOf(item.letBindings, isLetBinding)) &&
            (item.state === undefined || typeof item.state === 'string') &&
            (item.when === undefined || isExpression(item.when)),
        ))) &&
    (value.transitions === undefined ||
      (Array.isArray(value.transitions) &&
        value.transitions.every(
          (item: unknown) =>
            isRecord(item) &&
            (typeof item.from === 'string' ||
              (Array.isArray(item.from) &&
                item.from.length > 0 &&
                item.from.every((name: unknown) => typeof name === 'string' && name !== '*'))) &&
            typeof item.to === 'string' &&
            isExpression(item.when) &&
            (item.letBindings === undefined || isArrayOf(item.letBindings, isLetBinding)) &&
            (item.event === undefined || isExpression(item.event)) &&
            isTransition(item.transition),
        )))
  )
}

function isParameterType(value: unknown, depth: number): value is ParameterType {
  if (!isRecord(value)) {
    return value === 'number' || value === 'boolean' || value === 'string'
  }

  if (value.kind === 'objectType') {
    return (
      // Match the Liva syntax limit even for an empty innermost object.
      depth < 64 &&
      hasOnlyFields(value, ['kind', 'properties']) &&
      isParameterList(value.properties, depth + 1)
    )
  }

  return (
    value.kind === 'stringUnion' &&
    hasOnlyFields(value, ['kind', 'values']) &&
    isArrayOf(value.values, (member): member is string => typeof member === 'string') &&
    value.values.length > 0
  )
}

function isParameterList(value: unknown, depth: number): value is MotionParameter[] {
  const names = new Set<string>()

  return isArrayOf(value, (entry): entry is MotionParameter => {
    if (
      !isRecord(entry) ||
      !hasOnlyFields(entry, ['name', 'type']) ||
      typeof entry.name !== 'string' ||
      names.has(entry.name)
    ) {
      return false
    }

    names.add(entry.name)

    return isParameterType(entry.type, depth)
  })
}

export function isDefinition(value: unknown): value is Definition {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    isArrayOf(value.layers, isLayer) &&
    (value.parameters === undefined || isParameterList(value.parameters, 0)) &&
    (value.letBindings === undefined || isArrayOf(value.letBindings, isLetBinding)) &&
    (value.enter === undefined || isTransition(value.enter, false)) &&
    (value.leave === undefined || isTransition(value.leave, false)) &&
    (value.events === undefined ||
      (Array.isArray(value.events) &&
        value.events.every(
          (event: unknown) =>
            isRecord(event) && typeof event.name === 'string' && isExpression(event.when),
        )))
  )
}
