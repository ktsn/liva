export interface FeatureFixture {
  readonly motion: string
  readonly script?: string
  readonly presence?: boolean
}

const spring = `
  @spring(duration: 300)
  layer springPlayback when active { button { rotate: 10deg } }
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
  @tween(duration: 100, easing: linear)
  enter { button { opacity: 0 } }
  @tween(duration: 100, easing: linear)
  leave { button { opacity: 0 } }
`

const sources = `
  let pointer = drag(target: button)
  let ui = interaction(target: button)
  layer dragging when pointer.active { button { --drag-x: \${pointer.offset.x}px @instant } }
  layer hovered when ui.hover { button { opacity: 0.8 @tween(easing: ease) } }
  layer ready when pointer.released { button { opacity: 1 @tween(easing: easeIn) } }
`

const easings = `
  layer timing when active {
    button {
      opacity ~> { 0%: 0.5 @stepStart; 50%: 0.8 @stepEnd; 100%: 1 @easeInOut }
      scale: 1.1 @tween(easing: easeOut)
      box-shadow: 0 0 2px black @tween(easing: steps(count: 3))
      color: red @tween(easing: cubicBezier(x1: 0.3, y1: 0, x2: 0.7, y2: 1))
    }
  }
`

/** Additional production fixtures, in the order used by the PR report. */
export const featureFixtures = {
  spring: { label: 'Spring', motion: spring },
  controller: { label: 'Controller', motion: link },
  layout: { label: 'Layout', motion: layout },
  presence: { label: 'Presence', motion: presence, presence: true },
  full: {
    label: 'Full',
    // Both revisions must compile identical input across the timeout API change.
    // Expose the implementation so it contributes to the shipped size on both.
    script: `import { timeoutFeature } from 'liva:runtime/features/timeout'
defineExpose({ timeoutFeature })`,
    motion: spring + link + layout + presence + sources + easings,
    presence: true,
  },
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
