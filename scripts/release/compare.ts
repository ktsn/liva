import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { buffer } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { extract } from 'tar-stream'

interface Baseline {
  version: string
  packages: string[]
}

async function download(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) {
    throw new Error(`Registry returned ${response.status} for ${url}`)
  }
  return response
}

async function published(name: string, version: string) {
  const url = 'https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + version
  const { dist } = await (await download(url)).json()
  assert.equal(new URL(dist.tarball).origin, 'https://registry.npmjs.org')
  const archive = Buffer.from(await (await download(dist.tarball)).arrayBuffer())
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64')
  assert.equal(integrity, dist.integrity, 'Registry integrity mismatch for ' + url)
  return archive
}

async function unpack(archive: Buffer, version: string) {
  const files = new Map<string, { executable: number; contents: Buffer }>()
  const entries = extract()
  entries.end(gunzipSync(archive))
  for await (const entry of entries) {
    const { name, type, mode } = entry.header
    assert(type === 'file' && mode !== undefined && !files.has(name), 'Invalid entry ' + name)
    files.set(name, { executable: mode & 0o111, contents: await buffer(entry) })
  }

  const root = files.get('package/package.json')
  assert(root, 'Missing package.json')
  const manifest = JSON.parse(root.contents.toString('utf8'))
  assert.equal(manifest.version, version)
  assert.match(manifest.name, /^@liva-ui\/[a-z0-9-]+$/)
  files.delete('package/package.json')
  return { manifest, executable: root.executable, files }
}

/** Compare validated packs against the exact tagged versions. Any failed lookup aborts verification. */
export async function changed(
  archives: Buffer[],
  version: string,
  baseline: Baseline | null,
  load = published,
) {
  assert(archives.length, 'Missing release archives')
  if (!baseline) {
    return true
  }

  const packs = await Promise.all(archives.map((archive) => unpack(archive, version)))
  const candidates = new Map(packs.map((pack) => [pack.manifest.name, pack]))
  assert.equal(candidates.size, packs.length, 'Duplicate release package')

  let different = candidates.size !== baseline.packages.length
  for (const name of baseline.packages) {
    const previous = await unpack(await load(name, baseline.version), baseline.version)
    assert.equal(previous.manifest.name, name)

    const current = candidates.get(name)
    if (!current) {
      different = true
      continue
    }

    previous.manifest.version = version
    for (const id of baseline.packages) {
      if (
        previous.manifest.dependencies?.[id] === baseline.version &&
        current.manifest.dependencies?.[id] === version
      ) {
        previous.manifest.dependencies[id] = version
      }
    }

    // Key order matters for conditional exports.
    if (
      JSON.stringify(current.manifest) !== JSON.stringify(previous.manifest) ||
      current.executable !== previous.executable ||
      !isDeepStrictEqual(current.files, previous.files)
    ) {
      console.log('Distribution changed for ' + name)
      different = true
    }
  }

  return different
}

if (process.argv[2] === 'compare') {
  const { VERSION, BASELINE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env
  if (!VERSION || !BASELINE || !GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY) {
    throw new Error('Missing release comparison inputs')
  }

  const archives = readdirSync('artifacts').filter((file) => file.endsWith('.tgz'))
  const result = await changed(
    archives.map((file) => readFileSync('artifacts/' + file)),
    VERSION,
    JSON.parse(BASELINE),
  )
  appendFileSync(GITHUB_OUTPUT, 'changed=' + result + '\n')
  if (!result) {
    appendFileSync(GITHUB_STEP_SUMMARY, 'No distribution changes. Skipping release.\n')
  }
}
