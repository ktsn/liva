import type { App, ComponentCustomOptions } from 'vue'
import * as builtins from '../../../runtime/src/__test__/helpers/builtins.ts'
import { createCompiledLivaPlugin } from '../compiled.ts'
import { livaEntry } from '../presence.ts'

/** Supplies component metadata for directive tests that construct their own definitions. */
export function createTestLivaPlugin(options?: Parameters<typeof createCompiledLivaPlugin>[0]) {
  const features = builtins.testMotionFeatures(
    (...args) => builtins.callBuiltin(...args),
    ['resource', 'source'],
  )

  return {
    install(app: App) {
      app.mixin({
        beforeCreate() {
          const component: ComponentCustomOptions = this.$options

          if (!component.livaDefinitions || component.livaFeatures) {
            return
          }

          component.livaFeatures = Object.fromEntries(
            component.livaDefinitions.map(({ name }) => [name, features]),
          )
        },
      })

      app.directive('liva-entry', livaEntry)
      app.use(createCompiledLivaPlugin(options))
    },
  }
}
