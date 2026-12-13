import { describe, expect, it } from 'vite-plus/test'
import { controllerSnapshot, propertyController } from './controllers.ts'
import { link } from '../features/link/link.ts'

describe('controller capability validation', () => {
  it('rejects forged records and ordinary values as property owners', () => {
    expect(() => propertyController({ value: 1, attached: true })).toThrow('capability')
    expect(() => propertyController(1)).toThrow('capability')
    expect(() => Reflect.apply(propertyController, undefined, [null])).toThrow('capability')
  })

  it('rejects non-record controller observations', () => {
    const controller = propertyController(link({ input: 1 }).value)

    expect(() => controllerSnapshot(controller, 1)).toThrow('readable records')
  })

  it('copies readable fields without transferring the controller capability', () => {
    const snapshot = link({ input: 1 }).value

    if (typeof snapshot !== 'object') {
      throw new Error('Link must expose a readable record')
    }

    const copied = { ...snapshot }

    expect(copied).toEqual({ value: 1, velocity: 0, attached: false })
    expect(() => propertyController(copied)).toThrow('capability')
  })
})
