/** Splits browser-serialized CSS values or declaration text at outer separators matched by a non-global, non-sticky regex. */
export function splitCss(value: string, delimiter: RegExp): string[] {
  const result: string[] = []
  let start = 0
  let depth = 0
  let quote = ''
  let comment = false

  for (let index = 0; index < value.length; index++) {
    const character = value[index]

    if (comment) {
      if (value.startsWith('*/', index)) {
        comment = false
        index++
      }

      continue
    }

    if (character === '\\') {
      index++
      continue
    }

    if (quote) {
      if (character === quote) {
        quote = ''
      }

      continue
    }

    if (/["']/.test(character)) {
      quote = character
      continue
    }

    if (value.startsWith('/*', index)) {
      comment = true
      index++
      continue
    }

    if ('([{'.includes(character)) {
      depth++
    }

    if (')]}'.includes(character)) {
      depth--
    }

    if (depth === 0 && delimiter.test(character)) {
      result.push(value.slice(start, index))
      start = index + 1
    }
  }

  result.push(value.slice(start))
  return result
}
