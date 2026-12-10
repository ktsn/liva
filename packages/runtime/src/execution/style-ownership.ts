import { propertyRule } from '../motion/property-rules.ts'
import { InlineStyleHistory } from './inline-style-history.ts'

export type PendingValue = { name: string; value: string; priority: string }
export type InlineValue = { value: string; priority: string; pending?: PendingValue }
export type InlineValues = ReadonlyMap<string, InlineValue>

export function inlineDeclarations(style: CSSStyleDeclaration): Map<string, InlineValue> {
  return new Map(
    Array.from(style).map((property) => [
      property,
      {
        value: style.getPropertyValue(property),
        priority: style.getPropertyPriority(property),
      },
    ]),
  )
}

export type OwnedElement = {
  written: Map<string, InlineValue>
  history: InlineStyleHistory
}

/**
 * Owns one inline declaration and rebases its restoration baseline on external CSS edits.
 * Exclusive owners preserve their baseline for declarations they temporarily control.
 */
export function writeOwnedStyle(
  ownership: Map<HTMLElement, OwnedElement>,
  element: HTMLElement,
  property: string,
  value: string,
  priority: string,
  options: {
    readonly exclusive?: boolean
    readonly reorder?: boolean
  } = {},
) {
  let owned = ownership.get(element)
  owned?.history.current()
  const before = inlineDeclarations(element.style)

  if (!owned) {
    const written = new Map<string, InlineValue>()
    owned = {
      written,
      history: new InlineStyleHistory(element, written, options.exclusive ?? false),
    }
    ownership.set(element, owned)
  }

  const beforeCss = element.style.cssText

  try {
    if (propertyRule(property)?.kind === 'length' || options.reorder) {
      // Keep logical/physical aliases in cascade order. Temporary logical size
      // constraints also follow current physical min/max declarations.
      element.style.removeProperty(property)
    }

    element.style.setProperty(property, value, priority)
  } finally {
    owned.history.didWrite()
  }

  const after = inlineDeclarations(element.style)

  const pending = document.createElement('div')
  if (beforeCss !== element.style.cssText) {
    pending.style.setProperty(property, value)
  }
  const pendingNames = new Set(
    Array.from(pending.style).filter((name) => pending.style.getPropertyValue(name) === ''),
  )

  // CSSOM enumerates the affected longhands, including shorthand side effects.
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(name)
    const next = after.get(name)

    if (
      pendingNames.has(name) ||
      (options.exclusive && name === property) ||
      previous?.value !== next?.value ||
      previous?.priority !== next?.priority
    ) {
      owned.written.set(name, {
        ...(next ?? { value: '', priority: '' }),
        pending: pendingNames.has(name)
          ? {
              name: property,
              value: element.style.getPropertyValue(property),
              priority: element.style.getPropertyPriority(property),
            }
          : undefined,
      })
    }
  }
}
