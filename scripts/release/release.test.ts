import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notesSince } from './notes.ts'
import { affectsPackages, nextVersion, plan } from './plan.ts'
import { assertOwner, pendingRelease } from './candidate.ts'
import { archivePath, publishAll } from './publish.ts'

await test('packaging and version planning scripts affect releases', () => {
  assert(affectsPackages('scripts/package.ts'))
  assert(affectsPackages('packages/compiler/src/index.ts'))
  assert(affectsPackages('packages/cli/src/index.ts'))
  assert(affectsPackages('crates/liva_sfc/src/lib.rs'))
  assert(affectsPackages('crates/liva_formatter/src/lib.rs'))
  assert(affectsPackages('scripts/release/plan.ts'))
  assert(!affectsPackages('scripts/release/release.test.ts'))
})

await test('channel transitions and 0.x version rules', () => {
  assert.equal(nextVersion(undefined, false), '0.1.0-alpha.0')
  assert.equal(nextVersion('v0.1.0-alpha.9', true), '0.1.0-alpha.10')
  assert.equal(nextVersion('v0.1.0-alpha.9', false, 'beta'), '0.1.0-beta.0')
  assert.equal(nextVersion('v0.1.0-beta.3', false, 'stable'), '0.1.0')
  assert.equal(nextVersion('v0.1.0', false, 'stable'), '0.1.1')
  assert.equal(nextVersion('v0.1.1', true, 'stable'), '0.2.0')
})

await test('skip unchanged releases and group user-facing changes without losing migrations', () => {
  const cwd = process.cwd()
  const repo = mkdtempSync(join(tmpdir(), 'liva-log-'))
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: repo },
    )
  try {
    process.chdir(repo)
    git('init', '-q')
    git('commit', '--allow-empty', '-m', 'build: prepare')
    git('tag', 'v0.1.0-alpha.2')
    assert.equal(plan(), undefined)
    mkdirSync('crates/liva_compiler/tests', { recursive: true })
    writeFileSync('crates/liva_compiler/tests/compiler.rs', '// test')
    writeFileSync('README.md', 'example')
    git('add', '.')
    git('commit', '-m', 'docs: show example (#1)')
    assert.equal(plan(), undefined)
    writeFileSync('package.json', '{}')
    git('add', '.')
    git('commit', '-m', 'feat!: rename (#2)', '-m', 'BREAKING CHANGE: Use the new import.')
    const candidate = plan()
    assert(candidate)
    assert.equal(candidate.version, '0.1.0-alpha.3')
    assert.equal(
      candidate.notes,
      '## Features\n\n- rename (#2)\n  - **Breaking change:** Use the new import.',
    )

    git('commit', '--allow-empty', '-m', 'perf(vue-3): reduce allocations (#3)')
    git('commit', '--allow-empty', '-m', 'fix: restore focus (#4)')
    git('commit', '--allow-empty', '-m', 'feat(editor): select transitions (#5)')

    assert.equal(
      plan()?.notes,
      `## Features

- **editor**: select transitions (#5)
- rename (#2)
  - **Breaking change:** Use the new import.

## Bug Fixes

- restore focus (#4)

## Performance Improvements

- **vue-3**: reduce allocations (#3)`,
    )

    git('tag', 'v0.1.0-alpha.3')
    git('mv', 'package.json', 'sample.json')
    git('commit', '-m', 'build: move manifest')
    for (const subject of [
      'test: cover playback',
      'refactor: simplify parsing',
      'chore: clean up',
      'fix(deps): update vite-plus (#6)',
      'fix(deps-dev): update types',
      'unclassified change',
    ]) {
      git('commit', '--allow-empty', '-m', subject)
    }

    assert.deepEqual(plan(), {
      tag: 'v0.1.0-alpha.3',
      version: '0.1.0-alpha.4',
      notes: 'No features, bug fixes, or performance improvements.',
    })
    assert.equal(notesSince('v0.1.0-alpha.3').minor, false)

    git(
      'commit',
      '--allow-empty',
      '-m',
      'refactor(vue)!: remove alias (#42)',
      '-m',
      'BREAKING CHANGE: Use v-liva.',
    )
    assert.deepEqual(notesSince('v0.1.0-alpha.3'), {
      minor: true,
      markdown:
        'No features, bug fixes, or performance improvements.\n\n**Breaking change in vue** (#42): Use v-liva.',
    })

    git(
      'commit',
      '--allow-empty',
      '-m',
      'fix(runtime)!: change timing (#43)',
      '-m',
      'BREAKING CHANGE: Set the duration.',
    )
    assert.equal(
      plan()?.notes,
      '## Bug Fixes\n\n- **runtime**: change timing (#43)\n  - **Breaking change:** Set the duration.\n\n**Breaking change in vue** (#42): Use v-liva.',
    )

    git('commit', '--allow-empty', '-m', 'fix(runtime)!: change timing')
    assert.throws(() => plan(), /Missing migration guidance/)
  } finally {
    process.chdir(cwd)
    rmSync(repo, { recursive: true, force: true })
  }
})

