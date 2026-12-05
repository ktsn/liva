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

/**
 * Retains authored inline declaration order independently of generated slots.
 * Native mutation records are replayed in order into a detached CSS declaration
 * block; the browser retains shorthand/var/priority semantics. No CSS values are
 * interpreted, no layout is read, and no source DOM API is intercepted.
 */
export type ObserveInline = (
  element: HTMLElement,
  listen: (change: { before: string; after: string; generated: boolean }) => void,
) => { flush(): void; dispose(): void }

export class InlineStyleHistory {
  #source: CSSStyleDeclaration
  readonly #subscription?: ReturnType<ObserveInline>
  #last: string
  readonly #pending: {
    before: string
    after: string
    written: InlineValues
  }[] = []

  readonly #element: HTMLElement
  readonly #written: InlineValues

  constructor(element: HTMLElement, written: InlineValues, observe?: ObserveInline) {
    this.#element = element
    this.#written = written
    this.#source = this.#parse(element.style.cssText)
    this.#last = element.getAttribute('style') ?? ''
    this.#subscription = observe?.(element, ({ before, after, generated }) => {
      if (!generated && before !== after)
        this.#pending.push({ before, after, written: new Map(this.#written) })
      this.#last = after
    })
  }

  #parse(css: string) {
    const style = this.#element.ownerDocument.createElement('div').style
    style.cssText = css

    return style
  }

  #exposed(css: string, written: InlineValues) {
    const style = this.#parse(css)
    const matches: string[] = []
    for (const [name, entry] of written) {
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

  private change(beforeCss: string, afterCss: string, written: InlineValues) {
    // Commit only after every native CSSOM operation succeeds. A failed replay
    // retains the ordered event for recovery rather than a partial/stale baseline.
    const source = this.#parse(this.#source.cssText)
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

  current(): CSSStyleDeclaration {
    this.#subscription?.flush()
    const current = this.#element.getAttribute('style') ?? ''
    // Detached retained elements no longer belong to the document observer.
    if (current !== this.#last) {
      this.#pending.push({ before: this.#last, after: current, written: new Map(this.#written) })
      this.#last = current
    }

    while (this.#pending.length > 0) {
      const entry = this.#pending[0]
      this.change(entry.before, entry.after, entry.written)
      this.#pending.shift()
    }

    return this.#source
  }

  didWrite() {
    if (!this.#subscription) this.#last = this.#element.getAttribute('style') ?? ''
  }

  dispose() {
    if (!this.#subscription) return
    this.current()
    this.#subscription.dispose()
  }
}
