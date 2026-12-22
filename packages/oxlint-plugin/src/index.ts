import { definePlugin } from 'vite-plus/lint/plugins'
import { noInlinePickOrOmit } from './rules/no-inline-pick-or-omit.ts'
import { noModuleMutableState } from './rules/no-module-mutable-state.ts'
import { noVueDomMutation } from './rules/no-vue-dom-mutation.ts'
import { noVueDomQuery } from './rules/no-vue-dom-query.ts'
import { preferNativePrivate } from './rules/prefer-native-private.ts'

export default definePlugin({
  meta: { name: 'liva' },
  rules: {
    'no-inline-pick-or-omit': noInlinePickOrOmit,
    'no-module-mutable-state': noModuleMutableState,
    'no-vue-dom-mutation': noVueDomMutation,
    'no-vue-dom-query': noVueDomQuery,
    'prefer-native-private': preferNativePrivate,
  },
})
