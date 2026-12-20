import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const order = ['runtime', 'vue', 'editor', 'vite']

interface Published {
  integrity: string
  latest: string
}

async function lookup(name: string, version: string): Promise<Published | undefined> {
  const response = await fetch('https://registry.npmjs.org/@liva-ui%2f' + name, {
    cache: 'no-store',
  })
  if (response.status === 404) {
    return undefined
  }
  if (!response.ok) {
    throw new Error('Registry returned ' + response.status)
  }
  const metadata = await response.json()
  const published = metadata.versions[version]
  if (published) {
    return { integrity: published.dist.integrity, latest: metadata['dist-tags'].latest }
  }
  return undefined
}

/** Keep the leading ./ so npm treats the tarball as a file instead of GitHub shorthand. */
export function archivePath(name: string, version: string) {
  return './artifacts/liva-ui-' + name + '-' + version + '.tgz'
}

function publish(file: string) {
  execFileSync(
    'npm',
    ['publish', file, '--access=public', '--tag=latest', '--provenance', '--ignore-scripts'],
    { stdio: 'inherit' },
  )
}

export async function publishAll(
  version: string,
  archives: Record<string, { file: string; integrity: string }>,
  inspect: typeof lookup = lookup,
  send = publish,
) {
  for (const name of order) {
    const { file, integrity } = archives[name]
    let current = await inspect(name, version)
    if (!current) {
      send(file)
      for (let attempt = 0; attempt < 6; attempt++) {
        current = await inspect(name, version)
        if (current) {
          break
        }
        await delay(5000)
      }
    }
    if (current?.integrity !== integrity || current.latest !== version) {
      throw new Error('Registry integrity or latest mismatch for @liva-ui/' + name)
    }
  }
}

if (process.argv[2] === 'publish') {
  const version = process.env.VERSION
  if (!version) {
    throw new Error('Missing release version')
  }
  execFileSync('sha512sum', ['--check', 'SHA512SUMS'], { cwd: 'artifacts', stdio: 'inherit' })
  const archives = Object.fromEntries(
    order.map((name) => {
      const file = archivePath(name, version)
      const integrity = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
      return [name, { file, integrity }]
    }),
  )
  await publishAll(version, archives)
}
