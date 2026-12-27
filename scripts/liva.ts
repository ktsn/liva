import { format } from '@liva-ui/compiler'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { livaFiles } from './liva-files.ts'

const args = process.argv.slice(2)
const exceptions = new Set(
  readFileSync('scripts/liva-fmt-unsupported.txt', 'utf8').trim().split(/\r?\n/),
)
const paths: string[] = []

for (const file of livaFiles(process.cwd())) {
  // Automatically resume formatting as support lands. New unsupported files
  // must still fail the CLI, as must invalid files already on the list.
  if (args[0] === 'fmt' && exceptions.has(file)) {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file))
    const result = format(source, file.endsWith('.liv') ? 'liv' : 'vue')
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
