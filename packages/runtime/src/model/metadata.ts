/** Defines a non-enumerable, non-writable, non-configurable symbol property on first attachment. */
export function defineMetadata(target: object, key: symbol, value: unknown): void {
  Object.defineProperty(target, key, { value })
}
