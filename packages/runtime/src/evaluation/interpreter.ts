import {
  evaluateBuiltinReference,
  evaluatedArguments,
  evaluateReactive,
  evaluateScalar,
  finite,
} from './expression.ts'
import {
  copyWithEvaluationScope,
  type InvokeCall,
  type StandaloneEvaluation,
  type VariableValues,
} from './scope.ts'
import { easingCss, timingValue } from './timing-values.ts'
import type { EvaluationBuiltins, RuntimeValue } from './reactive-value.ts'
import { prepareLetBindingNodes } from './let-bindings.ts'
import { getOrAdd } from './map.ts'
import type { LetBinding, Expression } from '../model/definition.ts'

function interpretExpression(
  expression: Expression,
  values: VariableValues,
  builtins: EvaluationBuiltins,
  invoke?: InvokeCall,
): RuntimeValue {
  switch (expression.kind) {
    case 'number':
    case 'boolean':
    case 'string':
      return expression.value
    case 'reference': {
      const root = expression.path[0]
      const constants = builtins.constants
      const value = Object.hasOwn(values, root)
        ? values[root]
        : constants && Object.hasOwn(constants, root)
          ? constants[root]
          : undefined

      return evaluateBuiltinReference(expression, value)
    }
    case 'object':
      return evaluatedArguments(expression, values, invoke)
    case 'call': {
      const name = expression.function

      if (Object.hasOwn(values, name)) {
        throw new Error(`Value is not callable: ${name}`)
      }

      const functions = builtins.functions
      if (functions && Object.hasOwn(functions, name)) {
        return functions[name](evaluatedArguments(expression, values, invoke))
      }

      return evaluateReactive(expression, values, invoke)
    }
    case 'unary': {
      const value = evaluateScalar(expression.operand, values, invoke)

      if (expression.operator === '!') {
        return !value
      }

      return finite(expression.operator === '-' ? -Number(value) : Number(value))
    }
    case 'binary': {
      const left = evaluateScalar(expression.left, values, invoke)

      if (expression.operator === '&&') {
        return Boolean(left && evaluateScalar(expression.right, values, invoke))
      }

      if (expression.operator === '||') {
        return Boolean(left || evaluateScalar(expression.right, values, invoke))
      }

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

function prepareProgram(bindings: readonly LetBinding[]) {
  const nodes = prepareLetBindingNodes(bindings)
  return { nodes, calls: nodes.flatMap((node) => [...node.callSites.values()]) }
}

function createPrograms() {
  const programs = new WeakMap<readonly LetBinding[], ReturnType<typeof prepareProgram>>()

  return (bindings: readonly LetBinding[]) =>
    getOrAdd(programs, bindings, () => prepareProgram(bindings))
}

export const standaloneEvaluation: StandaloneEvaluation = /* @__PURE__ */ Object.freeze({
  prepare: prepareProgram,
  createPrograms,
  evaluate: interpretExpression,
  timing: timingValue,
  easing: easingCss,
})

/** Creates a standalone evaluation snapshot with caller-selected builtins. */
export function withBuiltins(values: VariableValues, builtins: EvaluationBuiltins): VariableValues {
  return copyWithEvaluationScope(values, standaloneEvaluation, builtins)
}
