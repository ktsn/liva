import { describe, expect, it } from 'vite-plus/test'
import { BrowserExecutor, MotionRuntime } from '@liva-ui/runtime'
import { evaluateCandidate } from '@liva-ui/runtime/features/preview'
import { standardFeatures } from '@liva-ui/runtime/internal'
import { compile } from '@liva-ui/compiler/internal'

function evaluate(source: string) {
  const result = compile(source, true)
  expect(result.diagnostics).toEqual([])

  const definition = result.definitions[0]
  const runtime = new MotionRuntime(
    new BrowserExecutor(console.warn),
    { ...definition, letBindings: [], layers: [] },
    {},
    console.warn,
  )

  return evaluateCandidate(runtime, standardFeatures, definition, (values) => values)
}

describe('editor candidate evaluation', () => {
  it('evaluates newly added spring timing in a Motion without spring playback', () => {
    const values = evaluate(`
      motion candidate {
        let timing = spring(duration: 400, bounce: 0.25)
        @timing layer base { opacity: 1 }
      }
    `)

    expect(values.timing).toEqual({ kind: 'spring-duration', durationMs: 400, bounce: 0.25 })
  })

  it('evaluates a new reactive controller call in the candidate scope', () => {
    const values = evaluate(`
      motion candidate {
        let movement = link(input: 20, component: "x")
        layer base { translate := movement }
      }
    `)

    expect(values.movement).toMatchObject({ value: { x: 20 } })
  })
})
