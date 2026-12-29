import * as address from './source-address.ts'
import type { TrackProvenance } from './provenance.ts'
import type { TimelineTrack } from './timeline.ts'
import type { Edit } from './communication/protocol.ts'

/** Resolve variable tags in the lexical scope containing the declaration.
 * Nested state and handler transitions have flattened addresses, so use the
 * compiler's byte ranges to recover their enclosing declarations.
 */
export function variableReferences(fields: TrackProvenance['fields'], path: string, text: string) {
  const scope = path.slice(0, path.lastIndexOf('/target/'))
  const location = fields.find((field) => field.path === scope)?.range
  const visible = new Map<string, string>()

  const names = new Set<string>()
  // A closing brace inside an expression string is data. Scan from each
  // interpolation so CSS quotes around a template do not hide its bindings.
  const token =
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|\.?\d[\d.]*(?:[a-zA-Z_][\w-]*)?|([a-zA-Z_][\w-]*|[.:])|}/g
  let cursor = 0
  while ((cursor = text.indexOf('${', cursor)) !== -1) {
    token.lastIndex = cursor + 2
    const parts: string[] = []
    let match
    while ((match = token.exec(text)) && match[0] !== '}') {
      if (match[1]) {
        parts.push(match[1])
      }
    }
    // Named argument labels and member names cannot bind a local variable.
    // A qualifier such as math in math.pi can itself be shadowed.
    for (const [index, name] of parts.entries()) {
      if (parts[index - 1] !== '.' && parts[index + 1] !== ':' && /^[a-zA-Z_]/.test(name)) {
        names.add(name)
      }
    }
    cursor = token.lastIndex || text.length
  }

  const scopes = fields
    .filter(
      (field) =>
        field.kind === 'block' &&
        location &&
        field.range &&
        location.start >= field.range.start &&
        location.end <= field.range.end,
    )
    .toSorted((a, b) => a.range!.start - b.range!.start)

  for (const owner of scopes) {
    const prefix = owner.path + '/let/'

    for (const field of fields) {
      if (
        !field.path.startsWith(prefix) ||
        !/^[^/]+\/value$/.test(field.path.slice(prefix.length))
      ) {
        continue
      }

      const key = field.path.split('/').at(-2)!
      if (names.has(key)) {
        visible.set(key, field.path)
      }
    }
  }

  return visible
}

/** Keep copied templates bound to their original declarations. */
export function changesBindings(
  fields: TrackProvenance['fields'],
  from: string,
  to: string,
  text: string,
) {
  const before = variableReferences(fields, from, text)
  const after = variableReferences(fields, to, text)
  return (
    before.size !== after.size ||
    [...before].some(([name, declaration]) => after.get(name) !== declaration)
  )
}

