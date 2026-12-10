import { splitCss } from '../motion/css-parts.ts'
import type { InlineValues } from './style-ownership.ts'

function declarations(style: CSSStyleDeclaration, document: Document) {
  return splitCss(style.cssText, ';')
    .filter((value) => value.trim())
    .map((css) => {
      const parsed = document.createElement('div').style
      parsed.cssText = css
      const spelling = splitCss(css, ':')[0].trim()
      // CSSOM serializes escaped custom identifiers; item() supplies their actual
      // property name, while ordinary shorthand names must remain shorthands.
      const name = spelling.startsWith('--') ? parsed.item(0) : spelling
      return {
        name,
        value: parsed.getPropertyValue(name),
        priority: parsed.getPropertyPriority(name),
        css,
        components: Array.from(parsed),
      }
    })
}

/** Native declarations that keep relative order need no movement in the source block. */
function stableNames(before: readonly string[], after: readonly string[]): ReadonlySet<string> {
  const lengths = Array.from({ length: before.length + 1 }, () =>
    Array.from({ length: after.length + 1 }, () => 0),
  )

  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      lengths[i][j] =
        before[i] === after[j]
          ? lengths[i + 1][j + 1] + 1
          : Math.max(lengths[i + 1][j], lengths[i][j + 1])

  const stable = new Set<string>()
  let i = 0
  let j = 0

  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      stable.add(before[i])
      i++
      j++
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) i++
    else j++
  }

  return stable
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

  #exposed(css: string, written: InlineValues | undefined) {
    const style = this.#parse(css)
    const matches: string[] = []
    for (const [name, entry] of written ?? []) {
      const writtenName = entry.pending?.name ?? name
      const { value, priority } = entry.pending ?? entry
      if (
        style.getPropertyValue(writtenName) === value &&
        style.getPropertyPriority(writtenName) === priority
      )
        matches.push(name)
    }

    for (const name of matches) style.removeProperty(name)

    return style
  }

  private change(
    beforeCss: string,
    afterCss: string,
    written: InlineValues | undefined,
    baseline = this.#source.cssText,
  ) {
    // Build separately so a failed CSSOM operation leaves the baseline available for retry.
    const source = this.#parse(baseline)
    const before = this.#parse(beforeCss)
    const after = this.#parse(afterCss)
    const beforeNames = Array.from(before)
    const afterNames = Array.from(after)
    const beforeSet = new Set(beforeNames)
    const afterSet = new Set(afterNames)

    // Deleting even an obscured declaration is an authored deletion, so inspect
    // raw keys before excluding generated values.
    for (const name of beforeNames) if (!afterSet.has(name)) source.removeProperty(name)

    const previous = new Map(
      declarations(this.#exposed(beforeCss, written), this.#element.ownerDocument).map((entry) => [
        entry.name,
        entry,
      ]),
    )
    const next = declarations(this.#exposed(afterCss, written), this.#element.ownerDocument)

    for (const entry of next) {
      const old = previous.get(entry.name)
      if (!old || old.value !== entry.value || old.priority !== entry.priority)
        source.setProperty(entry.name, entry.value, entry.priority)
    }

    // cssText/setAttribute can explicitly reorder existing declarations or insert
    // new ones before existing keys. Ordinary CSSOM setters retain existing slots;
    // newly authored formerly-generated slots above were appended to source order.
    const oldCommon = beforeNames.filter((name) => !name.startsWith('--') && afterSet.has(name))
    const newCommon = afterNames.filter((name) => !name.startsWith('--') && beforeSet.has(name))
    let seenCommon = false
    const inserted = afterNames
      .filter((name) => !name.startsWith('--'))
      .toReversed()
      .some((name) => {
        if (beforeSet.has(name)) {
          seenCommon = true
          return false
        }
        return seenCommon
      })

    if (inserted || oldCommon.some((name, index) => name !== newCommon[index])) {
      const parts = declarations(source, this.#element.ownerDocument)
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

        if (!part) continue

        moving.delete(part)
        const successors = next
          .slice(index + 1)
          .filter((entry) => stable.has(entry.name))
          .map((entry) => entry.name)
        const at = retained.findIndex((candidate) =>
          successors.some((name) => matches(candidate, name)),
        )

        if (at < 0) retained.push(part)
        else retained.splice(at, 0, part)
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

    if (before !== after) this.change(before, after, undefined)
  }

  /** Rebases projection-owned declarations while preserving the DOM's unrelated styles. */
  updateTemplate(patch: (source: string) => string) {
    const before = this.#source.cssText
    const after = patch(before)
    const live = this.current().cssText

    if (before !== after) {
      // Vue's style patch precedes updated hooks. Merge unrelated DOM edits
      // afterward so later logical or physical declarations keep precedence.
      this.change(this.#withoutOwned(after), this.#withoutOwned(live), undefined, after)
    }

    return this.#source.cssText !== before
  }

  didWrite() {
    this.#last = this.#element.getAttribute('style') ?? ''
  }
}
