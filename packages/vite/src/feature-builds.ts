import type { Definition } from '@liva/runtime'
import { motionFeatures, selectedFeatures } from './features.ts'
import { presenceFeatureBuild } from './features/presence.ts'

const featureTransforms = [presenceFeatureBuild]

export const featureRenderPlugin = presenceFeatureBuild.renderPlugin

/** Plans feature template edits against the same accepted definitions as the loader. */
export function transformFeatureTemplate(
  source: string,
  file: string,
  definitions: readonly Definition[],
) {
  const selected = new Set(
    definitions.flatMap((definition) =>
      selectedFeatures(motionFeatures(definition)).map(({ id }) => id),
    ),
  )
  const feature = featureTransforms.find(({ id }) => selected.has(id))

  return feature?.transformSfc(source, file, definitions) ?? { code: source, map: null }
}

/** Emits the block's union of static imports and the selected features for each Motion. */
export function emitFeatures(definitions: readonly Definition[]) {
  const imports = new Map<string, string>()

  const motions = definitions.map((definition) => {
    const selected = selectedFeatures(motionFeatures(definition))

    for (const { module, exportName } of selected) imports.set(module, exportName)

    return `[${JSON.stringify(definition.name)}]: [${selected.map(({ exportName }) => exportName).join(', ')}]`
  })

  return {
    imports: [...imports]
      .map(([path, name]) => `import { ${name} } from ${JSON.stringify(path)};`)
      .join('\n'),
    motions: `{ ${motions.join(', ')} }`,
  }
}
