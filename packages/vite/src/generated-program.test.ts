import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vite-plus/test'
import {
  decodeBundle,
  definitionRecords,
  loadGeneratedBundle,
  registerLayerProgram,
  selectStatefulLayer,
} from '@liva/runtime'
import { compile } from './compiler.ts'
import { emitLayerProgram } from './layer-program.ts'

describe('generated playback program', () => {
  it('omits a program when there are no definitions', () => {
    expect(emitLayerProgram([])).toBeUndefined()
  })

  it('registers stateless playback without importing a state selector', () => {
    const { definitions, diagnostics } = compile('motion fade { layer base { opacity: 1 } }', false)
    expect(diagnostics).toEqual([])

    const emitted = emitLayerProgram(definitions)!
    const bundle = loadGeneratedBundle(JSON.stringify({ schemaVersion: 3, definitions }))

    runInNewContext(emitted.register, { bundle, registerLayerProgram })

    expect(emitted.imports).not.toContain('selectStatefulLayer')
    expect(emitted.register).not.toContain('selectStatefulLayer')
  })

  it('registers frozen declaration and let records after serialization', () => {
    const authored = `motion fade(enabled: boolean, duration: number) {
      let visible = !waiting
      let waiting = timeout(when: enabled, duration: 10)
      @tween(duration: duration, easing: linear)
      layer base {
        $layout: position
        opacity: 1
      }
      layer active {
        state off initial { opacity: 0 }
        state on { opacity: 1 }
        transition off -> on when visible
      }
    }`
    const { definitions, diagnostics } = compile(authored, false)
    expect(diagnostics).toEqual([])
    const emitted = emitLayerProgram(definitions)!
    const json = JSON.stringify({ schemaVersion: 3, definitions })
    decodeBundle(json)
    const bundle = loadGeneratedBundle(json)
    runInNewContext(emitted.register, {
      bundle,
      registerLayerProgram,
      selectStatefulLayer,
    })
    const records = definitionRecords(bundle.definitions)
    expect(records).toContain(bundle.definitions[0].layers[1].states![1])
    expect(emitted.register).toContain('selectStatefulLayer')
    expect(Object.isFrozen(records.at(-1))).toBe(true)
  })
})
