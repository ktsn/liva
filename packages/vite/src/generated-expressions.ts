import type { Definition, Expression } from '@liva/runtime'
import { definitionTargetNames, standardFeatureScope } from '@liva/runtime/internal'

const kinds = new Set(['number', 'string', 'boolean', 'reference', 'call', 'unary', 'binary'])
const scalar = (member: string) => `evaluateScalar(e.${member},v,i)`

function operator(expression: Expression, locals: ReadonlySet<string>): string {
  if (expression.kind === 'reference') {
    const name = expression.path[0]
    return !locals.has(name) && Object.hasOwn(standardFeatureScope.constants, name)
      ? `(e)=>evaluateBuiltinReference(e,${name}Feature.scope().constants[${JSON.stringify(name)}])`
      : 'evaluateLocal'
  }
  if (expression.kind === 'call') {
    const name = expression.function
    return Object.hasOwn(standardFeatureScope.functions, name)
      ? `(e,v,i)=>${name}Feature.scope().functions[${JSON.stringify(name)}](evaluatedArguments(e,v,i))`
      : 'evaluateReactive'
  }
  if (expression.kind === 'unary') {
    const operand = scalar('operand')
    return expression.operator === '!'
      ? `(e,v,i)=>!${operand}`
      : `(e,v,i)=>finite(${expression.operator === '-' ? '-' : '+'}${operand})`
  }
  if (expression.kind !== 'binary') return 'e=>e.value'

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
) {
  const groups = new Map<string, number[]>()
  let address = 0
  for (const definition of definitions) {
    const locals = new Set([
      ...definitionTargetNames(definition),
      ...(definition.parameters ?? []).map(({ name }) => name),
      ...(definition.letBindings ?? []).map(({ name }) => name),
    ])
    function visit(value: unknown, live = true) {
      if (value === null || typeof value !== 'object') return
      if (!Array.isArray(value)) {
        const index = address++
        if (live && 'kind' in value && typeof value.kind === 'string' && kinds.has(value.kind)) {
          // eslint-disable-next-line typescript/no-unsafe-type-assertion -- The expression table is emitted only for compiler-produced, validated expression records.
          const expression = value as Expression
          if (folded.has(expression)) live = false
          else {
            const implementation = operator(expression, locals)
            const ids = groups.get(implementation) ?? []
            ids.push(index)
            groups.set(implementation, ids)
          }
        }
      }
      // Compiled binary/unary/call operations still evaluate active descendant
      // fields. Descendants of folded nodes keep their IR address slots unused.
      for (const child of Object.values(value)) visit(child, live)
    }
    visit(definition)
  }
  return `[${[...groups].map(([implementation, ids]) => `[${implementation},${JSON.stringify(ids)}]`).join(',')}]`
}
