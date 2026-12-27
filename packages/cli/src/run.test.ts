import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as compiler from '@liva-ui/compiler'
import { run } from './run.ts'

const source = 'motion a{layer base{opacity:1}}'
const formatted = 'motion a {\n  layer base {\n    opacity: 1\n  }\n}'
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liva-run-'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function file(name: string, text: string | Buffer) {
  const path = join(root, name)
  writeFileSync(path, text)
  return path
}

it('displays the installed version from the executable', async () => {
  const argv = process.argv
  const previous = process.exitCode
  try {
    process.argv = ['node', 'liva', '--version']
    await import('./index.ts')
    expect(process.exitCode).toBe(0)
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^\d+\.\d+\.\d+/))
  } finally {
    process.argv = argv
    process.exitCode = previous
  }
})

it('explains usage and refuses incompatible options before modifying files', () => {
  const path = file('example.liv', source)
  expect(run(['--help'])).toBe(0)
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('fmt'))
  for (const args of [
    ['fmt', '--write', path],
    ['check', '--allow-empty'],
    ['fmt', '-', path],
    ['check', '-'],
    ['other'],
  ]) {
    expect(run(args)).toBe(2)
  }
  expect(readFileSync(path, 'utf8')).toBe(source)
})

it('honors parent ignores, nested exceptions, ignored directories and symlinks', () => {
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'src', 'nested'))
  mkdirSync(join(root, 'src', 'generated'))
  mkdirSync(join(root, 'src', 'node_modules'))
  file('.gitignore', '*.liv\ngenerated/\n')
  file('src/.gitignore', '!keep.liv\n')
  const keep = file('src/keep.liv', source)
  const skip = file('src/drop.liv', source)
  file('src/nested/view.vue', '<template/>')
  file('src/generated/view.vue', '<liva>invalid</liva>')
  file('src/node_modules/view.vue', '<liva>invalid</liva>')
  symlinkSync(skip, join(root, 'src/nested/keep.liv'))

  expect(run(['fmt', join(root, 'src')])).toBe(0)
  expect(readFileSync(keep, 'utf8')).toBe(formatted)
  expect(readFileSync(skip, 'utf8')).toBe(source)

  expect(run(['fmt', skip])).toBe(0)
  expect(readFileSync(skip, 'utf8')).toBe(formatted)
})

it('uses Git case folding and shared excludes in a linked worktree', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  git('config', 'core.ignoreCase', 'true')
  git('config', 'core.excludesFile', file('excludes', 'global.liv\n'))
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.org',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  )
  git('worktree', 'add', '-q', '--detach', 'linked')

  file('.git/info/exclude', 'local.liv\n')
  file('linked/.gitignore', 'dist/\n')
  mkdirSync(join(root, 'linked/Dist'))
  mkdirSync(join(root, 'linked/sub'))
  const skipped = ['Dist/view.liv', 'global.liv', 'local.liv'].map((name) =>
    file('linked/' + name, source),
  )
  const included = file('linked/sub/keep.liv', source)

  expect(run(['fmt', join(root, 'linked')])).toBe(0)
  expect(readFileSync(included, 'utf8')).toBe(formatted)
  for (const path of skipped) {
    expect(readFileSync(path, 'utf8')).toBe(source)
  }
})

it('refuses to format a worktree when Git cannot resolve its excludes', () => {
  file('.git', 'gitdir: /nonexistent/liva-worktree')
  const path = file('sample.liv', source)
  expect(run(['fmt', root])).toBe(2)
  expect(readFileSync(path, 'utf8')).toBe(source)
})

it('leaves a nested repository intact when Git is unavailable', () => {
  mkdirSync(join(root, 'project/.git'), { recursive: true })
  const path = file('project/file.liv', source)
  vi.stubEnv('PATH', root)

  expect(run(['fmt', root])).toBe(2)
  expect(readFileSync(path, 'utf8')).toBe(source)
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ENOENT'))
})

it('checks the current directory by default, and fails for zero applicable inputs', () => {
  file('Plain.vue', '<template/>')
  vi.spyOn(process, 'cwd').mockReturnValue(root)

  expect(run(['check'])).toBe(1)
  expect(run(['fmt'])).toBe(1)
  expect(run(['fmt', '--check'])).toBe(1)
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No applicable'))
  file('test.liv', source)
  expect(run(['check'])).toBe(0)
})

