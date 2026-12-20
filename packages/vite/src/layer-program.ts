import { expressionTable } from './generated-expressions.ts'
import type { RuntimeValue } from '@liva-ui/runtime/internal'
import {
  definitionRecordAddresses,
  prepareLayerProgram,
  type Definition,
  type Expression,
} from '@liva-ui/runtime'

export function emitLayerProgram(
  definitions: readonly Definition[],
  folded: ReadonlyMap<Expression, RuntimeValue>,
) {
  if (!definitions.length) {
    return undefined
  }

  const records = definitionRecordAddresses(definitions)
  // staticTiming keys are nodes from this same compiler output.
  const constants = [...folded].map(([node, value]) => [records.get(node)!, value])
  const tables = [...prepareLayerProgram(definitions, records), constants]

  return {
    imports: `import { evaluateLocal, evaluateBuiltinReference, evaluatedArguments, evaluateReactive, evaluateScalar, finite } from 'liva:runtime';`,
    tables: `${tables.map((table) => JSON.stringify(table)).join(',')},${expressionTable(definitions, folded, records)}`,
  }
}
