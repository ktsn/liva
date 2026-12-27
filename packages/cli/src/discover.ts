import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'

interface Rules {
  root: string
  patterns: ReturnType<typeof ignore>
}

const applicable = (path: string) => path.endsWith('.liv') || path.endsWith('.vue')

function rules(root: string, inherited: Rules[]) {
  const file = join(root, '.gitignore')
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

// In a worktree only Git knows all effective excludes, including global
// settings, case folding and the common directory of linked worktrees.
function parents(path: string): Rules[] | null {
  const parent = dirname(path)
  if (parent === path) {
    return []
  }
  if (existsSync(join(path, '.git'))) {
    return null
  }

  const inherited = parents(parent)
  return inherited && rules(parent, inherited)
}

function gitPath(entry: Dirent) {
  return entry.name + (entry.isDirectory() ? '/' : '')
}

function gitExcludes(root: string, entries: Dirent[]) {
  const result = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: root,
    input: entries.map(gitPath).join('\0'),
    encoding: 'utf8',
  })
  // Status 1 means no matches. A failed lookup must never enable writes.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`${root}: Git ignore lookup failed: ${result.stderr || result.error}`, {
      cause: result.error,
    })
  }
  return new Set(result.stdout.split('\0'))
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
  function walk(root: string, inherited: Rules[] | null) {
    const entries = readdirSync(root, { withFileTypes: true })
    const contexts = inherited && !existsSync(join(root, '.git')) ? rules(root, inherited) : null
    const exclusions = contexts ? null : gitExcludes(root, entries)
    for (const entry of entries) {
      const file = join(root, entry.name)
      if (
        ['.git', 'node_modules', '.liva-backups'].includes(entry.name) ||
        (contexts ? ignored(file, entry.isDirectory(), contexts) : exclusions!.has(gitPath(entry)))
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
