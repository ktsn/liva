import { execFileSync } from 'node:child_process'

const title =
  /^(feat|fix|build|chore|ci|docs|perf|refactor|revert|style|test)(?:\([a-z0-9-]+\))?(!)?: [a-z][^\r\n]*$/

function migrationLine(body: string) {
  const lines = body.split(/\r?\n/).filter((line) => line.startsWith('BREAKING CHANGE:'))
  if (!lines.length) {
    return undefined
  }
  const migration = lines[0].match(/^BREAKING CHANGE: (\S.*)$/)?.[1]
  if (lines.length !== 1 || !migration) {
    throw new Error('Provide one BREAKING CHANGE: migration line')
  }
  return migration
}

export function validateTitle(subject: string, body: string) {
  const match = title.exec(subject)
  if (!match || subject.endsWith('.') || subject !== subject.trim()) {
    throw new Error('Use a Conventional Commit PR title as described in CONTRIBUTING.md')
  }
  if (Boolean(match[2]) !== Boolean(migrationLine(body))) {
    throw new Error('Breaking changes require both ! and a BREAKING CHANGE: migration line')
  }
}

export function notesSince(tag: string | undefined) {
  if (!tag) {
    return { minor: false, markdown: 'Initial public release of Liva for Vue 3 and Vite.' }
  }
  const log = execFileSync(
    'git',
    ['log', '--first-parent', '--format=%s%x00%b%x00', tag + '..HEAD'],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\0')
  const breaking = []
  const changes = []
  let minor = false
  for (let i = 0; i < log.length - 1; i += 2) {
    const subject = log[i].trim()
    const migration = migrationLine(log[i + 1])
    const match = title.exec(subject)
    if (match?.[2] || migration) {
      if (!migration) {
        throw new Error('Missing migration guidance for ' + subject)
      }
      breaking.push('- ' + subject + '\n  - ' + migration)
      minor = true
    } else {
      changes.push('- ' + subject)
      if (match?.[1] === 'feat') {
        minor = true
      }
    }
  }
  const markdown = [
    ...(breaking.length ? ['## Breaking changes and migration', ...breaking, ''] : []),
    '## Changes',
    ...changes,
  ].join('\n')
  return { minor, markdown }
}

if (process.argv[2] === 'check-title') {
  validateTitle(process.env.PR_TITLE ?? '', process.env.PR_BODY ?? '')
}
