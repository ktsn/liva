import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { changed } from './compare.ts'

const runtime = '@liva-ui/runtime'
const vue = '@liva-ui/vue'
const baseline = { version: '0.1.0-alpha.5', packages: [runtime, vue] }
const next = '0.1.0-alpha.6'

async function archive(
  name: string,
  version: string,
  manifest = {},
  files: Record<string, [string, number]> = { 'dist/index.js': ['export {}', 0o644] },
) {
  const tar = pack()
  tar.entry(
    { name: 'package/package.json' },
    JSON.stringify({
      name,
      version,
      dependencies: name === vue ? { [runtime]: version } : {},
      ...manifest,
    }),
  )
  for (const [path, [contents, mode]] of Object.entries(files)) {
    tar.entry({ name: 'package/' + path, mode }, contents)
  }
  tar.finalize()
  return gzipSync(await buffer(tar))
}

const load = (name: string, version: string) => archive(name, version)
const withExports = (version: string, conditions: object) =>
  archive(vue, version, { exports: conditions })
const unavailable = async () => {
  throw new Error('unavailable')
}
const packs = await Promise.all(baseline.packages.map((name) => archive(name, next)))

await test('skip only synchronized version changes across the entire release', async () => {
  assert.equal(await changed(packs, next, baseline, load), false)

  for (const dependencies of [{}, { [runtime]: '^' + next }, { [runtime]: next, vue: next }]) {
    const candidate = await archive(vue, next, { dependencies })
    assert(await changed([packs[0], candidate], next, baseline, load))
  }

  const candidate = await withExports(next, { default: './a.js', node: './b.js' })
  assert(
    await changed([packs[0], candidate], next, baseline, (name, version) =>
      name === vue
        ? withExports(version, { node: './b.js', default: './a.js' })
        : load(name, version),
    ),
  )
})

await test('compare file sets, bytes and executable bits', async () => {
  const variants: Record<string, [string, number]>[] = [
    {},
    { 'dist/index.js': ['export {}', 0o644], 'README.md': ['', 0o644] },
    { 'dist/index.js': ['export []', 0o644] },
    { 'dist/index.js': ['export {}', 0o755] },
  ]

  for (const files of variants) {
    const candidate = await archive(runtime, next, {}, files)
    assert(await changed([candidate, packs[1]], next, baseline, load))
  }
})

await test('first releases and new public packages need no prior publication', async () => {
  assert(await changed(packs, next, null, unavailable))
  const added = await archive('@liva-ui/cli', next)
  assert(
    await changed([...packs, added], next, baseline, (name, version) =>
      name === '@liva-ui/cli' ? unavailable() : load(name, version),
    ),
  )

  await assert.rejects(changed([added, ...packs], next, baseline, unavailable), /unavailable/)
})

await test('verify the previous publication even when a package was removed', async () => {
  const remaining = [packs[0]]
  assert(await changed(remaining, next, baseline, load))

  await assert.rejects(
    changed(remaining, next, baseline, (name, version) =>
      name === vue ? unavailable() : load(name, version),
    ),
    /unavailable/,
  )
})

await test('reject missing, mismatched and corrupt registry archives', async (t) => {
  await assert.rejects(
    changed(packs, next, baseline, async () => packs[0]),
    /alpha/,
  )
  await assert.rejects(
    changed(packs, next, baseline, async () => Buffer.from('invalid')),
    /header/,
  )

  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
  await assert.rejects(changed(packs, next, baseline), /404.*runtime\/0\.1\.0-alpha\.5/)

  fetch.mock.mockImplementationOnce(async () =>
    Response.json({
      dist: { tarball: 'https://registry.npmjs.org/archive.tgz', integrity: 'sha512-bad' },
    }),
  )
  fetch.mock.mockImplementation(async () => new Response('corrupt'))
  await assert.rejects(changed(packs, next, baseline), /integrity mismatch/)
})
