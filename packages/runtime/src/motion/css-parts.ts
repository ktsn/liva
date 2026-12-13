/** Splits browser-serialized CSS values or declaration text at outer separators. */
export function splitCss(value: string, delimiter: string | RegExp): string[] {
  const result: string[] = []
  let start = 0
  let depth = 0
  let quote = ''
  let comment = false
  let escaped = false

  for (let index = 0; index < value.length; index++) {
    const character = value[index]

    if (comment) {
      if (character === '*' && value[index + 1] === '/') {
        comment = false
        index++
      }

      continue
    }

    if (escaped) {
      escaped = false
      continue
    }

    if (character === '\\') {
      escaped = true
      continue
    }

    if (quote) {
      if (character === quote) {
        quote = ''
      }

      continue
    }

    if (character === '"' || character === "'") {
      quote = character
      continue
    }

    if (character === '/' && value[index + 1] === '*') {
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

    if (
      depth === 0 &&
      (typeof delimiter === 'string' ? character === delimiter : delimiter.test(character))
    ) {
      result.push(value.slice(start, index))
      start = index + 1
    }
  }

  result.push(value.slice(start))
  return result
}
