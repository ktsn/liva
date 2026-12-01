import { fileURLToPath } from 'node:url'
import config from '../tsconfig.sources.json' with { type: 'json' }

/** Resolve workspace source entry points without matching sibling package subpaths. */
export const sourceAliases = Object.entries(config.compilerOptions.paths).map(
  ([name, [entry]]) => ({
    find: new RegExp(`^${name}$`),
    replacement: fileURLToPath(new URL(entry, new URL('../', import.meta.url))),
  }),
)
