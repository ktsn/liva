import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { notesSince } from './notes.ts'

// Change by PR when graduating to beta or stable.
const channel = 'alpha'
const releaseTag = /^v0\.(\d+)\.(\d+)(?:-(alpha|beta)\.(\d+))?$/
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()

export function nextVersion(
  tag: string | undefined,
  minor: boolean,
  stage: 'alpha' | 'beta' | 'stable' = channel,
) {
  if (!tag) {
    return '0.1.0-alpha.0'
  }
  const match = tag.match(releaseTag)
  if (!match) {
    throw new Error('Invalid release tag ' + tag)
  }
  const [, feature, patch, previous = 'stable', iteration] = match
  const stages = ['alpha', 'beta', 'stable']
  if (stages.indexOf(previous) > stages.indexOf(stage)) {
    throw new Error('Release channel cannot go backwards')
  }
  const base = '0.' + feature + '.' + patch
  if (stage !== 'stable') {
    return base + '-' + stage + '.' + (previous === stage ? Number(iteration) + 1 : 0)
  }
  if (previous !== 'stable') {
    return base
  }
  return minor ? '0.' + (Number(feature) + 1) + '.0' : '0.' + feature + '.' + (Number(patch) + 1)
}

export function affectsPackages(path: string) {
  if (
    /^crates\/[^/]+\/(?:tests|examples|benches)\//.test(path) ||
    /\.(?:test|spec)\.[jt]s$|\/(?:__test__|__tests__)\//.test(path)
  ) {
    return false
  }
  return /^(?:packages\/(?:runtime|vite|vue|editor|compiler|cli)\/|crates\/(?:liva_compiler|liva_formatter|liva_sfc|liva_syntax|liva_wasm)\/|scripts\/(?:build-wasm.sh|package\.ts|release\/plan\.ts)$|(?:LICENSE|Cargo.lock|Cargo.toml|rust-toolchain.toml|pnpm-lock.yaml|pnpm-workspace.yaml|package.json|\.node-version|tsconfig.json)$)/.test(
    path,
  )
}

export function plan(force = false) {
  const nearest = git(
    'describe',
    '--first-parent',
    '--tags',
    '--always',
    '--abbrev=0',
    '--match',
    'v0.[0-9]*',
  )
  const tag = releaseTag.test(nearest) ? nearest : undefined
  if (
    tag &&
    !force &&
    !git('diff', '--no-renames', '--name-only', tag, 'HEAD').split('\n').some(affectsPackages)
  ) {
    return undefined
  }
  const notes = notesSince(tag)
  return { tag, version: nextVersion(tag, notes.minor), notes: notes.markdown }
}

// A missing npm version is only expected for a newly public workspace.
function baseline(tag: string | undefined) {
  if (!tag) {
    return null
  }

  const packages = git('ls-tree', '-r', '--name-only', tag, 'packages')
    .split('\n')
    .filter((path) => /^packages\/[^/]+\/package\.json$/.test(path))
    .map((path) => JSON.parse(git('show', tag + ':' + path)))
    .filter((manifest) => !manifest.private)
    .map((manifest) => manifest.name)

  return { version: tag.slice(1), packages }
}

if (process.argv[2] === 'plan') {
  const { GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env
  if (!GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY) {
    throw new Error('Missing GitHub Actions output paths')
  }
  const candidate = plan(process.env.DRY_RUN === 'true')
  if (candidate) {
    appendFileSync(GITHUB_OUTPUT, 'version=' + candidate.version + '\n')
    appendFileSync(GITHUB_OUTPUT, 'baseline=' + JSON.stringify(baseline(candidate.tag)) + '\n')
    writeFileSync('notes.md', candidate.notes)
    appendFileSync(GITHUB_STEP_SUMMARY, '# v' + candidate.version + '\n\n' + candidate.notes + '\n')
  } else {
    appendFileSync(GITHUB_STEP_SUMMARY, 'No distribution changes.\n')
  }
}
