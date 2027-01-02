export interface FeatureFixture {
  readonly motion: string
  readonly script?: string
  readonly presence?: boolean
}

// Both revisions compile the same fixture. Value suffixes work on either
// side of the block timing syntax change.
const spring = `
  layer springPlayback when active { button { rotate: 10deg @spring(duration: 300) } }
`
const link = `
  layer controlled when active {
    button { translate := link(input: 10, component: "x") }
  }
`
const layout = `
  layer projected { button { $layout: position } }
`
const presence = `
  enter { button { opacity: 0 @tween(duration: 100, easing: linear) } }
  leave { button { opacity: 0 @tween(duration: 100, easing: linear) } }
`

// Let bindings keep the timing implementations live through static timing folding.
const sources = `
  let bounce = spring(duration: 300)
  let immediate = instant
  let start = stepStart
  let end = stepEnd
  let smooth = easeInOut
  let duration = 100
  layer springPlayback when active { button { rotate: 10deg @bounce } }
  let pointer = drag(target: button)
  let ui = interaction(target: button)
  layer held when !active { button { translate := hold() } }
  layer dragging when pointer.active { button { --drag-x: \${pointer.offset.x}px @immediate } }
  layer hovered when ui.hover { button { opacity: 0.8 @tween(duration: duration, easing: ease) } }
  layer ready when pointer.released { button { opacity: 1 @tween(duration: duration, easing: easeIn) } }
`

const easings = `
  layer timing when active {
    button {
      opacity ~> { 0%: 0.5 @start; 50%: 0.8 @end; 75%: 0.9 @smooth; 100%: 1 }
      x: 10px @tween(duration: duration, easing: linear)
      scale: 1.1 @tween(duration: duration, easing: easeOut)
      box-shadow: 0 0 2px black @tween(duration: duration, easing: steps(count: 3))
      color: red @tween(duration: duration, easing: cubicBezier(x1: 0.3, y1: 0, x2: 0.7, y2: 1))
    }
  }
`

const math = `
  let x = pointer.offset.x
  let y = pointer.offset.y
  let angle = math.atan2(y: y, x: x)
  layer computed when active {
    button {
      --distance: \${math.hypot(x: x, y: y)}
      --bounded: \${math.clamp(value: math.abs(value: x), min: math.min(a: x, b: y), max: math.max(a: x, b: y))}
      --rounded: \${math.round(value: math.sqrt(value: x * x))} \${math.floor(value: y)} \${math.ceil(value: x)}
      --angles: \${math.sin(angle: angle)} \${math.cos(angle: angle)} \${math.tan(angle: math.pi / 4)}
    }
  }
`

const random = `
  layer sampled { button { --sample: \${math.random()} } }
`

/** Older comparison targets must only compile calls they support. */
export function fullFixture(hasMath: boolean, hasRandom: boolean) {
  return {
    label: 'Full',
    // Both revisions must compile identical input across the timeout API change.
    // Expose the implementation so it contributes to the shipped size on both.
    script: `import { timeoutFeature } from 'liva:runtime/features/timeout'
defineExpose({ timeoutFeature })`,
    motion:
      link +
      layout +
      presence +
      sources +
      easings +
      (hasMath ? math : '') +
      (hasRandom ? random : ''),
    presence: true,
  }
}

/** Additional production fixtures, in the order used by the PR report. */
export const featureFixtures = {
  spring: { label: 'Spring', motion: spring },
  controller: { label: 'Controller', motion: link },
  layout: { label: 'Layout', motion: layout },
  presence: { label: 'Presence', motion: presence, presence: true },
  full: fullFixture(true, true),
} satisfies Record<string, FeatureFixture & { label: string }>

export function fixtureSource(source: string, variant: FeatureFixture): string {
  source = source.replace('}\n</liva>', variant.motion + '}\n</liva>')

  if (variant.script) {
    source = source.replace('</script>', variant.script + '\n</script>')
  }

  if (variant.presence) {
    source = source
      .replace(
        '<template>\n  <button',
        '<template>\n  <button @click="active = !active">Toggle presence</button>\n  <button v-if="active"',
      )
      .replace('    @click="active = !active"\n', '')
  }

  return source
}
