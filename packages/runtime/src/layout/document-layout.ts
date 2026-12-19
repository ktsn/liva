import { defineMetadata } from '../model/metadata.ts'
import type { LayoutScheduler } from './layout-scheduler.ts'

const layoutKey = /* @__PURE__ */ Symbol('document layout')

/** Shared by apps in one document. Effects and the paint revision outlive idle schedulers. */
interface DocumentLayout {
  readonly geometryAnimations: Set<Animation>
  paintRevision: number
  scheduler?: LayoutScheduler
}

export function existingDocumentLayout(
  document: Document & { readonly [layoutKey]?: DocumentLayout },
): DocumentLayout | undefined {
  return document[layoutKey]
}

/** Installs the document's layout state on first use without starting observation. */
export function documentLayout(document: Document): DocumentLayout {
  const existing = existingDocumentLayout(document)

  if (existing) {
    return existing
  }

  const layout: DocumentLayout = { geometryAnimations: new Set(), paintRevision: 0 }
  defineMetadata(document, layoutKey, layout)

  return layout
}
