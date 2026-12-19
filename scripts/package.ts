import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'

const run = (...args: string[]) => execFileSync('pnpm', args, { stdio: 'inherit' })
const packages = ['runtime', 'vue', 'editor', 'vite']

for (const path of [
  'artifacts',
  'packages/vite/wasm',
  ...packages.map((name) => 'packages/' + name + '/dist'),
]) {
  rmSync(path, { recursive: true, force: true })
}

run('wasm')
run('build:packages')
mkdirSync('artifacts')

for (const name of packages) {
  run('--dir', 'packages/' + name, 'pack', '--pack-destination', '../../artifacts')
}
