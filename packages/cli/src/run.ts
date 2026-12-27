import { readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { check, format, type Diagnostic } from '@liva-ui/compiler'
import { discover } from './discover.ts'

const help = `Usage:
  liva fmt [--check] [files or directories...]
  liva fmt [--check] -
  liva check [--json] [files or directories...]
  liva --help | --version

Paths default to the current directory. fmt writes .liv and .vue files in place.
Use --check to report differences without writing, or - for standalone stdin.
Both fmt modes leave valid unsupported inputs unchanged and report skips on
stderr. Skips alone succeed. Errors, no inputs and --check differences fail.`

function locate(path: string, bytes: Buffer, diagnostic: Diagnostic, bom: number) {
  const { start, end } = diagnostic.range
  const lines = bytes
    .subarray(bom, bom + start)
    .toString()
    .split(/\r\n?|\n/)
  return {
    ...diagnostic,
    path,
    line: lines.length,
    column: lines.at(-1)!.length + 1,
    range: { start: start + bom, end: end + bom },
    related: diagnostic.related?.map((range) => ({
      start: range.start + bom,
      end: range.end + bom,
    })),
  }
}

/** Valid unsupported files count as inputs and succeed unchanged.
 * Return 1 for diagnostics, drift or no inputs, 2 for usage or I/O
 * failures. stdin is a file descriptor or path to a standalone Liva input.
 */
export function run(argv: string[], stdin: number | string = 0) {
  const [command, ...args] = argv
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log(help)
    return 0
  }
  if (command === '--version' || command === '-v') {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    console.log(manifest.version)
    return 0
  }

  const json = command === 'check' && args.includes('--json')
  const dryRun = command === 'fmt' && args.includes('--check')
  const paths = args.filter((arg) => !(json && arg === '--json') && !(dryRun && arg === '--check'))
  const pipe = paths.includes('-')
  if (
    (command !== 'check' && command !== 'fmt') ||
    paths.some((path) => path.startsWith('-') && path !== '-') ||
    (pipe && (paths.length !== 1 || command !== 'fmt'))
  ) {
    console.error(help)
    return 2
  }

  const errors: string[] = []
  const diagnostics: ReturnType<typeof locate>[] = []
  const files = pipe ? ['-'] : discover(paths.length ? paths : ['.'], errors)
  let count = 0
  let skipped = 0
  let failed = false

  for (const file of files) {
    const path = pipe ? '-' : relative(process.cwd(), file)
    const kind = file.endsWith('.vue') ? 'vue' : 'liv'
    let bytes: Buffer
    let source: string
    try {
      bytes = readFileSync(pipe ? stdin : file)
      source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch (error) {
      errors.push(`${path}: ${String(error)}`)
      continue
    }

    const bom = bytes.length - Buffer.byteLength(source)
    const report = (items: Diagnostic[]) => {
      count++
      for (const diagnostic of items) {
        diagnostics.push(locate(path, bytes, diagnostic, bom))
        failed ||= diagnostic.severity === 'error'
      }
    }

    if (command === 'check') {
      const items = check(source, kind)
      if (items) {
        report(items)
      }
      continue
    }

    const result = format(source, kind)
    if (!result) {
      continue
    }

    if (result.status === 'invalid') {
      report(result.diagnostics)
    } else {
      count++
      if (result.status === 'unsupported') {
        console.error(`${path}: skipped: ${result.reason}`)
        skipped++
      }
    }

    if (dryRun) {
      if (result.source !== source) {
        console.log(path)
        failed = true
      }
    } else if (pipe) {
      process.stdout.write((bom ? '\uFEFF' : '') + result.source)
    } else if (result.source !== source) {
      try {
        writeFileSync(file, (bom ? '\uFEFF' : '') + result.source)
      } catch (error) {
        errors.push(String(error))
      }
    }
  }

  if (skipped) {
    console.error(`Skipped ${skipped} of ${count} Liva inputs.`)
  }

  const ioFailure = errors.length > 0
  if (!count && !ioFailure) {
    errors.push('No applicable Liva files found')
    failed = true
  }

  if (json) {
    console.log(JSON.stringify({ files: count, diagnostics, errors }))
  } else {
    for (const { path, line, column, code, message } of diagnostics) {
      console.error(`${path}:${line}:${column}: ${code}: ${message}`)
    }
    for (const error of errors) {
      console.error(error)
    }
  }

  return ioFailure ? 2 : failed ? 1 : 0
}
