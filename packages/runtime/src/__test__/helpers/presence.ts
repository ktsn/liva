import type { RuntimeAssembly } from './assembly.ts'

/** Collects actual executor captures; browser endpoints remain private to their owner. */
export function capturePresence(
  instance: RuntimeAssembly,
  phase: 'enter' | 'leave',
  names: readonly string[],
  options?: Parameters<RuntimeAssembly['capturePresence']>[2],
) {
  return [instance.capturePresence(phase, names, options)]
}
