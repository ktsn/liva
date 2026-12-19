import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

interface Release {
  id: number
  name: string | null
  draft: boolean
  tag_name: string
  target_commitish: string
}

export function pendingRelease(releases: Release[]) {
  const pending = releases.filter(
    (r): r is Release & { name: string } =>
      r.draft && r.name !== null && r.name.startsWith('npm-candidate-'),
  )
  if (pending.length > 1) {
    throw new Error('Multiple npm candidates require investigation')
  }
  if (!pending.length) {
    return undefined
  }
  const [release] = pending
  const match = /^npm-candidate-(\d+)$/.exec(release.name)
  const version = /^v(0\.\d+\.\d+(?:-(?:alpha|beta)\.\d+)?)$/.exec(release.tag_name)
  if (!match || !version) {
    throw new Error('Malformed npm candidate')
  }
  return { run: match[1], version: version[1], sha: release.target_commitish, id: release.id }
}

export function assertOwner(candidate: { run: string; sha: string }, run: string, sha: string) {
  if (candidate.run !== run || candidate.sha !== sha) {
    throw new Error('Another commit or run already owns this release')
  }
}

if (process.argv[2] === 'pending' || process.argv[2] === 'reserve') {
  const { GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_RUN_ID, GITHUB_SHA } = process.env
  if (!GITHUB_REPOSITORY || !GITHUB_OUTPUT || !GITHUB_RUN_ID || !GITHUB_SHA) {
    throw new Error('Missing GitHub Actions release environment')
  }
  const pages = execFileSync(
    'gh',
    [
      'api',
      '--paginate',
      'repos/' + GITHUB_REPOSITORY + '/releases',
      '--jq',
      '.[] | select(.draft) | {id,name,draft,tag_name,target_commitish} | @json',
    ],
    { encoding: 'utf8' },
  )
  const candidate = pendingRelease(
    pages
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  )
  if (candidate) {
    if (process.argv[2] === 'reserve') {
      assertOwner(candidate, GITHUB_RUN_ID, GITHUB_SHA)
    }
    appendFileSync(
      GITHUB_OUTPUT,
      'run=' + candidate.run + '\nversion=' + candidate.version + '\nid=' + candidate.id + '\n',
    )
  }
}
