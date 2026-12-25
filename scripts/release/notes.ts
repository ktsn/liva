import { execFileSync } from 'node:child_process'

const title =
  /^(feat|fix|build|chore|ci|docs|perf|refactor|revert|style|test)(?:\(([a-z0-9-]+)\))?(!)?: ([a-z][^\r\n]*)$/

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
  if (Boolean(match[3]) !== Boolean(migrationLine(body))) {
    throw new Error('Breaking changes require both ! and a BREAKING CHANGE: migration line')
  }
}

/** Version selection includes features and migrations even when omitted from the notes. */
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
  const migrations = []
  const changes: Record<'feat' | 'fix' | 'perf', string[]> = { feat: [], fix: [], perf: [] }
  let minor = false
  for (let i = 0; i < log.length - 1; i += 2) {
    const subject = log[i].trim()
    const migration = migrationLine(log[i + 1])
    const [, type, scope, breaking, summary] = title.exec(subject) ?? []
    if (breaking && !migration) {
      throw new Error('Missing migration guidance for ' + subject)
    }
    if (type === 'feat' || migration) {
      minor = true
    }

    if (
      (type === 'feat' || type === 'fix' || type === 'perf') &&
      scope !== 'deps' &&
      scope !== 'deps-dev'
    ) {
      const component = scope ? '**' + scope + '**: ' : ''
      const guidance = migration ? '\n  - **Breaking change:** ' + migration : ''
      changes[type].push('- ' + component + summary + guidance)
    } else if (migration) {
      const component = scope ? ' in ' + scope : ''
      const reference = subject.match(/ \(#\d+\)$/)?.[0] ?? ''
      migrations.push('**Breaking change' + component + '**' + reference + ': ' + migration)
    }
  }

  const sections: string[] = []
  function section(heading: string, items: string[]) {
    if (items.length) {
      sections.push('## ' + heading + '\n\n' + items.join('\n'))
    }
  }

  section('Features', changes.feat)
  section('Bug Fixes', changes.fix)
  section('Performance Improvements', changes.perf)
  if (!sections.length) {
    sections.push('No features, bug fixes, or performance improvements.')
  }

  return { minor, markdown: [...sections, ...migrations].join('\n\n') }
}

if (process.argv[2] === 'check-title') {
  validateTitle(process.env.PR_TITLE ?? '', process.env.PR_BODY ?? '')
}
