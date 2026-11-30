import { planPresence } from '../presence.ts'
import { presenceReferencePlugin } from '../presence-reference.ts'

export const presenceFeatureBuild = {
  id: 'presence',
  transformSfc: planPresence,
  renderPlugin: presenceReferencePlugin,
}
