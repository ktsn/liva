import type { Definition, Frame, Transition } from '@liva/runtime'

function validateOffsets(frames: readonly Frame[]) {
  let previous = -1
  for (const { offset } of frames) {
    if (!Number.isFinite(offset) || offset < 0 || offset > 1 || offset <= previous)
      throw new Error('Invalid or duplicate generated keyframe offset')
    previous = offset
  }
}

function validateTransition(transition: Transition | undefined) {
  for (const { properties } of transition?.targets ?? []) {
    for (const { keyframes } of properties) {
      if (keyframes) validateOffsets(keyframes)
    }
  }
}

/** Generated tracks are serialized in strictly increasing offset order. */
export function validateFrameOrder(definitions: readonly Definition[]) {
  for (const definition of definitions) {
    validateTransition(definition.enter)
    validateTransition(definition.leave)

    for (const layer of definition.layers) {
      for (const scope of [layer, ...(layer.states ?? [])]) {
        for (const { properties } of scope.targets) {
          for (const property of properties) {
            if ('value' in property && property.value.kind === 'keyframes')
              validateOffsets(property.value.frames)
          }
        }
      }

      for (const { transition } of layer.transitions ?? []) validateTransition(transition)
    }
  }
}
