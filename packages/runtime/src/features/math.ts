import { finite } from '../evaluation/expression.ts'
import { numeric } from '../evaluation/timing-builtins.ts'
import type { Feature, FeatureScope } from '../execution/feature.ts'

function mathFunction(name: string, implementation: FeatureScope['functions'][string]): Feature {
  const functions = { [`math.${name}`]: implementation }

  return {
    id: `math${name[0].toUpperCase()}${name.slice(1)}`,
    module: 'math',
    scope: () => ({ functions }),
  }
}

export const mathAbsFeature = /* @__PURE__ */ mathFunction('abs', (args) =>
  Math.abs(numeric(args, 'value')),
)
export const mathMinFeature = /* @__PURE__ */ mathFunction('min', (args) =>
  Math.min(numeric(args, 'a'), numeric(args, 'b')),
)
export const mathMaxFeature = /* @__PURE__ */ mathFunction('max', (args) =>
  Math.max(numeric(args, 'a'), numeric(args, 'b')),
)
export const mathClampFeature = /* @__PURE__ */ mathFunction('clamp', (args) =>
  Math.max(numeric(args, 'min'), Math.min(numeric(args, 'max'), numeric(args, 'value'))),
)
export const mathFloorFeature = /* @__PURE__ */ mathFunction('floor', (args) =>
  Math.floor(numeric(args, 'value')),
)
export const mathCeilFeature = /* @__PURE__ */ mathFunction('ceil', (args) =>
  Math.ceil(numeric(args, 'value')),
)
export const mathRoundFeature = /* @__PURE__ */ mathFunction('round', (args) =>
  Math.round(numeric(args, 'value')),
)
export const mathSqrtFeature = /* @__PURE__ */ mathFunction('sqrt', (args) =>
  finite(Math.sqrt(numeric(args, 'value'))),
)
export const mathHypotFeature = /* @__PURE__ */ mathFunction('hypot', (args) =>
  finite(Math.hypot(numeric(args, 'x'), numeric(args, 'y'))),
)
export const mathSinFeature = /* @__PURE__ */ mathFunction('sin', (args) =>
  Math.sin(numeric(args, 'angle')),
)
export const mathCosFeature = /* @__PURE__ */ mathFunction('cos', (args) =>
  Math.cos(numeric(args, 'angle')),
)
export const mathTanFeature = /* @__PURE__ */ mathFunction('tan', (args) =>
  finite(Math.tan(numeric(args, 'angle'))),
)
export const mathAtan2Feature = /* @__PURE__ */ mathFunction('atan2', (args) =>
  Math.atan2(numeric(args, 'y'), numeric(args, 'x')),
)

const constants = { math: { pi: Math.PI } }

export const mathFeature = {
  id: 'math',
  scope: () => ({ constants }),
} satisfies Feature
