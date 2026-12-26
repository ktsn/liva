import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { stdio: 'inherit' })
const checksums = []
const archives = readdirSync('artifacts').filter((name) => name.endsWith('.tgz'))
assert.equal(archives.length, 6)
const version = JSON.parse(readFileSync('packages/runtime/package.json', 'utf8')).version

for (const name of ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli']) {
  const file = 'liva-ui-' + name + '-' + version + '.tgz'
  const archive = join('artifacts', file)
  run('publint', archive, '--strict')
  // The CLI only ships an executable. The editor's other entries are browser URLs.
  if (name !== 'cli') {
    run(
      'attw',
      archive,
      '--profile',
      'esm-only',
      ...(name === 'editor' ? ['--entrypoints', './protocol'] : []),
    )
  }

  const tmp = mkdtempSync(join(tmpdir(), 'liva-pack-'))
  try {
    run('tar', '-xzf', archive, '-C', tmp)
    const root = join(tmp, 'package')
    const read = (path: string) => readFileSync(join(root, path), 'utf8')
    const manifest: {
      name: string
      version: string
      dependencies?: Record<string, string>
      exports?: Record<string, string | Record<string, string>>
      bin?: Record<string, string>
    } = JSON.parse(read('package.json'))
    assert.equal(manifest.name, '@liva-ui/' + name)
    assert.equal(manifest.version, version)
    assert(!JSON.stringify(manifest).includes('workspace:'))
    assert(read('LICENSE').includes('MIT License'))

    for (const [id, range] of Object.entries(manifest.dependencies ?? {})) {
      if (id.startsWith('@liva-ui/')) {
        assert.equal(range, version)
      }
    }
    if (name === 'editor') {
      const css = manifest.exports?.['./workspace.css']
      assert(typeof css === 'string' && read(css).trim())
    }
    if (name === 'cli') {
      assert(manifest.bin?.liva)
      assert(read(manifest.bin.liva).startsWith('#!/usr/bin/env node\n'))
    } else {
      assert(manifest.exports)
      for (const entry of Object.values(manifest.exports)) {
        for (const path of typeof entry === 'string' ? [entry] : Object.values(entry)) {
          assert(read(path).length > 0, path)
        }
      }
    }

    for (const path of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (path.isDirectory()) {
        continue
      }
      const relative = join(path.parentPath, path.name).slice(root.length + 1)
      assert(
        /^(LICENSE|README.md|package.json|dist\/.+\.(js|js.map|css|d.ts)|wasm\/(package.json|liva_wasm.js|liva_wasm_bg.wasm))$/.test(
          relative,
        ),
        relative,
      )
      if (relative.endsWith('.d.ts')) {
        assert.doesNotMatch(read(relative), /(?:from |import\()['"](?:\/|[A-Za-z]:|file:)/)
      }
      if (relative.endsWith('.js.map')) {
        const map = JSON.parse(read(relative))
        assert(
          map.sources.length > 0 &&
            map.sourcesContent.length === map.sources.length &&
            map.sourcesContent.every((s: unknown) => typeof s === 'string'),
          relative,
        )
      }
      if (
        relative.endsWith('.js') &&
        name !== 'editor' &&
        relative.startsWith('dist/') &&
        !(name === 'runtime' && ['dist/index.js', 'dist/internal.js'].includes(relative))
      ) {
        assert(
          read(relative)
            .trimEnd()
            .endsWith('//# sourceMappingURL=' + basename(relative) + '.map'),
          relative,
        )
        assert(read(relative + '.map'))
      }
    }
    if (name === 'compiler') {
      const wasm = await import(pathToFileURL(join(root, 'wasm/liva_wasm.js')).href)
      JSON.parse(wasm.compile('', false))
    }
    checksums.push(createHash('sha512').update(readFileSync(archive)).digest('hex') + '  ' + file)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

writeFileSync('artifacts/SHA512SUMS', checksums.join('\n') + '\n')
