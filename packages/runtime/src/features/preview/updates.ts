import type { FeatureAppContext } from '../../execution/feature.ts'

const updateKey = /* @__PURE__ */ Symbol('preview update')
type Registry = FeatureAppContext['roots'] & { readonly [updateKey]?: () => object | undefined }

// The registry belongs to one app even when the same plugin is installed in
// several apps. Bind before any Motion (including a detached leave) is created.
export function bindPreviewUpdates(roots: Registry, read: () => object | undefined) {
  Object.defineProperty(roots, updateKey, { value: read })
}

export function previewUpdates(roots: Registry) {
  return roots[updateKey]
}
