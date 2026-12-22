import selectorParser from 'postcss-selector-parser'

import { propertyName } from '../ast.ts'
import { defineRule } from 'vite-plus/lint/plugins'

const selectorMethods = new Set([
  'querySelector',
  'querySelectorAll',
  'closest',
  'matches',
  'locator',
])

export const noCssClassInUiTests = defineRule({
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      classSelector: 'Use a role, accessible name, ARIA state or test ID instead of a CSS class.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression') {
          return
        }

        const method = propertyName(node.callee.property, node.callee.computed)
        const selector = propertyName(node.arguments[0])

        if (!selector) {
          return
        }

        let forbidden = method === 'getElementsByClassName'

        if (method && selectorMethods.has(method)) {
          // Parse CSS so escaped dots and attribute values remain valid.
          try {
            selectorParser((root) => {
              root.walkClasses(() => {
                forbidden = true
              })
              root.walkAttributes(({ attribute }) => {
                forbidden ||= attribute.toLowerCase() === 'class'
              })
            }).processSync(selector)
          } catch {
            // Some locator strings are not CSS.
          }
        }

        if (forbidden) {
          context.report({ node: node.arguments[0], messageId: 'classSelector' })
        }
      },
    }
  },
})
