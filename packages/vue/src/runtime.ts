import { Runtime, fullMotionFeatures } from '@liva/runtime'
import { createCompiledLivaPlugin, type LivaOptions } from './compiled.ts'
import { registerPresence } from './presence.ts'

export type { InstanceBinding, InstanceBounds, LivaOptions } from './compiled.ts'

/** Full integration for hand-authored definitions and explicit definition replacement. */
export function createLivaPlugin(options: LivaOptions = {}) {
  return createCompiledLivaPlugin({
    ...options,
    defaults: fullMotionFeatures,
    registerAssets: registerPresence,
    Runtime,
  })
}
