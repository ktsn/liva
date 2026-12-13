import { defineRule, type ESTree, type Scope } from 'vite-plus/lint/plugins'

export const noInlinePickOrOmit = defineRule({
  meta: {
    messages: {
      nameType:
        'If you can define the shared fields directly, extract a base type and extend it. If you need {{utility}}, give its result a descriptive type alias and reference that alias here.',
    },
  },

  create(context) {
    /** Reports standard utility type references embedded in another type or heritage clause. */
    function checkUtilityType(node: ESTree.Node, name: ESTree.Node) {
      let identifier = name
      let qualifier: ESTree.Node | undefined

      if (name.type === 'TSQualifiedName') {
        identifier = name.right
        qualifier = name.left
      } else if (name.type === 'MemberExpression' && !name.computed) {
        identifier = name.property
        qualifier = name.object
      }

      if (identifier.type !== 'Identifier') {
        return
      }

      const utility = identifier.name

      if (utility !== 'Pick' && utility !== 'Omit') {
        return
      }

      if (qualifier && (qualifier.type !== 'Identifier' || qualifier.name !== 'globalThis')) {
        return
      }

      // Oxlint can resolve a type reference to a value in script scope. Check type bindings only.
      const referenceName = qualifier ?? identifier

      for (
        let scope: Scope | null = context.sourceCode.getScope(referenceName);
        scope;
        scope = scope.upper
      ) {
        const binding = scope.set.get(referenceName.name)

        if (
          binding?.defs.some((def) => 'isTypeDefinition' in def && def.isTypeDefinition === true)
        ) {
          return
        }
      }

      if (node.parent?.type === 'TSTypeAliasDeclaration' && node.parent.typeAnnotation === node) {
        return
      }

      context.report({ node, messageId: 'nameType', data: { utility } })
    }

    return {
      TSTypeReference(node) {
        checkUtilityType(node, node.typeName)
      },
      TSInterfaceHeritage(node) {
        checkUtilityType(node, node.expression)
      },
      TSClassImplements(node) {
        checkUtilityType(node, node.expression)
      },
    }
  },
})
