<script setup lang="ts">
import { ref } from 'vue'

const active = ref(false)
const duration = ref(40)
const offset = ref(0)

function togglePlayback() {
  active.value = !active.value
  duration.value = 75
}
</script>

<template>
  <div>
    <button type="button" @click="togglePlayback">Toggle playback</button>
    <button type="button" @click="offset = 10">Move target</button>
  </div>
  <button
    v-liva:playback="{ active, duration, offset }"
    v-liva-target:button
    type="button"
    :style="{
      width: active ? '88px' : '68px',
      marginLeft: active ? '40px' : '',
      transform: active ? 'translateX(20px)' : '',
    }"
  >
    Replay
  </button>
</template>

<liva lang="liva">
motion playback(active: boolean, duration: number, offset: number) {
  let pointer = drag(target: button)
  let ui = interaction(target: button)

  layer base {
    @tween(duration: duration, easing: linear)
    button {
      $layout: position
      opacity: 0.3
      translate: 0px
      border-radius: 2px
    }
  }
  layer layout-size {
    button { $layout: position size }
  }

  layer linked when active {
    button { translate := link(input: offset, component: "x") }
  }

  layer counter {
    state off initial { button { --state: off } }
    state on {
      button {
        $layout: position size
        --state: on
        border-radius: 6px
        scale ~> { 50%: 0.9 @easeIn; 100%: 1 }
      }
    }
    transition off -> on when active {
      button { @tween(duration: duration); $layout ~> {} }
    }
    transition on -> off when !active {}
  }

  layer dragging when pointer.active { button { --drag-x: ${pointer.offset.x}px } }
  layer hovered when ui.hover { button { opacity: 0.7 } }
  layer ready {
    state idle initial {}
    state waiting {
      let timer = timeout(duration: 50)
      on timer.elapsed { transition -> done when active {} }
    }
    state done { button { opacity: 1 } }
    transition idle -> waiting when active {}
    transition waiting, done -> idle when !active {}
  }

  enter { @tween(duration: 20); button { opacity: 0 } }
  leave { @tween(duration: 20); button { opacity: 0 } }
}
</liva>
