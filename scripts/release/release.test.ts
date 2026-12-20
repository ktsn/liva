import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { affectsPackages, nextVersion, plan } from './plan.ts'
import { assertOwner, pendingRelease } from './candidate.ts'
import { archivePath, publishAll } from './publish.ts'

await test('packaging and version planning scripts affect releases', () => {
  assert(affectsPackages('scripts/package.ts'))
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

await test('skip unchanged releases and retain intervening subjects and migrations', () => {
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
    assert.match(candidate.notes, /Use the new import\.[\s\S]*show example/)
    git('tag', 'v0.1.0-alpha.3')
    git('mv', 'package.json', 'sample.json')
    git('commit', '-m', 'build: move manifest')
    assert.equal(plan()?.version, '0.1.0-alpha.4')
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

await test('resume verified publications in order and stop on registry mismatches', async () => {
  const version = '0.1.0-alpha.0'
  const archives = Object.fromEntries(
    ['runtime', 'vue', 'editor', 'vite'].map((name) => [name, { file: name, integrity: name }]),
  )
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
  assert.deepEqual([...published.keys()], ['runtime', 'vue', 'editor', 'vite'])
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
