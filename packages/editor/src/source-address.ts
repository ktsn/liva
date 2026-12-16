// Compiler mapping keys use unescaped declaration names and zero-based transition indices.
export function layer(motion: string, name: string) {
  return `${motion}/layer/${name}`
}

export function lifecycle(motion: string, phase: 'enter' | 'leave') {
  return `${motion}/${phase}`
}

export function state(parent: string, name: string) {
  return `${parent}/state/${name}`
}

export function transition(parent: string, index: number) {
  return `${parent}/transition/${index}`
}

export function target(scope: string, name: string) {
  return `${scope}/target/${name}`
}

export function property(parent: string, name: string) {
  return `${parent}/property/${name}`
}

/** The offset is the normalized compiler number in [0, 1], including signed zero. */
export function frame(track: string, offset: number) {
  return `${track}/frame/${offsetText(offset)}`
}

function offsetText(offset: number) {
  if (Object.is(offset, -0)) {
    return '-0'
  }

  // Rust rounds shortest decimal ties up, JS rounds them to even. At a power of
  // two the nearer decimal can fail to round-trip, so keep the shortest then.
  const shortest = String(offset)
  const digits = offset.toExponential().split('e')[0].replace('.', '').length
  const rounded = offset.toPrecision(digits)
  const [mantissa, exponent] = (Number(rounded) === offset ? rounded : shortest).split('e-')

  // Normalized offsets only use exponents below zero.
  return exponent ? `0.${'0'.repeat(Number(exponent) - 1)}${mantissa.replace('.', '')}` : mantissa
}

export function field(
  parent: string,
  name: 'timing' | 'blockTiming' | 'value' | 'offset' | 'easing',
) {
  return `${parent}/${name}`
}

export function isOffset(path: string) {
  return path.endsWith('/offset')
}

/** Read the owning scope of a compiler key for inspector labels and timing precedence. */
export function owner(path: string) {
  const [, kind, layerName, scope, name] = path.split('/')

  return { kind, layer: layerName, scope, name }
}

/** JSON transport loses the sign of zero. Recover it only from this track's own mapping. */
export function inspectedFrame(track: string, offset: number, fields: readonly { path: string }[]) {
  if (offset === 0) {
    const negative = frame(track, -0)
    const value = field(negative, 'value')

    if (fields.some((item) => item.path === value)) {
      return negative
    }
  }

  return frame(track, offset)
}
