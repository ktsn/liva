import { splitCss } from './css-parts.ts'

/** Splits space-separated computed components while keeping CSS math expressions intact. */
export function components(value: string): string[] {
  return splitCss(value, /\s/).filter(Boolean)
}

/**
 * Reads one nonempty, browser-validated computed CSS component as a finite number.
 * Supports unitless numbers, px, deg, percentages, and normalized calc/min/max/clamp
 * expressions. Unsupported tokens or nonfinite results return undefined; this is
 * not a validator or unit resolver for arbitrary authored CSS.
 *
 * @param reference The numeric value represented by 100%, in the result's units.
 * For translate X/Y this is the transform reference box width/height in px; for
 * unitless scale/opacity it is 1. Callers pass 0 when the computed component is
 * expected to have no remaining percentage, such as a resolved length or rotation.
 */
export function numeric(value: string, reference: number): number | undefined {
  // Numeric inputs are nonempty computed CSS values; even unsupported keywords tokenize.
  const tokens = value.match(/(?:\d*\.)?\d+(?:e[+-]?\d+)?(?:px|%|deg)?|[a-zA-Z]+|[()+*/,-]/g)

  if (!tokens || tokens.join('') !== value.replace(/\s/g, '')) {
    return undefined
  }

  let cursor = 0

  /** Reads a primary expression or unary minus, resolving percentages against reference. */
  const atom = (): number => {
    const token = tokens[cursor++]

    if (token === '-') {
      return -atom()
    }

    if (token === '(') {
      const result = parse()
      cursor++ // Computed CSSOM math is syntactically balanced.
      return result
    }

    if (['calc', 'min', 'max', 'clamp'].includes(token)) {
      cursor++ // CSSOM validates the function delimiter and arity.
      const args = [parse()]

      while (tokens[cursor] === ',') {
        cursor++
        args.push(parse())
      }

      cursor++ // Computed CSSOM math is syntactically balanced.

      if (token === 'calc') {
        return args[0]
      }

      if (token === 'min') {
        return Math.min(...args)
      }

      if (token === 'max') {
        return Math.max(...args)
      }

      return Math.max(args[0], Math.min(args[1], args[2]))
    }

    const number = token && /^[.0-9]/.test(token) ? parseFloat(token) : NaN
    return token?.endsWith('%') ? (number * reference) / 100 : number
  }

  /** Browser CSSOM normalizes numeric division to a multiplicative coefficient. */
  const parse = (minimum = 1): number => {
    let result = atom()
    for (;;) {
      const token = tokens[cursor]
      const precedence = token === '*' ? 2 : token === '+' || token === '-' ? 1 : 0

      if (precedence < minimum) {
        return result
      }

      cursor++
      const right = parse(precedence + 1)
      result = token === '*' ? result * right : token === '+' ? result + right : result - right
    }
  }

  const result = parse()
  return cursor === tokens.length && Number.isFinite(result) ? result : undefined
}
