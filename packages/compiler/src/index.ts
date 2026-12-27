import { compile, inlineBlock, type Diagnostic, type SourceRange } from './compiler.ts'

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
  if (kind === 'liv') {
    return compile(source).diagnostics
  }

  const body = inlineBlock(source)
  if (!body) {
    return null
  }

  if ('code' in body) {
    return [body]
  }

  const absolute = ({ start, end }: SourceRange) => ({
    start: start + body.blockStart,
    end: end + body.blockStart,
  })
  return compile(body.block).diagnostics.map((diagnostic) => ({
    ...diagnostic,
    range: absolute(diagnostic.range),
    related: diagnostic.related?.map(absolute),
  }))
}
