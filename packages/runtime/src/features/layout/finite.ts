/** Checks projection and paint components without coercing non-numeric values. */
export function allFinite(values: readonly number[]): boolean {
  return values.every(Number.isFinite)
}
