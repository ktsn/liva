import { finishedProperty, finishedScope } from './events.ts'
import { compiledExpression } from '../composition/compiled-layers.ts'
import {
  targetTiming,
  timingProvider,
  type TimingDeclaration,
} from '../composition/layer-cascade.ts'
import { evaluationScope, type InvokeCall, type VariableValues } from './scope.ts'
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

import type { FunctionArguments, RuntimeValue, Scalar } from './reactive-value.ts'

export type { VariableValues } from './scope.ts'

export type ExpressionEvaluator = (
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
) => RuntimeValue

function evaluatedEasing(value: RuntimeValue, values: VariableValues) {
  const scope = evaluationScope(values)

  return scope
    ? scope.evaluation.easing(value)
    : // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
      (value as { readonly css: string }).css
}

export function evaluate(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): RuntimeValue {
  const prepared = compiledExpression(expression)
  if (prepared !== undefined) {
    return typeof prepared === 'function' ? prepared(expression, values, invoke) : prepared
  }

  const scope = evaluationScope(values)

  if (!scope) {
    throw new Error('Missing generated Liva expression')
  }

  return scope.evaluation.evaluate(expression, values, scope.builtins, invoke)
}

function referencePath(
  expression: Extract<Expression, { kind: 'reference' }>,
  value: RuntimeValue | undefined,
) {
  const completion = finishedScope(expression) ?? finishedProperty(expression)

  if (completion !== undefined) {
    return completion
  }

  const { path } = expression

  for (let index = 1; index < path.length; index++) {
    const member = path[index]
    value = typeof value === 'object' && Object.hasOwn(value, member) ? value[member] : undefined
  }

  if (value !== undefined) {
    return value
  }

  throw new Error(`Unknown variable reference: ${path.join('.')}`)
}

/** Generated references already know whether their root is local or imported. */
export const evaluateLocal: ExpressionEvaluator = (node, values) => {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const reference = node as Extract<Expression, { kind: 'reference' }>
  const name = reference.path[0]
  return referencePath(reference, Object.hasOwn(values, name) ? values[name] : undefined)
}

export function evaluateBuiltinReference(node: Expression, value: RuntimeValue | undefined) {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  return referencePath(node as Extract<Expression, { kind: 'reference' }>, value)
}

export function namedEntries(expression: Extract<Expression, { kind: 'call' | 'object' }>) {
  return expression.kind === 'object' ? expression.properties : expression.arguments
}

/** Evaluate object properties and call arguments in source order, including own __proto__ keys. */
export function evaluatedArguments(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): FunctionArguments {
  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  const args = namedEntries(expression as Extract<Expression, { kind: 'call' | 'object' }>)

  return Object.fromEntries(args.map(({ name, value }) => [name, evaluate(value, values, invoke)]))
}

export const evaluateReactive: ExpressionEvaluator = (node, values, invoke) => {
  if (!invoke) {
    throw new Error('Function call requires a let initializer context')
  }

  // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The Vite operation table selects the evaluator and its operand/result types from the validated definition.
  return invoke(node as CallExpression, values)
}

export function evaluateScalar(
  expression: Expression,
  values: VariableValues,
  invoke?: InvokeCall,
): Scalar {
  const value = evaluate(expression, values, invoke)

  if (typeof value === 'object') {
    throw new Error('Expression requires a scalar value')
  }

  return value
}

export function finite(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error('Expression result must be finite')
  }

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

  if (source.kind === 'binding') {
    return { name: property.name, value: '', binding: source.expression }
  }

  if (source.kind === 'keyframes') {
    const keyframes = source.frames.map((frame) => renderFrame(frame, values))
    const checked = evaluationScope(values) !== undefined
    const destination = checked ? keyframes.find((frame) => frame.offset === 1) : keyframes.at(-1)

    if (checked && !destination) {
      throw new Error('Style keyframes require a 100% destination')
    }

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
      ? evaluatedEasing(evaluate(frame.easingExpression, values), values)
      : frame.easing,
  }
}

export function renderTiming(source: TimingDeclaration | undefined, values: VariableValues) {
  if (!source?.timingExpression) {
    return source?.timing
  }

  const value = evaluate(source.timingExpression, values)
  const scope = evaluationScope(values)

  return scope
    ? scope.evaluation.timing(value)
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
    timingExpression: undefined,
    timing: renderTiming(transition, values),
    targets: transition.targets.map((target) => ({
      ...target,
      timingExpression: undefined,
      timing: renderTiming(target, values),
      properties: target.properties.map((property) => {
        const provider = timingProvider<TimingDeclaration>(
          property,
          targetTiming(target, property.name),
        )

        return {
          ...property,
          timingExpression: undefined,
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
