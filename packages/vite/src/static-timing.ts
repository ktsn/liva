import type { Definition, Expression } from '@liva-ui/runtime'
import {
  definitionTargetNames,
  evaluate,
  standardFeatureScope,
  withBuiltins,
  type RuntimeValue,
} from '@liva-ui/runtime/internal'

/** Prepares pure timing/easing expressions with no Motion inputs or reactive calls. */
export function staticTiming(definitions: readonly Definition[]) {
  const folded = new Map<Expression, RuntimeValue>()
  for (const definition of definitions) {
    const scope = new Set([
      ...definitionTargetNames(definition),
      ...(definition.parameters ?? []).map(({ name }) => name),
      ...(definition.letBindings ?? []).map(({ name }) => name),
    ])
    const pure = (expression: Expression): boolean => {
      switch (expression.kind) {
        case 'reference':
          return (
            !scope.has(expression.path[0]) &&
            Object.hasOwn(standardFeatureScope.constants, expression.path[0])
          )
        case 'call':
          return (
            !scope.has(expression.function) &&
            Object.hasOwn(standardFeatureScope.functions, expression.function) &&
            expression.arguments.every(({ value }) => pure(value))
          )
        case 'binary':
          return pure(expression.left) && pure(expression.right)
        case 'unary':
          return pure(expression.operand)
        default:
          return true
      }
    }
    function walk(value: unknown) {
      if (value === null || typeof value !== 'object') {
        return
      }

      for (const [key, child] of Object.entries(value)) {
        if ((key === 'timingExpression' || key === 'easingExpression') && child) {
          // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The validated generated definition uses these fields only for expressions.
          const expression = child as Expression
          if (pure(expression)) {
            try {
              const result = evaluate(expression, withBuiltins({}, standardFeatureScope))

              if (typeof result === 'object') {
                folded.set(expression, result)
              }
            } catch {
              // Keep the runtime diagnostic and its normal evaluation boundary.
            }
          }
        } else {
          walk(child)
        }
      }
    }
    walk(definition)
  }
  return folded
}
