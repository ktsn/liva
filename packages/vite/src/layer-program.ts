import type { RuntimeValue } from '@liva/runtime/internal'
import {
  definitionRecords,
  prepareLayerProgram,
  type Definition,
  type Expression,
} from '@liva/runtime'

export function emitLayerProgram(
  definitions: readonly Definition[],
  folded: ReadonlyMap<Expression, RuntimeValue>,
) {
  if (!definitions.length) return undefined
  const records = definitionRecords(definitions)
  const constants = [...folded].map(([node, value]) => [records.indexOf(node), value])
  const tables = [...prepareLayerProgram(definitions), constants]
  return {
    imports: `import { registerLayerProgram } from 'liva:runtime';`,
    register: `registerLayerProgram(bundle,${tables.map((table) => JSON.stringify(table)).join(',')});`,
  }
}
