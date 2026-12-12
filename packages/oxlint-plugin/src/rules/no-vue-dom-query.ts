import { defineRule, type ESTree, type Scope } from 'vite-plus/lint/plugins'

const restrictedMethods = new Set([
  'closest',
  'elementFromPoint',
  'elementsFromPoint',
  'getElementById',
  'getElementsByClassName',
  'getElementsByName',
  'getElementsByTagName',
  'getElementsByTagNameNS',
  'querySelector',
  'querySelectorAll',
])

const domQueryMessage =
  'Use a template ref or a component API to access DOM elements from a Vue component.'
const browserGlobalObjects = new Set(['window', 'self', 'globalThis'])
const documentNames = new Set(['document'])
const xpathEvaluatorNames = new Set(['XPathEvaluator'])

/** Resolves dot notation and static bracket keys. Dynamic keys have no known method name. */
function propertyName(node: ESTree.Node, computed: boolean) {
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

export const noVueDomQuery = defineRule({
  meta: { messages: { domQuery: domQueryMessage } },

  create(context) {
    if (!context.filename.endsWith('.vue')) {
      return {}
    }

    /** Resolves an unshadowed browser global used directly or through a global object. */
    function isBrowserGlobal(
      node: ESTree.Node | null | undefined,
      names: ReadonlySet<string>,
    ): boolean {
      switch (node?.type) {
        case 'TSAsExpression':
        case 'TSTypeAssertion':
        case 'TSNonNullExpression':
        case 'TSSatisfiesExpression':
        case 'ChainExpression':
          return isBrowserGlobal(node.expression, names)

        case 'MemberExpression': {
          const name = propertyName(node.property, node.computed)

          return !!name && names.has(name) && isBrowserGlobal(node.object, browserGlobalObjects)
        }

        case 'Identifier': {
          if (!names.has(node.name)) {
            return false
          }

          for (
            let scope: Scope | null = context.sourceCode.getScope(node);
            scope;
            scope = scope.upper
          ) {
            const variable = scope.set.get(node.name)

            if (variable) {
              return variable.defs.length === 0
            }
          }

          return true
        }

        default:
          return false
      }
    }

    function checkProperty(node: ESTree.Node, computed: boolean, receiver?: ESTree.Node | null) {
      const name = propertyName(node, computed)

      if (!name) {
        return
      }

      if (
        restrictedMethods.has(name) ||
        ((name === 'evaluate' || name === 'createExpression') &&
          isBrowserGlobal(receiver, documentNames))
      ) {
        context.report({ node, messageId: 'domQuery' })
      }
    }

    return {
      MemberExpression(node) {
        checkProperty(node.property, node.computed, node.object)
      },

      Property(node) {
        if (node.parent?.type !== 'ObjectPattern') {
          return
        }

        const assignment = node.parent.parent
        const receiver =
          assignment?.type === 'VariableDeclarator'
            ? assignment.init
            : assignment?.type === 'AssignmentExpression'
              ? assignment.right
              : undefined

        checkProperty(node.key, node.computed, receiver)
      },

      NewExpression(node) {
        if (isBrowserGlobal(node.callee, xpathEvaluatorNames)) {
          context.report({ node: node.callee, messageId: 'domQuery' })
        }
      },
    }
  },
})