it('counts unsupported inputs without masking drift or rewriting skipped documents', () => {
  const body = 'motion b{layer base{opacity:1 @tween()}}'
  const text = '\uFEFF' + source + '\r\n' + body
  const component = '<template>雪</template>\r\n<liva>' + body + '</liva>\r\n<style/>'
  const standalone = file('mixed.liv', text)
  const vue = file('view.vue', component)

  expect(run(['fmt', '--check', root])).toBe(0)
  expect(console.error).toHaveBeenCalledWith('Skipped 2 of 2 Liva inputs.')
  expect(console.log).not.toHaveBeenCalled()
  expect(run(['fmt', root])).toBe(0)

  const drift = file('drift.liv', source)
  expect(run(['fmt', '--check', root])).toBe(1)
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('drift.liv'))
  expect(readFileSync(drift, 'utf8')).toBe(source)

  expect(run(['fmt', root])).toBe(0)
  expect(console.error).toHaveBeenCalledWith('Skipped 2 of 3 Liva inputs.')
  expect(readFileSync(drift, 'utf8')).toBe(formatted)
  expect(readFileSync(standalone, 'utf8')).toBe(text)
  expect(readFileSync(vue, 'utf8')).toBe(component)
  expect(run(['fmt', '--check', root])).toBe(0)
})

it('keeps skip reports off the stdout source stream', () => {
  const text = '\uFEFF/* note */' + source
  const input = file('input.liv', text)
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)

  expect(run(['fmt', '-'], input)).toBe(0)
  expect(stdout).toHaveBeenCalledExactlyOnceWith(text)
  expect(console.error).toHaveBeenCalledWith('Skipped 1 of 1 Liva inputs.')
})

it('propagates internal formatter errors without rewriting the input', () => {
  const path = file('valid.liv', source)
  const failure = new Error('formatter failed')
  vi.spyOn(compiler, 'format').mockImplementation(() => {
    throw failure
  })

  expect(() => run(['fmt', path])).toThrow(failure)
  expect(() => run(['fmt', '--check', path])).toThrow(failure)
  expect(readFileSync(path, 'utf8')).toBe(source)
})

it('reports drift without writes, then formats valid files alongside failed inputs', () => {
  const path = file('valid.liv', '\uFEFF' + source)
  const vue = file('view.vue', '<template/><liva>' + source + '</liva>')
  const broken = '/* note */motion {'
  const invalid = file('broken.liv', broken)
  const skipped = file('unsupported.liv', '/* hello */' + source)

  expect(run(['fmt', '--check', root])).toBe(1)
  expect(readFileSync(path, 'utf8')).toBe('\uFEFF' + source)
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('valid.liv'))

  expect(run(['fmt', root])).toBe(1)
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('syntax.'))
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unsupported comment'))
  expect(readFileSync(invalid, 'utf8')).toBe(broken)
  expect(readFileSync(skipped, 'utf8')).toBe('/* hello */' + source)
  expect(readFileSync(path, 'utf8')).toBe('\uFEFF' + formatted)
  expect(readFileSync(vue, 'utf8')).toBe('<template/><liva>\n' + formatted + '\n</liva>')
  expect(run(['fmt', '--check', path, vue])).toBe(0)
  expect(run(['fmt', '--check', root])).toBe(1)
  expect(run(['fmt', path])).toBe(0)
})

it('reports original byte ranges and one-based UTF-16 display positions once per file', () => {
  const text = '\uFEFF<template>雪😀</template>\r\n<liva>motion a {} motion a {}</liva>'
  const path = file('bad.vue', text)

  expect(run(['check', '--json', root, path])).toBe(1)
  const output = JSON.parse(vi.mocked(console.log).mock.calls[0][0])
  expect(output.files).toBe(1)
  expect(output.diagnostics).toContainEqual(
    expect.objectContaining({
      code: 'semantic.duplicate',
      line: 2,
      column: '<liva>motion a {} motion '.length + 1,
      range: expect.objectContaining({ start: Buffer.from(text).lastIndexOf('a {}') }),
      related: [expect.objectContaining({ start: Buffer.from(text).indexOf('a {}') })],
    }),
  )
})

it.each(['', '\uFEFF'])(
  'pipes standalone text without appending newlines for prefix %j',
  (prefix) => {
    const input = file('input.liv', prefix + source)
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(run(['fmt', '-'], input)).toBe(0)
    expect(stdout).toHaveBeenCalledWith(prefix + formatted)
    expect(readFileSync(input, 'utf8')).toBe(prefix + source)
  },
)

it('continues after unreadable inputs, invalid encodings and write errors', () => {
  const invalid = file('invalid.liv', Buffer.from([255]))
  const valid = file('valid.liv', source)
  const readonly = file('readonly.liv', source)
  chmodSync(readonly, 0o444)
  mkdirSync(join(root, 'broken', '.gitignore'), { recursive: true })

  expect(run(['fmt', '--check', invalid])).toBe(2)
  expect(run(['fmt', root, join(root, 'missing'), file('notes.txt', '')])).toBe(2)
  expect(readFileSync(invalid)).toEqual(Buffer.from([255]))
  expect(readFileSync(valid, 'utf8')).toBe(formatted)
  expect(readFileSync(readonly, 'utf8')).toBe(source)
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('readonly.liv'))
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('.gitignore'))
})
