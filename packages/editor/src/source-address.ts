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
  return `${track}/frame/${offset}`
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
  const [, kind, layer, scope, name] = path.split('/')

  return { kind, layer, scope, name }
}
