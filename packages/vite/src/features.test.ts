import { describe, expect, it } from 'vite-plus/test'
import { readFileSync } from 'node:fs'
import type { Definition, Timing } from '@liva-ui/runtime'
import { compile, type Compilation } from '@liva-ui/compiler/internal'
import { emitFeatures, motionFeatures } from './features.ts'
import { staticTiming } from './static-timing.ts'

function definitions(source: string): Compilation['definitions'] {
  const result = compile(source, false)

  expect(result.diagnostics).toEqual([])

  return result.definitions
}

describe('compiled feature imports', () => {
  it('includes dependencies of locals used only in an event handler', () => {
    const [motion] = definitions(`
      motion card {
        let pointer = drag(target: self)
        layer base {
          on pointer.release {
            let ui = interaction(target: self)
            event released when ui.hover
          }
        }
      }
    `)

    expect(motionFeatures(motion).reactive).toEqual(new Set(['drag', 'interaction']))
  })

  it('imports math for live calls and constants but omits folded expressions', () => {
    const motions = definitions(`
      motion live(x: number) { layer base { scale: \${math.abs(value: x)} } }
      motion constant { layer base { scale: \${math.pi} } }
      motion folded { @tween(duration: math.hypot(x: 3, y: 4)) layer base { scale: 1 } }
    `)

    const generated = emitFeatures(motions, staticTiming(motions))

    expect(generated.imports).toBe(
      'import { mathAbsFeature, mathFeature } from "liva:runtime/features/math";',
    )
    expect(generated.motions).toContain('["live"]: [mathAbsFeature]')
    expect(generated.motions).toContain('["constant"]: [mathFeature]')
    expect(generated.motions).toContain('["folded"]: []')
  })

  it('includes reactive functions used inside object properties', () => {
    const motions = definitions(`
      motion track {
        let sources = { pointer: drag(target: self) }
        layer base { opacity: 0 }
        layer active when sources.pointer.active { opacity: 1 }
      }
    `)

    const generated = emitFeatures(motions, staticTiming(motions))

    expect(generated.motions).toContain('[reactiveFeature, dragFeature]')
  })

  it('shares a reactive dependency across built-in calls in one production motion', () => {
    const motions = definitions(`
      motion track(active: boolean) {
        let ui = interaction(target: self)
        let timer = timeout(duration: 20)
        layer base { opacity: 0 }
        layer ready {
          state waiting initial {}
          state done { opacity: 1 }
          on timer.elapsed { transition waiting -> done when active && ui.hover }
        }
      }
    `)
    const generated = emitFeatures(motions, staticTiming(motions))

    expect(generated.motions).toContain('[reactiveFeature, interactionFeature, timeoutFeature]')
    expect(generated.imports.match(/import \{ reactiveFeature \}/g)).toHaveLength(1)
  })

  it('deduplicates shared imports and attaches each implementation only to its Motion', () => {
    const generated = emitFeatures(
      definitions(`
      motion first {
        @tween(easing: linear)
        layer base { opacity: 1 }
      }
      motion second {
        @tween(easing: easeOut)
        layer base { $layout: position }
      }
      motion plain {
        layer base { opacity: 1 }
      }
    `),
    )

    expect(generated.imports.split('\n')).toEqual([
      'import { linearFeature } from "liva:runtime/features/linear";',
      'import { tweenFeature } from "liva:runtime/features/tween";',
      'import { easeOutFeature } from "liva:runtime/features/ease-out";',
      'import { layoutFeature } from "liva:runtime/features/layout";',
    ])
    expect(generated.motions).toContain('["first"]: [linearFeature, tweenFeature]')
    expect(generated.motions).toContain('["second"]: [easeOutFeature, tweenFeature, layoutFeature]')
    expect(generated.motions).toContain('["plain"]: []')
    expect(generated.imports).not.toContain('presenceFeature')
  })

  it('follows aliases, nested arguments and inactive state timing', () => {
    const [definition] = definitions(`
      motion fade(active: boolean, instant: number) {
        let curve = steps(count: 3)
        let easing = curve
        event ready when instant > 0
        let slow = spring(duration: 400)
        let timing = tween(duration: instant, easing: easing)

        @timing
        layer selection {
          state off initial { opacity: 0 }
          @slow
          state on { opacity: 1 }
          transition off -> on when active
        }

        @tween(easing: easeOut)
        leave { opacity: 0 }
      }
    `)
    const features = motionFeatures(definition)

    expect(features.functions).toEqual(new Set(['steps', 'spring', 'tween']))
    expect(features.constants).toEqual(new Set(['easeOut']))
    expect(features.spring).toBe(true)
    expect(features.presence).toBe(true)
  })

  it('recognizes compiler-generated controller call bindings independently of spring', () => {
    const [definition] = definitions(`
      motion dragCard(offset: number) {
        layer base { translate := link(input: offset, component: "x") }
      }
    `)
    const features = motionFeatures(definition)
    const generated = emitFeatures([definition])

    expect(generated.imports).toContain('import { linkFeature }')
    expect(generated.motions).toContain('["dragCard"]: [linkFeature, controllerFeature]')
    expect(features.controllers).toBe(true)
    expect(features.reactive).toEqual(new Set(['link']))
    expect(features.spring).toBe(false)
  })

  it('finds layout timing in the validated directional transition and nested target', () => {
    const source = readFileSync(
      new URL('../../../fixtures/layout-config.liv', import.meta.url),
      'utf8',
    )
    const [definition] = definitions(source)
    const features = motionFeatures(definition)

    expect(features.layout).toBe(true)
    expect(features.functions).toEqual(new Set(['tween', 'spring']))
    expect(features.constants).toEqual(new Set(['instant']))
  })
  it('collects style and lifecycle frame easing and CSS interpolations', () => {
    const [definition] = definitions(`
      motion fade(linear: number) {
        @tween(easing: cubicBezier(x1: 0.2, y1: 0, x2: 0.8, y2: 1))
        layer base {
          opacity: 1
          translate ~> { 0%: 0 @easeIn; 100%: \${linear}px 0 }
        }

        @tween()
        enter { opacity ~> { 0%: 0 @easeOut } }
      }
    `)
    const features = motionFeatures(definition)
    const generated = emitFeatures([definition])

    expect(features.functions).toEqual(new Set(['tween', 'cubicBezier']))
    expect(features.constants).toEqual(new Set(['easeIn', 'easeOut']))
    expect(generated.imports).toContain('import { presenceFeature }')
  })

  it.each([
    [{ kind: 'tween', durationMs: 400, easing: 'linear' }, false],
    [{ kind: 'spring-duration', durationMs: 400, bounce: 0 }, true],
  ] satisfies [Timing, boolean][])(
    'selects playback for a serialized timing value of %j',
    (timing, needsSpring) => {
      const definition: Definition = {
        name: 'fade',
        layers: [{ name: 'base', timing, targets: [] }],
      }

      expect(motionFeatures(definition).spring).toBe(needsSpring)
    },
  )
  it('defines lexical scope for shadowing by lets and named targets', () => {
    const generated = emitFeatures(
      definitions(`
      motion motion {
        let instant = tween(duration: 25)
        let ui = interaction(target: easeOut)

        @instant
        layer base when ui.hover { easeOut { opacity: 0.5 } }
      }
    `),
    )

    expect(generated.imports).toContain('import { tweenFeature }')
    expect(generated.imports).toContain('import { interactionFeature }')
    expect(generated.imports).not.toContain('instantFeature')
    expect(generated.imports).not.toContain('easeOutFeature')
  })
})
