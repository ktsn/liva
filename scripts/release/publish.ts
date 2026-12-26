import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import timers from 'node:timers/promises'

const order = ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli']

interface Published {
  integrity: string
  latest: string
}

async function lookup(
  name: string,
  version: string,
  signal?: AbortSignal,
): Promise<Published | undefined> {
  const response = await fetch('https://registry.npmjs.org/@liva-ui%2f' + name, {
    cache: 'no-store',
    signal,
  })
  if (response.status === 404) {
    return undefined
  }
  if (!response.ok) {
    throw new Error(`Registry returned ${response.status} for @liva-ui/${name}@${version}`)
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

// npm accepted alpha.1 about 96 seconds before the first version became visible.
const visibilityTimeout = 300_000
const pollInterval = 10_000

async function waitForPublication(name: string, version: string, inspect: typeof lookup) {
  const target = `@liva-ui/${name}@${version}`
  const start = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), visibilityTimeout)
  const { signal } = controller

  try {
    while (true) {
      signal.throwIfAborted()
      const current = await inspect(name, version, signal)
      if (current) {
        return current
      }

      const elapsed = Date.now() - start
      console.log(`Waiting for ${target} on npm (${elapsed}ms of ${visibilityTimeout}ms elapsed)`)
      await timers.setTimeout(pollInterval, undefined, { signal })
    }
  } catch (cause) {
    if (!signal.aborted) {
      throw cause
    }
    throw new Error(`Timed out waiting for ${target} after ${visibilityTimeout}ms`, { cause })
  } finally {
    clearTimeout(timeout)
  }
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
      current = await waitForPublication(name, version, inspect)
    }

    if (current.integrity !== integrity) {
      throw new Error(`Registry integrity mismatch for @liva-ui/${name}@${version}`)
    }
    if (current.latest !== version) {
      throw new Error(`Registry latest mismatch for @liva-ui/${name}@${version}: ${current.latest}`)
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
