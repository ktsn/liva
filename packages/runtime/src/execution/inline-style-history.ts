import { splitCss } from '../motion/css-parts.ts'
import type { InlineValues } from './style-ownership.ts'

/** Reads the CSSOM value and priority of one inline declaration. */
export function inlineValue(style: CSSStyleDeclaration, name: string) {
  return { value: style.getPropertyValue(name), priority: style.getPropertyPriority(name) }
}

function ordinary(name: string) {
  return !name.startsWith('--')
}

/** Native declarations that keep relative order need no movement in the source block. */
function stableNames(before: readonly string[], after: readonly string[]): ReadonlySet<string> {
  // Keep one row of longest common subsequences. A match extends the diagonal
  // in reverse order because only membership matters. The before list comes from Map
  // keys, so each after position copies a sequence at most once. On ties,
  // keep the earlier position in the new order to anchor hidden declarations.
  const row = Array.from({ length: after.length + 1 }, (): string[] => [])

  for (let i = before.length - 1; i >= 0; i--) {
    let diagonal = row[after.length]

    for (let j = after.length - 1; j >= 0; j--) {
      const below = row[j]

      if (before[i] === after[j]) {
        row[j] = [...diagonal, before[i]]
      } else if (below.length < row[j + 1].length) {
        row[j] = row[j + 1]
      }

      diagonal = below
    }
  }

  return new Set(row[0])
}

/** Restores authored declaration values, priorities and order after temporary CSS writes. */
export class InlineStyleHistory {
  #source: CSSStyleDeclaration
  #last: string
  readonly #element: HTMLElement
  readonly #written: InlineValues
  readonly #exclusive: boolean

  constructor(element: HTMLElement, written: InlineValues, exclusive = false) {
    this.#element = element
    this.#written = written
    this.#exclusive = exclusive
    this.#source = this.#parse(element.style.cssText)
    this.#last = element.getAttribute('style') ?? ''
  }

  #parse(css: string) {
    const style = this.#element.ownerDocument.createElement('div').style
    style.cssText = css

    return style
  }

  #declarations(style: CSSStyleDeclaration) {
    return splitCss(style.cssText, ';')
      .filter((value) => value.trim())
      .map((css) => {
        const parsed = this.#parse(css)
        const spelling = splitCss(css, ':')[0].trim()
        // CSSOM serializes escaped custom identifiers; item() supplies their actual
        // property name, while ordinary shorthand names must remain shorthands.
        const name = spelling.startsWith('--') ? parsed.item(0) : spelling
        return {
          name,
          ...inlineValue(parsed, name),
          css,
          components: Array.from(parsed),
        }
      })
  }

  #exposed(style: CSSStyleDeclaration, written: InlineValues | undefined) {
    const matches: string[] = []
    for (const [name, entry] of written ?? []) {
      const writtenName = entry.pending?.name ?? name
      const { value, priority } = entry.pending ?? entry

      if (
        style.getPropertyValue(writtenName) === value &&
        style.getPropertyPriority(writtenName) === priority
      ) {
        matches.push(name)
      }
    }

    for (const name of matches) {
      style.removeProperty(name)
    }

    return this.#declarations(style)
  }

  private change(beforeCss: string, afterCss: string, written: InlineValues | undefined) {
    // Build separately so a failed CSSOM operation leaves the baseline available for retry.
    const source = this.#parse(this.#source.cssText)
    const before = this.#parse(beforeCss)
    const after = this.#parse(afterCss)
    const beforeNames = Array.from(before)
    const afterNames = Array.from(after)
    const afterSet = new Set(afterNames)

    // Deleting even an obscured declaration is an authored deletion, so inspect
    // raw keys before excluding generated values.
    for (const name of beforeNames) {
      if (!afterSet.has(name)) {
        source.removeProperty(name)
      }
    }

    const previous = new Map(this.#exposed(before, written).map((entry) => [entry.name, entry]))
    const next = this.#exposed(after, written)

    for (const entry of next) {
      const old = previous.get(entry.name)

      if (!old || old.value !== entry.value || old.priority !== entry.priority) {
        source.setProperty(entry.name, entry.value, entry.priority)
      }
    }

    // cssText/setAttribute can explicitly reorder existing declarations or insert
    // new ones before existing keys. Ordinary CSSOM setters retain existing slots;
    // newly authored formerly-generated slots above were appended to source order.
    // Without a reorder or insertion, surviving ordinary names form a prefix.
    const surviving = beforeNames.filter((name) => ordinary(name) && afterSet.has(name))
    const current = afterNames.filter(ordinary)

    if (surviving.some((name, index) => name !== current[index])) {
      const parts = this.#declarations(source)
      const stable = stableNames(
        [...previous.keys()],
        next.map((entry) => entry.name),
      )

      const matches = (part: (typeof parts)[number], name: string) =>
        part.name === name || part.components.includes(name)

      const retained = parts.filter(
        (part) =>
          !next.some((entry) => matches(part, entry.name)) ||
          next.some((entry) => stable.has(entry.name) && matches(part, entry.name)),
      )
      const moving = new Set(parts.filter((part) => !retained.includes(part)))

      for (let index = 0; index < next.length; index++) {
        const part = parts.find(
          (candidate) => moving.has(candidate) && matches(candidate, next[index].name),
        )

        if (!part) {
          continue
        }

        moving.delete(part)
        const successors = next
          .slice(index + 1)
          .filter((entry) => stable.has(entry.name))
          .map((entry) => entry.name)
        const at = retained.findIndex((candidate) =>
          successors.some((name) => matches(candidate, name)),
        )

        if (at < 0) {
          retained.push(part)
        } else {
          retained.splice(at, 0, part)
        }
      }

      source.cssText = retained.map((entry) => entry.css).join(';')
    }

    this.#source = source
  }

  #withoutOwned(css: string) {
    const style = this.#parse(css)

    for (const [name, entry] of this.#written) {
      style.removeProperty(entry.pending?.name ?? name)
    }

    return style.cssText
  }

  current(): CSSStyleDeclaration {
    const current = this.#element.getAttribute('style') ?? ''

    if (current !== this.#last) {
      if (this.#exclusive) {
        // DOM edits can update unrelated declarations while projection owns its slots.
        this.change(this.#withoutOwned(this.#last), this.#withoutOwned(current), undefined)
      } else {
        this.change(this.#last, current, this.#written)
      }

      this.#last = current
    }

    return this.#source
  }

  /** Applies a known authored write even to declarations currently owned by projection. */
  updateAuthored(before: string, after: string) {
    this.current()

    if (before !== after) {
      this.change(before, after, undefined)
    }
  }

  didWrite() {
    this.#last = this.#element.getAttribute('style') ?? ''
  }
}
