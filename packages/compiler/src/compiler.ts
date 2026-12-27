import * as wasm from '../wasm/liva_wasm.js'
import { createHash } from 'node:crypto'
import { parse } from '@vue/compiler-sfc'
import { isArrayOf, isDefinition, isRecord, type Definition } from '@liva-ui/runtime'

export interface SourceRange {
  start: number
  end: number
}
export interface Diagnostic {
  code: string
  severity: string
  message: string
  range: SourceRange
  related?: SourceRange[]
}
export interface Mapping {
  locals?: string[]
  kind: 'block' | 'value' | 'layout' | 'layout-value'
  range: SourceRange
}
export interface Compilation {
  schemaVersion: 3
  definitions: Definition[]
  diagnostics: Diagnostic[]
  mappings?: Record<string, Mapping>
}
interface SourceCoordinates {
  source: string
  /** UTF-8 byte offset of the start of the Liva block within the SFC. */
  blockStart: number
}

export interface SourceSnapshot extends SourceCoordinates {
  block: string
  hash: string
  result: Compilation
}

/** Compile a standalone Liva body. Development output includes editor mappings.
 * All ranges are half-open UTF-8 byte offsets relative to the supplied body.
 */
export function compile(source: string, development = false): Compilation {
  const result: unknown = JSON.parse(wasm.compile(source, development))

  /* v8 ignore if -- @preserve: The bundled Rust compiler produces this schema; invalid output requires mocking its ABI. */
  if (!isCompilation(result)) {
    throw new Error('Unsupported Liva compiler schema')
  }

  return result
}

/** SHA-256 hex digest used to detect changes to a source snapshot. */
export function hash(source: string): string {
  return createHash('sha256').update(source).digest('hex')
}

/** Require Vue and Vize to agree before handing a range to a writer. */
export function inlineBlock(source: string) {
  const range: SourceRange | Diagnostic | null = JSON.parse(wasm.inlineBlock(source))
  const { descriptor } = parse(source, { ignoreEmpty: false, sourceMap: false })

  if (range && 'code' in range) {
    return range
  }

  const blocks = descriptor.customBlocks.filter((block) => block.type === 'liva')
  if (!range && !blocks.length) {
    return null
  }

  const block = blocks[0]
  if (
    !range ||
    blocks.length !== 1 ||
    'src' in block.attrs ||
    range.start !== Buffer.byteLength(source.slice(0, block.loc.start.offset)) ||
    range.end !== Buffer.byteLength(source.slice(0, block.loc.end.offset))
  ) {
    const offset = range?.start ?? Buffer.byteLength(source.slice(0, block.loc.start.offset))
    return {
      code: 'sfc.boundary',
      severity: 'error',
      message: 'Vue and Vize disagree on the inline <liva> block',
      range: { start: offset, end: offset },
    } satisfies Diagnostic
  }

  return { block: block.content, blockStart: range.start }
}

/** Compile one inline block. Invalid Vue structure or ambiguous boundaries
 * throw. Liva diagnostics in the snapshot are relative to the block body.
 */
export function compileSfc(source: string, filename: string, development: boolean): SourceSnapshot {
  // Vue ignores empty scripts during builds. Retaining empty custom blocks
  // for range verification must not change script validation.
  const { errors } = parse(source, { filename })
  if (errors.length) {
    throw new Error(`Invalid Vue SFC: ${errors.map(String).join('\n')}`)
  }

  const body = inlineBlock(source)
  if (!body || 'code' in body) {
    throw new Error(body?.message ?? 'Expected exactly one inline <liva> block')
  }

  return {
    source,
    ...body,
    hash: hash(source),
    result: compile(body.block, development),
  }
}

/** Map a body diagnostic to a one-based SFC line and zero-based UTF-16 column. */
export function diagnosticLocation(snapshot: SourceCoordinates, diagnostic: Diagnostic) {
  const before = Buffer.from(snapshot.source)
    .subarray(0, snapshot.blockStart + diagnostic.range.start)
    .toString()
  const lines = before.split('\n')
  return { line: lines.length, column: lines.at(-1)!.length }
}

/** Whether compilation reported at least one error. */
export function hasErrors(snapshot: SourceSnapshot): boolean {
  return snapshot.result.diagnostics.some((d) => d.severity === 'error')
}

/** Detect a Vue custom block for build discovery without validating its contents. */
export function hasLivaBlock(source: string, filename: string): boolean {
  return parse(source, { filename }).descriptor.customBlocks.some((block) => block.type === 'liva')
}

/** Apply editor operations to a standalone body in memory. Invalid edits throw. */
export function applyEdits(
  source: string,
  edits: unknown,
): { source: string; compilation: Compilation } {
  const result: unknown = JSON.parse(wasm.applyEdits(source, JSON.stringify(edits)))

  if (isRecord(result) && typeof result.error === 'string') {
    throw new Error(result.error)
  }

  /* v8 ignore if -- @preserve: Successful Rust edits return source and compilation together by construction. */
  if (
    !isRecord(result) ||
    typeof result.source !== 'string' ||
    !isCompilation(result.compilation)
  ) {
    throw new Error('Invalid Liva edit result')
  }
  return { source: result.source, compilation: result.compilation }
}

/* v8 ignore next -- @preserve: ABI assertions inspect only bundled Rust output, not user input. */
function isRange(value: unknown): value is SourceRange {
  return isRecord(value) && typeof value.start === 'number' && typeof value.end === 'number'
}

/* v8 ignore next -- @preserve: ABI assertions inspect only bundled Rust output, not user input. */
function isDiagnostic(value: unknown): value is Diagnostic {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    typeof value.severity === 'string' &&
    typeof value.message === 'string' &&
    isRange(value.range) &&
    (value.related === undefined || isArrayOf(value.related, isRange))
  )
}

/* v8 ignore next -- @preserve: ABI assertions inspect only bundled Rust output, not user input. */
function isMapping(value: unknown): value is Mapping {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    ['block', 'value', 'layout', 'layout-value'].includes(value.kind) &&
    (value.locals === undefined || isArrayOf(value.locals, (name) => typeof name === 'string')) &&
    isRange(value.range)
  )
}

/* v8 ignore next -- @preserve: ABI assertions inspect only bundled Rust output, not user input. */
function isCompilation(value: unknown): value is Compilation {
  return (
    isRecord(value) &&
    value.schemaVersion === 3 &&
    isArrayOf(value.definitions, isDefinition) &&
    isArrayOf(value.diagnostics, isDiagnostic) &&
    (value.mappings === undefined ||
      (isRecord(value.mappings) && Object.values(value.mappings).every(isMapping)))
  )
}
