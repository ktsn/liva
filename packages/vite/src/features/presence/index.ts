import { NodeTypes, type ElementNode } from '@vue/compiler-core'
import { MagicString } from '@vue/compiler-sfc'
import { presenceBoundaryReference, presenceEntryReference } from './presence-reference.ts'
import type { Definition } from '@liva-ui/runtime'
import { analyzePresence, directive, argument, keyOf } from '@liva-ui/compiler/internal/presence'

export { presenceReferencePlugin } from './presence-reference.ts'

type Element = ElementNode
export interface PresenceBoundary {
  id: number
  operation: 'if' | 'for' | 'show' | 'mount'
  range: { start: number; end: number }
  strategy: 'Transition' | 'TransitionGroup' | 'persisted Transition'
  targets: { motion: string; target: string; enter: boolean; leave: boolean }[]
}

export class PresenceError extends Error {
  readonly loc: { line: number; column: number }

  constructor(message: string, loc: { line: number; column: number }) {
    super(message)
    this.loc = loc
  }
}
const attr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

export function planPresence(
  source: string,
  filename: string,
  definitions: readonly Definition[],
): { code: string; map: ReturnType<MagicString['generateMap']>; boundaries: PresenceBoundary[] } {
  const plan = analyzePresence(source, definitions)
  if (plan.message !== undefined) {
    throw new PresenceError(plan.message, { line: plan.loc.line, column: plan.loc.column - 1 })
  }

  const { nodes, elements, associations, roots } = plan
  const output = new MagicString(source)
  const boundaries: PresenceBoundary[] = plan.boundaries.map(
    ({ members, operation, targets }, id) => ({
      id,
      operation,
      targets,
      range: {
        start: nodes[members[0]].loc.start.offset,
        end: nodes[members.at(-1)!].loc.end.offset,
      },
      strategy:
        operation === 'for'
          ? 'TransitionGroup'
          : operation === 'show'
            ? 'persisted Transition'
            : 'Transition',
    }),
  )

  const ownerExpression = (root: number) => {
    const keys: string[] = []
    for (let id: number | undefined = root; id !== undefined; id = elements[id].parent) {
      if (elements[id].repeated) {
        // Every repeated ancestor was checked by the Rust planner.
        keys.unshift(keyOf(nodes[id])!)
      }
    }
    return `[${[roots.indexOf(root), ...keys].join(', ')}]`
  }
  const entryExpression = ({ boundary, member }: { boundary: number; member: number }) => {
    const members = plan.boundaries[boundary].members
    const key =
      boundaries[boundary].operation === 'for'
        ? keyOf(nodes[members[0]])!
        : (keyOf(nodes[member]) ?? String(members.indexOf(member)))
    return `livaBoundary${boundary}.item(${key})`
  }
  const add = (node: Element, text: string) =>
    output.appendLeft(node.loc.start.offset + 1 + node.tag.length, text)

  const withPresence = (node: Element, name: string, metadata: string) => {
    const prop = directive(node, name)!
    const value =
      prop.exp?.type === NodeTypes.SIMPLE_EXPRESSION
        ? prop.exp.content.trim() || 'undefined'
        : 'undefined'
    const modifiers = prop.modifiers.map((modifier) => `.${modifier.content}`).join('')

    output.overwrite(
      prop.loc.start.offset,
      prop.loc.end.offset,
      `v-${name}:${argument(prop)}${modifiers}.compiled="${attr(`{ value: (${value}), ${metadata} }`)}"`,
    )
  }

  for (const root of roots) {
    if (associations.some((association) => association.root === root)) {
      const association = associations.find((item) => item.target === root && item.self)
      const entries = association?.entries.map(entryExpression)
      withPresence(
        nodes[root],
        'liva',
        `owner: ${ownerExpression(root)}${entries ? `, entries: [${entries.join(', ')}]` : ''}`,
      )
    }
  }

  for (const { target, root, entries } of associations) {
    if (directive(nodes[target], 'liva-target')) {
      withPresence(
        nodes[target],
        'liva-target',
        `owner: ${ownerExpression(root)}, entries: [${entries.map(entryExpression).join(', ')}]`,
      )
    }
  }

  for (const boundary of boundaries) {
    for (const member of plan.boundaries[boundary.id].members) {
      // Vue compiles the tuple as a Motion directive. The post transform
      // binds the marker to livaEntry.
      const entry = entryExpression({ boundary: boundary.id, member })
      const marker = `import('${presenceEntryReference}')(${entry})`
      add(nodes[member], ` v-liva="${attr(marker)}"`)
    }
    output.prependLeft(
      boundary.range.start,
      `<component :is="import('${presenceBoundaryReference}')" :group="${boundary.operation === 'for'}" :persisted="${boundary.operation === 'show'}" v-slot="livaBoundary${boundary.id}">`,
    )
    output.appendRight(boundary.range.end, '</component>')
  }

  return {
    code: output.toString(),
    map: output.generateMap({ hires: true, source: filename, includeContent: true }),
    boundaries,
  }
}
