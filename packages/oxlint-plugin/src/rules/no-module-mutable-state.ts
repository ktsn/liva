import {
  defineRule,
  type ESTree,
  type Reference,
  type SourceCode,
  type Variable,
} from 'vite-plus/lint/plugins'

const mutators = {
  Map: new Set(['set', 'delete', 'clear']),
  Set: new Set(['add', 'delete', 'clear']),
  Array: new Set([
    'copyWithin',
    'fill',
    'pop',
    'push',
    'reverse',
    'shift',
    'sort',
    'splice',
    'unshift',
  ]),
  Object: new Set<string>(),
}

function isReadonlyType(type: ESTree.TSType | undefined) {
  if (type?.type === 'TSTypeOperator') {
    return type.operator === 'readonly'
  }

  return (
    type?.type === 'TSTypeReference' &&
    type.typeName.type === 'Identifier' &&
    ['const', 'ReadonlyArray', 'ReadonlyMap', 'ReadonlySet'].includes(type.typeName.name)
  )
}

/** Finds a runtime export of the original binding, including an export list or default export. */
function isExportReference({ identifier }: Reference) {
  const parent = identifier.parent

  return (
    parent?.type === 'ExportDefaultDeclaration' ||
    (parent.type === 'ExportSpecifier' &&
      parent.local === identifier &&
      parent.exportKind !== 'type' &&
      parent.parent?.type === 'ExportNamedDeclaration' &&
      parent.parent.exportKind !== 'type')
  )
}

/** Functions and instance field initializers may run after the module has loaded. */
function isDeferred({ from }: Reference) {
  for (let scope: typeof from | null = from; scope; scope = scope.upper) {
    if (scope.type === 'function') {
      return true
    }

    if (scope.type === 'class-field-initializer') {
      const field = scope.block.parent

      if (field?.type === 'PropertyDefinition' && !field.static) {
        return true
      }
    }
  }

  return false
}

/** Recognizes writes rooted at the binding and mutators called on the collection itself. */
function isDirectWrite({ identifier }: Reference, methods: ReadonlySet<string>) {
  let receiver: ESTree.Node = identifier

  while (receiver.parent?.type === 'MemberExpression' && receiver.parent.object === receiver) {
    receiver = receiver.parent

    const operation: ESTree.Node | null = receiver.parent

    if (!operation) {
      return false
    }

    if (
      (operation.type === 'AssignmentExpression' && operation.left === receiver) ||
      (operation.type === 'UpdateExpression' && operation.argument === receiver) ||
      (operation.type === 'UnaryExpression' && operation.operator === 'delete') ||
      ((operation.type === 'ForInStatement' || operation.type === 'ForOfStatement') &&
        operation.left === receiver)
    ) {
      return true
    }

    if (
      receiver.object === identifier &&
      operation.type === 'CallExpression' &&
      operation.callee === receiver
    ) {
      const { property } = receiver

      if (!receiver.computed && property.type === 'Identifier') {
        return methods.has(property.name)
      }

      if (receiver.computed && property.type === 'Literal' && typeof property.value === 'string') {
        return methods.has(property.value)
      }
    }
  }

  return false
}

/** Classifies direct collection initializers and checks how the original binding is used. */
function hasSharedCollection(
  source: SourceCode,
  node: ESTree.VariableDeclarator,
  variable: Variable,
) {
  if (node.id.type !== 'Identifier') {
    return false
  }

  let exposedType = node.id.typeAnnotation?.typeAnnotation
  let init = node.init

  while (
    init?.type === 'TSAsExpression' ||
    init?.type === 'TSTypeAssertion' ||
    init?.type === 'TSSatisfiesExpression' ||
    init?.type === 'TSNonNullExpression'
  ) {
    if (init.type === 'TSAsExpression' || init.type === 'TSTypeAssertion') {
      exposedType ??= init.typeAnnotation
    }

    init = init.expression
  }

  let kind: keyof typeof mutators
  if (init?.type === 'ArrayExpression') {
    kind = 'Array'
  } else if (init?.type === 'ObjectExpression') {
    kind = 'Object'
  } else if (
    init?.type === 'NewExpression' &&
    init.callee.type === 'Identifier' &&
    source.isGlobalReference(init.callee)
  ) {
    const { name } = init.callee

    if (name === 'WeakMap' || name === 'WeakSet') {
      return true
    }

    if (name !== 'Map' && name !== 'Set' && name !== 'Array' && name !== 'Object') {
      return false
    }

    kind = name
  } else {
    return false
  }

  const exported =
    node.parent.parent?.type === 'ExportNamedDeclaration' ||
    variable.references.some(isExportReference)
  const literal = init.type === 'ObjectExpression' || init.type === 'ArrayExpression'

  if (exported && !literal && !isReadonlyType(exposedType)) {
    return true
  }

  // Exported literals can be configuration. Check writes to their local bindings.
  return variable.references.some(
    (ref) => isDirectWrite(ref, mutators[kind]) && ((exported && literal) || isDeferred(ref)),
  )
}

export const noModuleMutableState = defineRule({
  meta: {
    messages: {
      owner:
        'Give this shared mutable state an explicit owner, such as a runtime instance, prepared bundle, or operation context.',
    },
  },

  create(context) {
    const source = context.sourceCode

    return {
      'Program:exit'(program) {
        // Oxlint can parse TypeScript files without imports or exports as scripts.
        const scope = source.scopeManager.acquire(program, true)

        if (!scope) {
          return
        }

        const reported = new Set<ESTree.VariableDeclarator>()

        for (const variable of scope.variables) {
          for (const { node, parent } of variable.defs) {
            if (
              node.type !== 'VariableDeclarator' ||
              parent?.type !== 'VariableDeclaration' ||
              parent.declare ||
              reported.has(node)
            ) {
              continue
            }

            if (
              parent.kind === 'let' ||
              parent.kind === 'var' ||
              hasSharedCollection(source, node, variable)
            ) {
              reported.add(node)
              context.report({ node: node.id, messageId: 'owner' })
            }
          }
        }
      },
    }
  },
})
