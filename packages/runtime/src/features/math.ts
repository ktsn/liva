import { finite } from '../evaluation/expression.ts'
import { numeric } from '../evaluation/timing-builtins.ts'
import type { Feature, FeatureScope } from '../execution/feature.ts'

const functions: FeatureScope['functions'] = {
  'math.abs': (args) => Math.abs(numeric(args, 'value')),
  'math.min': (args) => Math.min(numeric(args, 'a'), numeric(args, 'b')),
  'math.max': (args) => Math.max(numeric(args, 'a'), numeric(args, 'b')),
  'math.clamp': (args) =>
    Math.max(numeric(args, 'min'), Math.min(numeric(args, 'max'), numeric(args, 'value'))),
  'math.floor': (args) => Math.floor(numeric(args, 'value')),
  'math.ceil': (args) => Math.ceil(numeric(args, 'value')),
  'math.round': (args) => Math.round(numeric(args, 'value')),
  'math.sqrt': (args) => finite(Math.sqrt(numeric(args, 'value'))),
  'math.hypot': (args) => finite(Math.hypot(numeric(args, 'x'), numeric(args, 'y'))),
  'math.sin': (args) => Math.sin(numeric(args, 'angle')),
  'math.cos': (args) => Math.cos(numeric(args, 'angle')),
  'math.tan': (args) => finite(Math.tan(numeric(args, 'angle'))),
  'math.atan2': (args) => Math.atan2(numeric(args, 'y'), numeric(args, 'x')),
}

const constants = { math: { pi: Math.PI } }

export const mathFeature = {
  id: 'math',
  scope: () => ({ constants, functions }),
} satisfies Feature
