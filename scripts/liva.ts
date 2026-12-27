import { format } from '@liva-ui/compiler'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.liv', '*.vue'],
  { encoding: 'utf8' },
).split('\0')

// Tree-sitter tests syntax highlighting with intentionally invalid declarations.
const highlight = 'editors/zed/tree-sitter-liva/test/highlight/scopes.liv'
const exceptions = new Set(
  readFileSync('scripts/liva-fmt-unsupported.txt', 'utf8').trim().split(/\r?\n/),
)
const paths: string[] = []

for (const file of files) {
  if (!file || file === highlight) {
    continue
  }

  // Automatically resume formatting as support lands. New unsupported files
  // must still fail the CLI, as must invalid files already on the list.
  if (args[0] === 'fmt' && exceptions.has(file)) {
    const result = format(readFileSync(file, 'utf8'), file.endsWith('.liv') ? 'liv' : 'vue')
    if (result?.status === 'unsupported') {
      console.warn(`${file}: skipped: ${result.reason}`)
      continue
    }
  }

  paths.push('./' + file)
}

if (!paths.length) {
  throw new Error('No workspace files selected')
}

const result = spawnSync(process.execPath, ['packages/cli/dist/index.js', ...args, ...paths], {
  stdio: 'inherit',
})
if (result.error) {
  throw result.error
}
process.exitCode = result.status ?? 1
