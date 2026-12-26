import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'

const run = (...args: string[]) => execFileSync('pnpm', args, { stdio: 'inherit' })
const packages = ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli']

for (const path of [
  'artifacts',
  'packages/compiler/wasm',
  ...packages.map((name) => 'packages/' + name + '/dist'),
]) {
  rmSync(path, { recursive: true, force: true })
}

if (process.env.RELEASE_VERSION) {
  for (const name of packages) {
    const file = 'packages/' + name + '/package.json'
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.version = process.env.RELEASE_VERSION
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  }
}

run('wasm')
run('build:packages')
mkdirSync('artifacts')

for (const name of packages) {
  run('--dir', 'packages/' + name, 'pack', '--pack-destination', '../../artifacts')
}
