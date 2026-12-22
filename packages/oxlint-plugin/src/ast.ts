import type { ESTree } from 'vite-plus/lint/plugins'

/** Resolves dot notation and static bracket keys. Dynamic keys have no known method name. */
export function propertyName(node: ESTree.Node | undefined, computed = true) {
  if (!node) {
    return undefined
  }

  if (!computed && node.type === 'Identifier') {
    return node.name
  }

  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }

  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined
  }

  return undefined
}
