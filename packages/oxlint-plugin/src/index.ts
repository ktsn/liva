import { definePlugin } from 'vite-plus/lint/plugins'
import { noModuleMutableState } from './rules/no-module-mutable-state.ts'

export default definePlugin({
  meta: { name: 'liva' },
  rules: { 'no-module-mutable-state': noModuleMutableState },
})
