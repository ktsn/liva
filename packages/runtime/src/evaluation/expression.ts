import { compiledExpression } from '../composition/compiled-layers.ts'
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
  Timing,
} from '../model/definition.ts'

import type { RenderedFrame, RenderedProperty } from '../model/presentation.ts'

import type {
  EvaluationBuiltins,
  FunctionArguments,
  RuntimeValue,
  Scalar,
} from './reactive-value.ts'

export type VariableValues = Readonly<Record<string, RuntimeValue>>

// Scopes carry their selected implementations without exposing them as Motion values.
// oxlint-disable-next-line liva/no-module-mutable-state -- Expression evaluation recovers selected builtins by the identity of the variable values.
const scopedBuiltins = new WeakMap<VariableValues, EvaluationBuiltins>()

export function withBuiltins(values: VariableValues, builtins: EvaluationBuiltins): VariableValues {
  enableExternalInterpreter()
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
export type ExpressionEvaluator = (
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
) => RuntimeValue

// oxlint-disable-next-line liva/no-module-mutable-state -- Standalone evaluation enables an interpreter shared by every evaluator in this module.
let externalInterpreter: ExpressionEvaluator | undefined
// oxlint-disable-next-line liva/no-module-mutable-state -- The installed standalone interpreter supplies timing conversion for module callers.
let externalTiming: typeof timingValue | undefined
// oxlint-disable-next-line liva/no-module-mutable-state -- The installed standalone interpreter supplies easing conversion for module callers.
let externalEasing: typeof easingCss | undefined
// oxlint-disable-next-line liva/no-module-mutable-state -- The installed standalone interpreter attaches evaluation scopes for module callers.
let externalScope: typeof withBuiltins | undefined

export function enableExternalInterpreter() {
  if (!externalInterpreter) {
    setExternalInterpreter(interpretExpression, timingValue, easingCss, withBuiltins)
  }
}

export function setExternalInterpreter(
  interpreter: ExpressionEvaluator,
  timing: typeof timingValue,
  easing: typeof easingCss,
  scope: typeof withBuiltins,
) {
  externalInterpreter = interpreter
  externalTiming = timing
  externalEasing = easing
  externalScope = scope
}

export function attachEvaluationScope(values: VariableValues, builtins: EvaluationBuiltins) {
  return externalScope?.(values, builtins) ?? values
}

/** Runtime checks stay available for standalone JSON and direct source callers. */
export const needsExpressionValidation = () => externalInterpreter !== undefined

function evaluatedEasing(value: RuntimeValue) {
  return externalEasing
    ? externalEasing(value)
    : // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
      (value as { readonly css: string }).css
}

export function evaluate(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): RuntimeValue {
  const prepared = compiledExpression(expression)
  if (prepared !== undefined && typeof prepared !== 'function') return prepared

  const operation = prepared ?? externalInterpreter
  if (!operation) throw new Error('Missing generated Liva expression')
  return operation(expression, values, invoke)
}

export function interpretExpression(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): RuntimeValue {
  switch (expression.kind) {
    case 'number':
    case 'boolean':
    case 'string':
      return expression.value
    case 'reference':
      return evaluateReference(expression, values)
    case 'call':
      return evaluateCall(expression, values, invoke)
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

function referencePath(path: readonly string[], value: RuntimeValue | undefined) {
  for (let index = 1; index < path.length; index++) {
    const member = path[index]
    value = typeof value === 'object' && Object.hasOwn(value, member) ? value[member] : undefined
  }
  if (value !== undefined) return value
  throw new Error(`Unknown variable reference: ${path.join('.')}`)
}

export const evaluateReference: ExpressionEvaluator = (node, values) => {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const { path } = node as Extract<Expression, { kind: 'reference' }>
  const name = path[0]
  const constants = scopedBuiltins.get(values)?.constants
  return referencePath(
    path,
    Object.hasOwn(values, name)
      ? values[name]
      : constants && Object.hasOwn(constants, name)
        ? constants[name]
        : undefined,
  )
}

/** Generated references already know whether their root is local or imported. */
export const evaluateLocal: ExpressionEvaluator = (node, values) => {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const { path } = node as Extract<Expression, { kind: 'reference' }>
  const name = path[0]
  return referencePath(path, Object.hasOwn(values, name) ? values[name] : undefined)
}

export function evaluateBuiltinReference(node: Expression, value: RuntimeValue) {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  return referencePath((node as Extract<Expression, { kind: 'reference' }>).path, value)
}

/** Both the built-in call path and reactive invocation preserve authored argument order. */
export function evaluatedArguments(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): FunctionArguments {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const { arguments: args } = expression as CallExpression
  return Object.fromEntries(args.map(({ name, value }) => [name, evaluate(value, values, invoke)]))
}

export const evaluateReactive: ExpressionEvaluator = (node, values, invoke) => {
  if (!invoke) throw new Error('Function call requires a let initializer context')
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  return invoke(node as CallExpression, values)
}

export const evaluateCall: ExpressionEvaluator = (node, values, invoke) => {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const expression = node as CallExpression
  if (Object.hasOwn(values, expression.function))
    throw new Error(`Value is not callable: ${expression.function}`)
  const functions = scopedBuiltins.get(values)?.functions
  if (functions && Object.hasOwn(functions, expression.function))
    return functions[expression.function](evaluatedArguments(node, values, invoke))
  return evaluateReactive(node, values, invoke)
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

export function finite(value: number): number {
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
    const checked = externalTiming !== undefined
    const destination = checked ? keyframes.find((frame) => frame.offset === 1) : keyframes.at(-1)
    if (checked && !destination) throw new Error('Style keyframes require a 100% destination')

    return { name: property.name, value: destination!.value, keyframes }
  }

  return { name: property.name, value: renderValue(source, values) }
}

/** Evaluates an endpoint's CSS and easing against the same input snapshot. */
export function renderFrame(frame: Frame, values: VariableValues): RenderedFrame {
  return {
    offset: frame.offset,
    value: renderValue(frame.value, values),
    easing: frame.easingExpression
      ? evaluatedEasing(evaluate(frame.easingExpression, values))
      : frame.easing,
  }
}

export function renderTiming(source: TimingDeclaration | undefined, values: VariableValues) {
  if (!source?.timingExpression) return source?.timing
  const value = evaluate(source.timingExpression, values)
  return externalTiming
    ? externalTiming(value)
    : // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
      { ...(value as Timing) }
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
