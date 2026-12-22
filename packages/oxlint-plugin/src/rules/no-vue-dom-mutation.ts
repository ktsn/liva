import { defineRule, type ESTree, type Scope } from 'vite-plus/lint/plugins'
import { propertyName } from '../property-name.ts'

function unwrap(node: ESTree.Node): ESTree.Node {
  switch (node.type) {
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'ChainExpression':
      return unwrap(node.expression)
    default:
      return node
  }
}

function key(node: ESTree.Node) {
  return node.type === 'MemberExpression' ? propertyName(node.property, node.computed) : undefined
}

function isElementType(type: ESTree.TSType | undefined): boolean {
  if (type?.type === 'TSUnionType') {
    return type.types.some(isElementType)
  }

  return (
    type?.type === 'TSTypeReference' &&
    type.typeName.type === 'Identifier' &&
    /^(?:(?:HTML|SVG|MathML)\w*)?Element$/.test(type.typeName.name)
  )
}

export const noVueDomMutation = defineRule({
  meta: {
    messages: { mutation: 'Use Vue bindings to update styles, classes and data attributes.' },
  },

  create(context) {
    if (!context.filename.endsWith('.vue')) {
      return {}
    }

    // Only follow receivers with DOM provenance. Models can also have style and dataset fields.
    function receiverKind(node: ESTree.Node, seen = new Set<ESTree.Node>()): string | undefined {
      if (seen.has(node)) {
        return undefined
      }
      seen.add(node)

      switch (node.type) {
        case 'TSAsExpression':
        case 'TSTypeAssertion':
        case 'TSSatisfiesExpression':
          return isElementType(node.typeAnnotation)
            ? 'element'
            : receiverKind(node.expression, seen)
        case 'TSNonNullExpression':
        case 'ChainExpression':
          return receiverKind(node.expression, seen)
        case 'Identifier':
          for (
            let scope: Scope | null = context.sourceCode.getScope(node);
            scope;
            scope = scope.upper
          ) {
            const variable = scope.set.get(node.name)
            if (!variable?.defs.length) {
              continue
            }

            const id = variable.identifiers[0]
            const type = id?.typeAnnotation?.typeAnnotation
            if (isElementType(type)) {
              return 'element'
            }
            if (type?.type === 'TSTypeReference' && type.typeName.type === 'Identifier') {
              if (type.typeName.name === 'VNode') {
                return 'vnode'
              }
              if (type.typeName.name.endsWith('Event')) {
                return 'event'
              }
            }

            const declaration = id?.parent
            return declaration?.type === 'VariableDeclarator' && declaration.init
              ? receiverKind(declaration.init, seen)
              : undefined
          }
          return node.name === 'document' || node.name === 'Object' ? node.name : undefined

        case 'MemberExpression': {
          const name = key(node)
          const owner = receiverKind(node.object, seen)
          if (
            owner === 'element' &&
            (name === 'style' || name === 'dataset' || name === 'classList')
          ) {
            return name
          }
          if (
            (owner === 'ref' && name === 'value') ||
            (owner === 'vnode' && name === 'el') ||
            (owner === 'event' && (name === 'target' || name === 'currentTarget')) ||
            (owner === 'document' && (name === 'body' || name === 'documentElement')) ||
            (owner === 'element' && name === 'parentElement') ||
            name === '$el'
          ) {
            return 'element'
          }
          return undefined
        }
        case 'CallExpression': {
          const name = node.callee.type === 'Identifier' ? node.callee.name : key(node.callee)
          if (
            name === 'useTemplateRef' ||
            ((name === 'ref' || name === 'shallowRef') &&
              isElementType(node.typeArguments?.params[0]))
          ) {
            return 'ref'
          }
          if (node.callee.type === 'MemberExpression') {
            const owner = receiverKind(node.callee.object, seen)
            if (
              (owner === 'document' &&
                (name === 'createElement' ||
                  name === 'createElementNS' ||
                  name === 'getElementById')) ||
              ((owner === 'document' || owner === 'element') &&
                (name === 'querySelector' || name === 'closest'))
            ) {
              return 'element'
            }
          }
        }
      }
      return undefined
    }

    function check(target: ESTree.Node, call?: ESTree.CallExpression) {
      const member = unwrap(target)
      if (member.type !== 'MemberExpression') {
        return
      }

      const name = key(member)
      const group = receiverKind(member.object)
      const destination = group === 'Object' && name === 'assign' && call?.arguments[0]
      if (destination) {
        const kind = receiverKind(destination)
        if (kind === 'style' || kind === 'dataset') {
          context.report({ node: destination, messageId: 'mutation' })
        }
        return
      }

      const attribute = call?.arguments[0]
      const direct = call
        ? (name === 'setAttribute' || name === 'removeAttribute' || name === 'toggleAttribute') &&
          attribute &&
          /^(class|style|data-.+)$/i.test(propertyName(unwrap(attribute), true) ?? '')
        : name === 'style' || name === 'className' || name === 'classList'
      const nested = call
        ? (group === 'style' && (name === 'setProperty' || name === 'removeProperty')) ||
          (group === 'classList' &&
            (name === 'add' || name === 'remove' || name === 'toggle' || name === 'replace'))
        : group === 'style' || group === 'dataset' || (group === 'classList' && name === 'value')

      if ((direct && group === 'element') || nested) {
        context.report({ node: member, messageId: 'mutation' })
      }
    }

    return {
      AssignmentExpression(node) {
        check(node.left)
      },
      UpdateExpression(node) {
        check(node.argument)
      },
      UnaryExpression(node) {
        if (node.operator === 'delete') {
          check(node.argument)
        }
      },
      CallExpression(node) {
        check(node.callee, node)
      },
    }
  },
})
