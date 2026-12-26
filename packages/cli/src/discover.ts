import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'

interface Rules {
  root: string
  patterns: ReturnType<typeof ignore>
}

const applicable = (path: string) => path.endsWith('.liv') || path.endsWith('.vue')

function rules(root: string, inherited: Rules[], file = join(root, '.gitignore')) {
  if (!existsSync(file)) {
    return inherited
  }

  try {
    return [
      { root, patterns: ignore({ ignorecase: false }).add(readFileSync(file, 'utf8')) },
      ...inherited,
    ]
  } catch (cause) {
    throw new Error(`${file}: ${String(cause)}`, { cause })
  }
}

function parents(path: string): Rules[] {
  const parent = dirname(path)
  if (parent === path) {
    return []
  }
  if (existsSync(join(path, '.git'))) {
    return rules(path, [], join(path, '.git', 'info', 'exclude'))
  }

  return rules(parent, parents(parent))
}

function ignored(path: string, directory: boolean, contexts: Rules[]) {
  // A closer .gitignore can override a matching rule from an ancestor.
  for (const { root, patterns } of contexts) {
    const name = relative(root, path).split(sep).join('/') + (directory ? '/' : '')
    const match = patterns.test(name)
    if (match.ignored || match.unignored) {
      return match.ignored
    }
  }

  return false
}

/** Discover regular files once. Explicit files bypass ignores. Do not follow
 * symbolic links during recursive in-place formatting.
 */
export function discover(paths: string[], errors: string[]) {
  const files = new Set<string>()
  function walk(root: string, inherited: Rules[]) {
    const contexts = rules(root, inherited)
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const file = join(root, entry.name)
      if (
        ['.git', 'node_modules', '.liva-backups'].includes(entry.name) ||
        ignored(file, entry.isDirectory(), contexts)
      ) {
        continue
      }

      if (entry.isDirectory()) {
        try {
          walk(file, contexts)
        } catch (error) {
          errors.push(String(error))
        }
      } else if (entry.isFile() && applicable(file)) {
        files.add(file)
      }
    }
  }

  for (const path of paths) {
    const file = resolve(path)
    try {
      const entry = lstatSync(file)
      if (entry.isDirectory()) {
        walk(file, parents(file))
      } else if (entry.isFile() && applicable(file)) {
        files.add(file)
      } else {
        errors.push(`${path}: expected a .liv file, .vue file or directory`)
      }
    } catch (error) {
      errors.push(String(error))
    }
  }

  return [...files].toSorted()
}
