import {
  targetTiming,
  timingProvider,
  type TimingDeclaration,
} from '../composition/layer-cascade.ts'
import { timingValue, easingCss } from './timing-values.ts'
import type {
  CallExpression,
  Expression,
  Property,
  CssValue,
  Frame,
  Transition,
} from '../model/definition.ts'

import type { RenderedFrame, RenderedProperty } from '../model/presentation.ts'

import type { EvaluationBuiltins, RuntimeValue, Scalar } from './reactive-value.ts'

export type VariableValues = Readonly<Record<string, RuntimeValue>>

// Scopes carry their selected implementations without exposing them as Motion values.
const scopedBuiltins = new WeakMap<VariableValues, EvaluationBuiltins>()

export function withBuiltins(values: VariableValues, builtins: EvaluationBuiltins): VariableValues {
  scopedBuiltins.set(values, builtins)

  return values
}

export function withDefaultBuiltins(
  values: VariableValues,
  builtins: EvaluationBuiltins,
): VariableValues {
  return scopedBuiltins.has(values) ? values : withBuiltins(values, builtins)
}

type InvokeCall = (call: CallExpression, values: VariableValues) => RuntimeValue

const staticValues = new WeakMap<Expression, RuntimeValue>()

export function registerStaticValue(expression: Expression, value: RuntimeValue) {
  staticValues.set(expression, value)
}

export function evaluate(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): RuntimeValue {
  const known = staticValues.get(expression)
  if (known !== undefined) return known

  switch (expression.kind) {
    case 'number':
    case 'boolean':
    case 'string':
      return expression.value
    case 'reference': {
      const [name, ...members] = expression.path
      const constants = scopedBuiltins.get(values)?.constants
      let value: RuntimeValue | undefined = Object.hasOwn(values, name)
        ? values[name]
        : constants && Object.hasOwn(constants, name)
          ? constants[name]
          : undefined

      for (const member of members) {
        value =
          typeof value === 'object' && Object.hasOwn(value, member) ? value[member] : undefined
      }

      if (value !== undefined) return value

      throw new Error(`Unknown variable reference: ${expression.path.join('.')}`)
    }
    case 'call':
      if (Object.hasOwn(values, expression.function)) {
        throw new Error(`Value is not callable: ${expression.function}`)
      }

      const functions = scopedBuiltins.get(values)?.functions
      const implementation =
        functions && Object.hasOwn(functions, expression.function)
          ? functions[expression.function]
          : undefined

      if (implementation) {
        const args = Object.fromEntries(
          expression.arguments.map((argument) => [
            argument.name,
            evaluate(argument.value, values, invoke),
          ]),
        )

        return implementation(args)
      }

      if (!invoke) throw new Error('Function call requires a let initializer context')
      return invoke(expression, values)
    case 'unary': {
      const value = evaluateScalar(expression.operand, values, invoke)
      if (expression.operator === '!') return !value
      return finite(expression.operator === '-' ? -Number(value) : Number(value))
    }
    case 'binary': {
      const left = evaluateScalar(expression.left, values, invoke)
      if (expression.operator === '&&')
        return Boolean(left && evaluateScalar(expression.right, values, invoke))
      if (expression.operator === '||')
        return Boolean(left || evaluateScalar(expression.right, values, invoke))
      const right = evaluateScalar(expression.right, values, invoke)
      switch (expression.operator) {
        case '==':
        case '===':
          return left === right
        case '!=':
        case '!==':
          return left !== right
        case '<':
          return left < right
        case '<=':
          return left <= right
        case '>':
          return left > right
        case '>=':
          return left >= right
        case '+':
          return finite(Number(left) + Number(right))
        case '-':
          return finite(Number(left) - Number(right))
        case '*':
          return finite(Number(left) * Number(right))
        case '/':
          return finite(Number(left) / Number(right))
        case '%':
          return finite(Number(left) % Number(right))
        default:
          throw new Error(`Unsupported expression operator: ${expression.operator}`)
      }
    }
    /* v8 ignore next -- @preserve: Expression is a closed union validated at the IR boundary. */
    default:
      throw new Error('Unsupported expression kind')
  }
}

export function evaluateScalar(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): Scalar {
  const value = evaluate(expression, values, invoke)

  if (typeof value === 'object') throw new Error('Expression requires a scalar value')

  return value
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Expression result must be finite')
  return value
}

/** Renders literal CSS unchanged or interpolates scalar expressions in template order. */
export function renderValue(value: CssValue, values: VariableValues): string {
  return value.kind === 'literal'
    ? value.value
    : value.parts
        .map((part) => (typeof part === 'string' ? part : String(evaluateScalar(part, values))))
        .join('')
}

/**
 * Resolves a declaration into CSS presentation or a pending controller attachment.
 * A binding keeps its expression and an empty placeholder until its controller supplies CSS.
 * Throws if a style keyframe source is missing its required 100% destination.
 */
export function renderProperty(property: Property, values: VariableValues): RenderedProperty {
  const source = property.value

  if (source.kind === 'binding')
    return { name: property.name, value: '', binding: source.expression }

  if (source.kind === 'keyframes') {
    const keyframes = source.frames.map((frame) => renderFrame(frame, values))
    const destination = keyframes.find((frame) => frame.offset === 1)

    if (!destination) throw new Error('Style keyframes require a 100% destination')

    return { name: property.name, value: destination.value, keyframes }
  }

  return { name: property.name, value: renderValue(source, values) }
}

/** Evaluates an endpoint's CSS and easing against the same input snapshot. */
export function renderFrame(frame: Frame, values: VariableValues): RenderedFrame {
  return {
    offset: frame.offset,
    value: renderValue(frame.value, values),
    easing: frame.easingExpression
      ? easingCss(evaluate(frame.easingExpression, values))
      : frame.easing,
  }
}

export function renderTiming(source: TimingDeclaration | undefined, values: VariableValues) {
  if (!source?.timingExpression) return source?.timing
  return timingValue(evaluate(source.timingExpression, values))
}

/** Resolves just the values needed by the playback planner. */
export function renderTransitionTrack(
  sources: ReturnType<typeof import('../composition/layer-cascade.ts').transitionPropertySources>,
  transition: Transition,
  values: VariableValues,
) {
  const transitionTiming = renderTiming(transition, values)
  // Preserve evaluation of the target default, including excluded and overridden timing.
  renderTiming(sources.target, values)
  const timing =
    sources.timing && sources.timing !== transition
      ? renderTiming(sources.timing, values)
      : transitionTiming
  return {
    timing,
    directional: !!sources.property || !!timing,
    keyframes: sources.property?.keyframes?.map((frame) => renderFrame(frame, values)),
  }
}

export function renderTransition(transition: Transition, values: VariableValues): Transition {
  return {
    ...transition,
    timing: renderTiming(transition, values),
    targets: transition.targets.map((target) => ({
      ...target,
      timing: renderTiming(target, values),
      properties: target.properties.map((property) => {
        const provider = timingProvider<TimingDeclaration>(
          property,
          targetTiming(target, property.name),
        )

        return {
          ...property,
          timing: renderTiming(provider, values),
          keyframes: property.keyframes?.map((frame) => {
            const rendered = renderFrame(frame, values)

            // Keep captured transitions in IR form, with literals preventing later re-evaluation.
            return { ...rendered, value: { kind: 'literal' as const, value: rendered.value } }
          }),
        }
      }),
    })),
  }
}
