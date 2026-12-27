import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

/** Exercise the installed bin in a separate consumer before installing Vue or Vite. */
export async function testCli(parent: string) {
  const cwd = join(parent, 'cli-consumer')
  const shell = process.platform === 'win32'
  const path = (name: string) => join(cwd, name)
  const read = (name: string) => readFile(path(name), 'utf8')
  const write = (name: string, text: string) => writeFile(path(name), text)

  await mkdir(cwd)
  await copyFile(join(parent, '.npmrc'), path('.npmrc'))
  await write('package.json', JSON.stringify({ private: true }))
  await promisify(execFile)(
    'npm',
    ['install', '--no-audit', '--no-fund', '--ignore-scripts', '@liva-ui/cli@latest'],
    {
      cwd,
      shell,
      env: { ...process.env, npm_config_userconfig: path('.npmrc') },
    },
  )
  for (const id of ['vite', '@liva-ui/editor', '@liva-ui/vite']) {
    assert(!existsSync(path('node_modules/' + id)), id)
  }

  const run = (args: string[], expected: number, input = '') => {
    const result = spawnSync(
      shell ? 'node_modules\\.bin\\liva.cmd' : './node_modules/.bin/liva',
      args,
      { cwd, input, shell, encoding: 'utf8' },
    )
    if (result.error) {
      throw result.error
    }
    assert.equal(
      result.status,
      expected,
      `liva ${args.join(' ')}\n${result.stdout}\n${result.stderr}`,
    )
    return result
  }

  const manifest = JSON.parse(await read('node_modules/@liva-ui/cli/package.json'))
  assert.equal(run(['--version'], 0).stdout.trim(), manifest.version)
  assert.match(run(['--help'], 0).stdout, /fmt/)
  run(['fmt', '--write'], 2)
  run(['check', 'missing.liv'], 2)
  run(['check'], 1)
  run(['fmt'], 1)
  run(['fmt', '--check'], 1)

  const compact = 'motion card{layer base{opacity:1}}'
  const formatted = run(['fmt', '-'], 0, compact).stdout
  assert.match(formatted, /\n    opacity: 1\n/)
  run(['fmt', '--check', '-'], 1, compact)

  await mkdir(path('src'))
  await write('.gitignore', 'ignored.liv\n')
  await write('src/ignored.liv', 'motion {')
  await write('src/Plain.vue', '<template/>')
  await write('src/Card.vue', '<template/>\r\n<liva>' + compact + '</liva>')
  await write('src/example.liv', compact)
  await write('src/invalid.liv', 'motion {')
  await write('src/unsupported.liv', '/* note */' + compact)

  run(['fmt', '--check', 'src'], 1)
  assert.equal(await read('src/example.liv'), compact)
  const mixed = run(['fmt', 'src'], 1)
  assert.match(mixed.stderr, /syntax\./)
  assert.match(mixed.stderr, /Unsupported comment/)
  assert.equal(await read('src/example.liv'), formatted)
  assert.equal(await read('src/invalid.liv'), 'motion {')
  assert.equal(await read('src/unsupported.liv'), '/* note */' + compact)
  assert.equal(await read('src/ignored.liv'), 'motion {')
  assert.equal(
    await read('src/Card.vue'),
    '<template/>\r\n<liva>\r\n' + formatted.replaceAll('\n', '\r\n') + '\r\n</liva>',
  )

  const report = JSON.parse(run(['check', '--json', '.'], 1).stdout)
  assert.equal(report.files, 4)
  assert.match(report.diagnostics[0].path, /invalid\.liv$/)
  await write('src/invalid.liv', formatted)

  await cp('fixtures/cli', path('examples'), { recursive: true })
  assert.match(run(['fmt', '--check', '.'], 0).stderr, /Skipped 1 of 6/)
  assert.match(run(['fmt', '.'], 0).stderr, /Skipped 1 of 6/)
  assert.equal(await read('src/unsupported.liv'), '/* note */' + compact)
  run(['check', '.'], 0)
}
