import { compile, inlineBlock, type Diagnostic, type SourceRange } from './compiler.ts'
import { analyzePresence } from './presence.ts'
import * as wasm from '../wasm/liva_wasm.js'

export { analyzePresence, directive, argument, keyOf } from './presence.ts'

export {
  applyEdits,
  compile,
  compileSfc,
  diagnosticLocation,
  hasErrors,
  hash,
  hasLivaBlock,
  type Compilation,
  type Diagnostic,
  type SourceRange,
  type SourceSnapshot,
} from './compiler.ts'

/** Check a standalone body or Vue component. Returns null for unrelated Vue
 * files. Diagnostic ranges are half-open UTF-8 byte offsets in the original file.
 */
export function check(source: string, kind: 'liv' | 'vue' = 'liv'): Diagnostic[] | null {
  return inspect(source, kind)?.diagnostics ?? null
}

function inspect(source: string, kind: 'liv' | 'vue') {
  if (kind === 'liv') {
    return { block: source, blockStart: 0, diagnostics: compile(source).diagnostics }
  }

  const body = inlineBlock(source)
  if (!body) {
    return null
  }

  if ('code' in body) {
    return { diagnostics: [body] }
  }

  const absolute = ({ start, end }: SourceRange) => ({
    start: start + body.blockStart,
    end: end + body.blockStart,
  })
  const result = compile(body.block)
  const diagnostics: Diagnostic[] = result.diagnostics.map((diagnostic) => ({
    ...diagnostic,
    range: absolute(diagnostic.range),
    related: diagnostic.related?.map(absolute),
  }))

  if (!diagnostics.some((item) => item.severity === 'error')) {
    const plan = analyzePresence(source, result.definitions)
    if (plan.message !== undefined) {
      const start = Buffer.byteLength(source.slice(0, plan.loc.offset))
      diagnostics.push({
        code: 'vue.presence',
        severity: 'error',
        message: plan.message,
        range: { start, end: start },
      })
    }
  }

  return { ...body, diagnostics }
}

export type FormatResult =
  | { status: 'formatted'; source: string }
  | { status: 'invalid'; source: string; diagnostics: Diagnostic[] }
  | { status: 'unsupported'; source: string; reason: string }

/** Format a standalone file or the single inline body of a Vue component.
 * Invalid and unsupported results retain the original source. Unrelated
 * Vue files return null. This operation never writes to disk.
 */
export function format(source: string, kind: 'liv' | 'vue' = 'liv'): FormatResult | null {
  const document = inspect(source, kind)
  if (!document) {
    return null
  }

  const { block, blockStart, diagnostics } = document
  if (block === undefined || diagnostics.some((item) => item.severity === 'error')) {
    return { status: 'invalid', source, diagnostics }
  }

  // The same Rust parser already reported syntax errors during inspection.
  const result: { source: string; reason?: string } = JSON.parse(wasm.format(block))
  if (result.reason) {
    return { status: 'unsupported', source, reason: result.reason }
  }

  if (kind === 'liv') {
    return { status: 'formatted', source: result.source }
  }

  const bytes = Buffer.from(source)
  const before = bytes.subarray(0, blockStart).toString()
  const after = bytes.subarray(blockStart + Buffer.byteLength(block)).toString()
  // A one-line body has no newline convention of its own.
  const newline = /\r\n?|\n/.exec(block)?.[0] ?? /\r\n?|\n/.exec(source)?.[0] ?? '\n'
  const text = result.source.replace(/\r\n?|\n/g, newline).trimEnd()
  const body = text ? newline + text + newline : ''
  return { status: 'formatted', source: before + body + after }
}