await test('npm publish reads the release tarball without invoking Git', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'liva-publish-'))
  try {
    mkdirSync(join(cwd, 'artifacts'))
    const version = '0.1.0-alpha.1'
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@liva-ui/runtime', version }))
    const packed = execFileSync(
      'npm',
      ['pack', '--ignore-scripts', '--pack-destination=artifacts', '--json'],
      { cwd, encoding: 'utf8' },
    )

    const file = archivePath('runtime', version)
    const result = execFileSync(
      'npm',
      [
        'publish',
        file,
        '--tag=latest',
        '--access=public',
        '--dry-run',
        '--json',
        '--offline',
        '--ignore-scripts',
        '--registry=http://127.0.0.1:1/',
        '--git=disabled-for-test',
      ],
      { cwd, encoding: 'utf8' },
    )

    const [archive] = JSON.parse(packed)
    assert.equal(JSON.parse(result)[archive.name].integrity, archive.integrity)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

const version = '0.1.0-alpha.0'
const archives = Object.fromEntries(
  ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli'].map((name) => [
    name,
    { file: name, integrity: name },
  ]),
)

await test('a delayed publication blocks the next upload without resending', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const sent: string[] = []
  const inspect = async (name: string) => {
    if (!sent.includes(name) || Date.now() < 96_000) {
      return undefined
    }
    return { integrity: name, latest: version }
  }

  const result = publishAll(version, archives, inspect, (name) => sent.push(name))
  for (let i = 0; i < 10; i++) {
    await nextTurn()
    assert.deepEqual(sent, ['runtime'])
    t.mock.timers.tick(10_000)
  }
  await result
  assert.deepEqual(sent, ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli'])
})

await test('an accepted upload that stays invisible times out without resending', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const sent: string[] = []
  const result = publishAll(
    version,
    archives,
    async () => undefined,
    (name) => sent.push(name),
  )
  await nextTurn()
  t.mock.timers.tick(300_000)
  await assert.rejects(result, /Timed out waiting for @liva-ui\/runtime@0\.1\.0-alpha\.0/)
  assert.deepEqual(sent, ['runtime'])
})

await test('the publication deadline aborts an in-flight registry read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent: string[] = []
  let signal: AbortSignal | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (!sent.length) {
      return new Response(null, { status: 404 })
    }

    signal = init.signal ?? undefined
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal?.reason))
    })
  })

  const result = publishAll(version, archives, undefined, (name) => sent.push(name))
  await nextTurn()
  assert(signal)
  t.mock.timers.tick(300_000)
  assert(signal.aborted)
  await assert.rejects(result, /Timed out waiting for @liva-ui\/runtime/)
  assert.deepEqual(sent, ['runtime'])
})

await test('stop immediately on a conflicting publication or a registry error', async () => {
  for (const failure of ['integrity', 'latest', 'forbidden']) {
    const sent: string[] = []
    let reads = 0
    const inspect = async () => {
      if (++reads === 1) {
        return undefined
      }
      if (failure === 'forbidden') {
        throw new Error('forbidden')
      }
      return { integrity: 'runtime', latest: version, [failure]: 'different' }
    }

    await assert.rejects(
      publishAll(version, archives, inspect, (name) => sent.push(name)),
      new RegExp(failure),
    )
    assert.equal(reads, 2)
    assert.deepEqual(sent, ['runtime'])
  }
})

await test('resume verified publications in order and stop on registry mismatches', async () => {
  const published = new Map<string, { integrity: string; latest: string }>()
  const inspect = (name: string) => Promise.resolve(published.get(name))
  const send = (name: string) => {
    assert(!published.has(name))
    published.set(name, { integrity: name, latest: version })
  }
  await assert.rejects(
    publishAll(version, archives, inspect, (name) => {
      if (name === 'editor') {
        throw new Error('offline')
      }
      send(name)
    }),
    /offline/,
  )
  assert.deepEqual([...published.keys()], ['runtime', 'vue'])
  const vue = published.get('vue')
  assert(vue)
  vue.integrity = 'different'
  await assert.rejects(publishAll(version, archives, inspect, send), /mismatch/)
  assert.equal(published.size, 2)
  vue.integrity = 'vue'
  await publishAll(version, archives, inspect, send)
  assert.deepEqual([...published.keys()], ['runtime', 'vue', 'editor', 'compiler', 'vite', 'cli'])
})

await test('a full rerun resumes only its own draft and a stale failed job cannot replace it', () => {
  const release = {
    name: 'npm-candidate-123',
    draft: true,
    tag_name: 'v0.1.0-alpha.1',
    id: 5,
    target_commitish: 'original',
  }
  const pending = pendingRelease([release])
  assert(pending)
  assertOwner(pending, '123', 'original')
  assert.equal(pending.version, '0.1.0-alpha.1')
  assert.throws(() => assertOwner(pending, '121', 'original'))
  assert.throws(() => assertOwner(pending, '123', 'different'))
  assert.throws(() => pendingRelease([release, release]))
  assert.equal(pendingRelease([{ ...release, draft: false }]), undefined)
})
