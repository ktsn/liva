import { compile, inlineBlock, type Diagnostic, type SourceRange } from './compiler.ts'
import { analyzePresence } from './presence.ts'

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

  return diagnostics
}
