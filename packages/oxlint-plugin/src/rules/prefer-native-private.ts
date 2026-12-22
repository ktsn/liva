import { defineRule, type ESTree } from 'vite-plus/lint/plugins'

export const preferNativePrivate = defineRule({
  meta: {
    messages: {
      nativePrivate: 'Use # instead of private and update references to this member.',
      parameterProperty: 'Declare a # field and assign the parameter to it in the constructor.',
    },
  },

  create(context) {
    function checkMember(
      node: ESTree.PropertyDefinition | ESTree.MethodDefinition | ESTree.AccessorProperty,
    ) {
      if (
        node.accessibility !== 'private' ||
        (node.type === 'MethodDefinition' && node.kind === 'constructor') ||
        (node.type === 'PropertyDefinition' && node.declare) ||
        (node.parent.parent?.type === 'ClassDeclaration' && node.parent.parent.declare)
      ) {
        return
      }

      context.report({ node: node.key, messageId: 'nativePrivate' })
    }

    return {
      PropertyDefinition: checkMember,
      MethodDefinition: checkMember,
      AccessorProperty: checkMember,
      TSParameterProperty(node) {
        if (node.accessibility === 'private') {
          context.report({ node, messageId: 'parameterProperty' })
        }
      },
    }
  },
})
