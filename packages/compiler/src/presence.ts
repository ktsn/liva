import { NodeTypes, ElementTypes, type ElementNode, type DirectiveNode } from '@vue/compiler-core'
import { parse } from '@vue/compiler-sfc'
import { lifecycleTransitions, type Definition } from '@liva-ui/runtime'
import * as wasm from '../wasm/liva_wasm.js'

type Root = NonNullable<ReturnType<typeof parse>['descriptor']['template']>['ast']
type Element = ElementNode
type Directive = DirectiveNode

/** Find the first Vue directive with the given name. */
export const directive = (node: Element, name: string) =>
  node.props.find(
    (prop): prop is Directive => prop.type === NodeTypes.DIRECTIVE && prop.name === name,
  )

/** Return a static directive argument, or undefined for dynamic or absent arguments. */
export const argument = (prop: Directive | undefined) =>
  prop?.arg?.type === NodeTypes.SIMPLE_EXPRESSION && prop.arg.isStatic
    ? prop.arg.content
    : undefined

/** Return a Vue key expression, quoting literal keys, or undefined for unkeyed nodes. */
export const keyOf = (node: Element) => {
  const key = node.props.find(
    (prop) => prop.type === NodeTypes.DIRECTIVE && prop.name === 'bind' && argument(prop) === 'key',
  )

  if (key?.type === NodeTypes.DIRECTIVE && key.exp?.type === NodeTypes.SIMPLE_EXPRESSION) {
    return key.exp.content
  }

  const fixed = node.props.find((prop) => prop.type === NodeTypes.ATTRIBUTE && prop.name === 'key')
  return fixed?.type === NodeTypes.ATTRIBUTE && fixed.value
    ? JSON.stringify(fixed.value.content)
    : undefined
}

interface Plan {
  roots: number[]
  boundaries: {
    members: number[]
    operation: 'if' | 'for' | 'show' | 'mount'
    targets: { motion: string; target: string; enter: boolean; leave: boolean }[]
  }[]
  associations: {
    target: number
    root: number
    self: boolean
    entries: { boundary: number; member: number }[]
  }[]
}

/** Keep Vue nodes and expressions on the JS side. The Rust planner refers to
 * nodes by their position in the same preorder traversal used by the writer.
 */
export function analyzePresence(source: string, definitions: readonly Definition[]) {
  const { descriptor } = parse(source, { sourceMap: false })
  const nodes: Element[] = []
  const elements: ReturnType<typeof describeElement>[] = []
  const visit = (children: NonNullable<Root>['children'], parent?: number) => {
    let previous: number | undefined
    for (const child of children) {
      if (child.type !== NodeTypes.ELEMENT) {
        if (
          child.type !== NodeTypes.COMMENT &&
          !(child.type === NodeTypes.TEXT && !child.content.trim())
        ) {
          previous = undefined
        }
        continue
      }

      const id = nodes.length
      nodes.push(child)
      elements.push(describeElement(child, parent, previous))
      visit(child.children, id)
      previous = id
    }
  }
  visit(descriptor.template?.ast?.children ?? [])

  const motions = definitions.map((definition) => ({
    name: definition.name,
    enter: lifecycleTargets(definition, 'enter'),
    leave: lifecycleTargets(definition, 'leave'),
  }))

  const result: Plan | { element: number; message: string } = JSON.parse(
    wasm.analyzePresence(JSON.stringify({ elements, motions })),
  )
  if ('message' in result) {
    return { message: result.message, loc: nodes[result.element].loc.start }
  }
  return { ...result, nodes, elements }
}

function lifecycleTargets(definition: Definition, phase: 'enter' | 'leave') {
  const transitions = lifecycleTransitions(definition, phase)
  return transitions.length
    ? transitions.flatMap((transition) => transition.targets.map((target) => target.name))
    : undefined
}

function describeElement(node: Element, parent?: number, previous?: number) {
  const name = (kind: string) => {
    const prop = directive(node, kind)
    return prop && (argument(prop) ?? '')
  }

  return {
    parent,
    previous,
    tag: node.tag,
    native: node.tagType === ElementTypes.ELEMENT,
    component: node.tagType === ElementTypes.COMPONENT,
    motion: name('liva'),
    target: name('liva-target'),
    conditional: !!directive(node, 'if'),
    alternative: !!(directive(node, 'else-if') || directive(node, 'else')),
    repeated: !!directive(node, 'for'),
    shown: !!directive(node, 'show'),
    keyed: !!keyOf(node),
  }
}
