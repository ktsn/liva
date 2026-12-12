/** Gets a cached record, initializing it only on its first lookup. */
export function getOrAdd<Key, Value>(
  map: { get(key: Key): Value | undefined; set(key: Key, value: Value): unknown },
  key: Key,
  create: () => Value,
): Value {
  const previous = map.get(key)

  if (previous !== undefined) {
    return previous
  }

  const value = create()
  map.set(key, value)
  return value
}
