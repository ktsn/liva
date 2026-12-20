import { isExpressionRecord, type Definition, type Expression } from '@liva-ui/runtime'
import { definitionTargetNames, standardFeatureScope } from '@liva-ui/runtime/internal'

import { functionFeatures } from './features.ts'

const scalar = (member: string) => `evaluateScalar(e.${member},v,i)`

function operator(expression: Expression, locals: ReadonlySet<string>): string {
  if (expression.kind === 'reference') {
    const name = expression.path[0]
    return !locals.has(name) && Object.hasOwn(standardFeatureScope.constants, name)
      ? `(e)=>evaluateBuiltinReference(e,${name}Feature.scope().constants[${JSON.stringify(name)}])`
      : 'evaluateLocal'
  }
  if (expression.kind === 'object') {
    return 'evaluatedArguments'
  }

  if (expression.kind === 'call') {
    const name = expression.function
    const feature = functionFeatures.get(name)
    return feature
      ? `(e,v,i)=>${feature}Feature.scope().functions[${JSON.stringify(name)}](evaluatedArguments(e,v,i))`
      : 'evaluateReactive'
  }
  if (expression.kind === 'unary') {
    const operand = scalar('operand')
    return expression.operator === '!'
      ? `(e,v,i)=>!${operand}`
      : `(e,v,i)=>finite(${expression.operator === '-' ? '-' : '+'}${operand})`
  }

  if (expression.kind !== 'binary') {
    return 'e=>e.value'
  }

  const left = scalar('left')
  const right = scalar('right')
  switch (expression.operator) {
    case '&&':
    case '||':
      return `(e,v,i)=>Boolean(${left}${expression.operator}${right})`
    case '==':
    case '===':
      return `(e,v,i)=>${left}===${right}`
    case '!=':
    case '!==':
      return `(e,v,i)=>${left}!==${right}`
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `(e,v,i)=>${left}${expression.operator}${right}`
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
      return `(e,v,i)=>finite(Number(${left})${expression.operator}Number(${right}))`
    default:
      throw new Error(`Unsupported generated expression operator: ${expression.operator}`)
  }
}

export function expressionTable(
  definitions: readonly Definition[],
  folded: ReadonlyMap<Expression, unknown>,
  records: ReadonlyMap<object, number>,
) {
  const groups = new Map<string, number[]>()

  for (const definition of definitions) {
    const locals = new Set([
      ...definitionTargetNames(definition),
      ...(definition.parameters ?? []).map(({ name }) => name),
      ...(definition.letBindings ?? []).map(({ name }) => name),
    ])

    function visit(value: unknown) {
      if (value === null || typeof value !== 'object') {
        return
      }

      if (isExpressionRecord(value)) {
        // The shared index already reserves every descendant of a folded expression.
        if (folded.has(value)) {
          return
        }

        const implementation = operator(value, locals)
        const ids = groups.get(implementation) ?? []
        ids.push(records.get(value)!)
        groups.set(implementation, ids)
      }

      for (const child of Object.values(value)) {
        visit(child)
      }
    }

    visit(definition)
  }
  return `[${[...groups].map(([implementation, ids]) => `[${implementation},${JSON.stringify(ids)}]`).join(',')}]`
}
