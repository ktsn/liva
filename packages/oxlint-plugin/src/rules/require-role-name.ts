import { propertyName } from '../ast.ts'
import { defineRule, type ESTree } from 'vite-plus/lint/plugins'

const singleQueries = new Set(['getByRole', 'findByRole', 'queryByRole'])
const interactiveRoles = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
])

function unwrapExpression(node: ESTree.Node | undefined): ESTree.Node | undefined {
  switch (node?.type) {
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'ChainExpression':
    case 'TSSatisfiesExpression':
      return unwrapExpression(node.expression)
    default:
      return node
  }
}

function usesCollection(locator: ESTree.CallExpression): boolean {
  let node: ESTree.Node = locator
  while (node.parent && unwrapExpression(node.parent) === locator) {
    node = node.parent
  }

  const parent = node.parent

  if (
    parent?.type === 'MemberExpression' &&
    parent.object === node &&
    parent.parent?.type === 'CallExpression' &&
    parent.parent.callee === parent
  ) {
    const method = propertyName(parent.property, parent.computed)

    // A filtered locator may still target a single control.
    if (method === 'filter') {
      return usesCollection(parent.parent)
    }

    return [
      'count',
      'all',
      'allInnerTexts',
      'allTextContents',
      'evaluateAll',
      'elementHandles',
    ].includes(method ?? '')
  }

  if (
    parent?.type !== 'CallExpression' ||
    parent.callee.type !== 'Identifier' ||
    parent.callee.name !== 'expect' ||
    parent.arguments[0] !== node
  ) {
    return false
  }

  let matcher = parent.parent

  if (
    matcher?.type === 'MemberExpression' &&
    propertyName(matcher.property, matcher.computed) === 'not'
  ) {
    matcher = matcher.parent
  }

  return (
    matcher?.type === 'MemberExpression' &&
    propertyName(matcher.property, matcher.computed) === 'toHaveCount'
  )
}

/** Only report when options cannot supply a name dynamically. */
function missingName(options: ESTree.Node | undefined) {
  if (!options || (options.type === 'Identifier' && options.name === 'undefined')) {
    return true
  }

  return (
    options.type === 'ObjectExpression' &&
    options.properties.every((property) => {
      if (property.type === 'SpreadElement') {
        return false
      }

      const key = unwrapExpression(property.key)
      const name = !property.computed && key?.type === 'Identifier' ? key.name : propertyName(key)

      return name !== undefined && name !== 'name'
    })
  )
}

export const requireRoleName = defineRule({
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missingName: 'Specify the accessible name of the {{role}} using the name option.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee)
        const method =
          callee?.type === 'MemberExpression'
            ? propertyName(callee.property, callee.computed)
            : callee?.type === 'Identifier'
              ? callee.name
              : undefined

        if (!method || !singleQueries.has(method)) {
          return
        }

        // Unbound Testing Library queries take the container first.
        const args = node.arguments
        const index = propertyName(unwrapExpression(args[0])) === undefined ? 1 : 0
        const role = propertyName(unwrapExpression(args[index]))

        if (
          !role ||
          !interactiveRoles.has(role) ||
          (method === 'getByRole' && usesCollection(node))
        ) {
          return
        }

        if (missingName(unwrapExpression(args[index + 1]))) {
          context.report({ node: args[index], messageId: 'missingName', data: { role } })
        }
      },
    }
  },
})