/** Resolve a playhead against authored frames. Equal values alone never identify a shared declaration. */
export function propertyAt(
  track: TimelineTrack,
  source: TrackProvenance,
  time: number,
  selectedOffset?: number,
) {
  const { frameDestination: path, fields, from, to } = source
  const fixed = !!from && !!to && from.path === to.path && !track.explicit.length
  // Converting a normalized offset to percent and back can move the
  // playhead by a few floating-point units (e.g. 404 ms of 4000 ms).
  const frame = track.explicit.find((item) =>
    track.duration === 0
      ? item.offset === (selectedOffset ?? 1)
      : Math.abs(item.offset * track.duration - time) <= 4 * Number.EPSILON * track.duration,
  )
  const offset =
    frame?.offset ?? (track.duration === 0 ? (selectedOffset ?? 1) : time / track.duration)
  const key = path && frame ? address.inspectedFrame(path, offset, fields) : undefined
  const field = key ? fields.find((item) => item.path === address.field(key, 'value')) : undefined
  // An omitted endpoint on an authored track inherits its value. Editing it
  // must create a local frame instead of changing the shared style.
  const endpoint = track.explicit.length
    ? undefined
    : fixed || offset === 1
      ? to
      : offset === 0
        ? from
        : undefined
  const existing = frame ? field && { path: field.path, text: field.value } : endpoint
  let shadowed = false
  if (path && existing?.text.includes('${')) {
    shadowed = changesBindings(fields, existing.path, path, existing.text)
  }
  const canAdd = !!path && track.duration > 0 && time <= track.duration && !frame && !shadowed
  const evaluated =
    frame?.value ??
    (fixed || offset >= 1 ? track.toValue : offset === 0 ? track.fromValue : undefined)
  const animated = track.explicit
    .filter((item) => item !== frame)
    .map((item) => item.offset * track.duration)
  const style =
    !!path && address.owner(path).kind === 'layer' && address.owner(path).scope !== 'transition'
  const removable = !!field && !(style && offset === 1 && track.explicit.length > 1)
  const editable =
    !!existing || (canAdd && (track.explicit.length > 0 || (offset > 0 && offset < 1)))

  function change(value: string): Edit[] {
    if (existing) {
      return [{ op: 'set', path: existing.path, value }]
    }
    if (editable && path) {
      return [{ op: 'addFrame', path, offset, value }]
    }
    return []
  }

  function toggle(value: string): Edit[] {
    if (removable && key) {
      return [{ op: 'removeFrame', path: key }]
    }
    if (!canAdd || !path) {
      return []
    }
    if (fixed) {
      const edits: Edit[] = [{ op: 'addFrame', path, offset: 0, value: from.text }]
      // Converting a style declaration to a track already creates the required destination.
      if (!style) {
        edits.push({ op: 'addFrame', path, offset: 1, value: from.text })
      }
      return edits
    }
    return [{ op: 'addFrame', path, offset, value: existing ? existing.text : value }]
  }

  return {
    fixed,
    shadowed,
    frame,
    existing,
    evaluated,
    editable,
    change,
    toggle,
    enabled: canAdd || removable,
    previous: animated.filter((t) => t < time).at(-1),
    next: animated.find((t) => t > time),
  }
}

/** Arithmetic for direct manipulation accepts numeric literals and parentheses only. */
export function calculate(input: string, current: number) {
  const tokens = input.match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|\S/gi) ?? []
  let i = 0

  function atom(): number {
    const token = tokens[i++]
    if (token === '(') {
      const result = sum()
      return tokens[i++] === ')' ? result : NaN
    }
    if (token === '-' || token === '+') {
      return (token === '-' ? -1 : 1) * atom()
    }
    return Number(token)
  }

  function product() {
    let result = atom()
    while (tokens[i] === '*' || tokens[i] === '/') {
      result = tokens[i++] === '*' ? result * atom() : result / atom()
    }
    return result
  }

  function sum() {
    let result = product()
    while (tokens[i] === '+' || tokens[i] === '-') {
      result += tokens[i++] === '+' ? product() : -product()
    }
    return result
  }

  const value = sum() + (tokens[0] === '+' ? current : 0)
  return i === tokens.length && Number.isFinite(value) ? value : undefined
}

/** Units change the presentation only. Write edits in the original CSS unit. */
export function numericProperty(property: string, value: string, element?: HTMLElement) {
  const parts = value.trim().split(/\s+/)
  const scale = property === 'scale'
  const angle = property === 'rotate'
  const position = ['left', 'right', 'top', 'bottom', 'translate'].includes(property)
  const ratio = scale || property === 'opacity'
  const pair = scale || property === 'translate'
  if (parts.length > (pair ? 2 : 1)) {
    return undefined
  }
  if (pair && parts.length === 1) {
    parts.push(scale ? parts[0] : '0px')
  }

  const axes = parts.map((part, index) => {
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i.exec(part)
    if (!match) {
      return undefined
    }
    const unit = match[2]
    const factors: Record<string, number> = angle
      ? { deg: 1, rad: 180 / Math.PI, turn: 360 }
      : ratio
        ? { '%': 0.01, '': 1 }
        : { [unit]: 1 }
    if (position && (unit === 'px' || unit === '%')) {
      const parent = property === 'translate' ? element : element?.offsetParent
      const size =
        index || property === 'top' || property === 'bottom'
          ? parent?.clientHeight
          : parent?.clientWidth
      if (size) {
        factors.px = 1
        factors['%'] = size / 100
      }
    }
    if (!Object.hasOwn(factors, unit)) {
      return undefined
    }
    return { number: Number(match[1]), unit, factors, position }
  })
  if (axes.some((axis) => !axis)) {
    return undefined
  }
  return axes.map((axis) => axis!)
}
