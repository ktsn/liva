import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

/** Select existing workspace sources, including untracked files, without following links. */
export function livaFiles(cwd: string) {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.liv', '*.vue'],
    { cwd, encoding: 'utf8' },
  ).split('\0')

  return files.filter((file) => {
    // Tree-sitter tests syntax highlighting with intentionally invalid declarations.
    if (!file || file === 'editors/zed/tree-sitter-liva/test/highlight/scopes.liv') {
      return false
    }

    // The index can still contain deleted paths or descendants of a directory
    // replaced by a symlink. Never pass those as explicit CLI write targets.
    let path = cwd
    const parts = file.split('/')
    return parts.every((part, index) => {
      path = join(path, part)
      const entry = lstatSync(path, { throwIfNoEntry: false })
      return index === parts.length - 1 ? entry?.isFile() : entry?.isDirectory()
    })
  })
}
