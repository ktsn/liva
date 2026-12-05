import { prepareLayerProgram, type Definition } from '@liva/runtime'

export function emitLayerProgram(definitions: readonly Definition[]) {
  if (!definitions.length) return undefined

  const stateful = definitions.some((definition) =>
    definition.layers.some((layer) => layer.states?.length),
  )
  const selector = stateful ? ',selectStatefulLayer' : ''
  const tables = prepareLayerProgram(definitions)

  return {
    imports: `import { registerLayerProgram${selector} } from 'liva:runtime';`,
    register: `registerLayerProgram(bundle,${tables.map((table) => JSON.stringify(table)).join(',')}${selector});`,
  }
}
