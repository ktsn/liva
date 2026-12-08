import { prepareLayerProgram, type Definition } from '@liva/runtime'

export function emitLayerProgram(definitions: readonly Definition[]) {
  if (!definitions.length) return undefined

  const tables = prepareLayerProgram(definitions)

  return {
    imports: `import { registerLayerProgram } from 'liva:runtime';`,
    register: `registerLayerProgram(bundle,${tables.map((table) => JSON.stringify(table)).join(',')});`,
  }
}
