import type { FunctionArguments } from '../evaluation/reactive-value.ts'
import { numeric } from '../evaluation/timing-builtins.ts'
import { reactiveBuiltinFeature } from './reactive/index.ts'

/** Draws from a closed interval. The call store owns the sample and its argument lifetime. */
function random(args: FunctionArguments): number {
  const min = numeric(args, 'min', 0)
  const max = numeric(args, 'max', 1)

  if (min >= max) {
    return min
  }

  // Map the half-open source to 2^32 equally spaced points including both endpoints.
  const unit = Math.floor(Math.random() * 2 ** 32) / (2 ** 32 - 1)

  // The span can overflow for finite bounds of opposite sign. Interpolate by
  // weights instead, clamping any rounding error at the edges of a narrow range.
  return Math.max(min, Math.min(max, min * (1 - unit) + max * unit))
}

export const randomFeature = /* @__PURE__ */ reactiveBuiltinFeature('math.random', random, 'random')
