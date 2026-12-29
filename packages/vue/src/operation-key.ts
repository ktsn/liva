import type { InjectionKey } from 'vue'
import type { PresenceOperation } from '@liva-ui/runtime'

export const operationKey: InjectionKey<typeof PresenceOperation> = Symbol()
