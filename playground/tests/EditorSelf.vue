<script setup lang="ts">
import { ref } from 'vue'

const active = ref(false)
</script>

<template>
  <button
    v-liva:rooted="{ active }"
    aria-label="Self fixture"
    :aria-pressed="active"
    @click="active = !active"
  >
    <span v-liva-target:icon>Root target</span>
  </button>
</template>

<liva lang="liva">
motion rooted(active: boolean) {
  layer selection {
    @tween(duration: 400, easing: linear)
    opacity: 1
    self { @tween(duration: 200, easing: linear); scale: 1 }
    icon { rotate: 0deg }

    state off initial {}
    state on {
      opacity: .5
      self { scale: 1.5 }
      icon { rotate: 45deg }
    }

    transition off -> on when active {
      @tween(duration: 400, easing: linear)
      opacity ~> {}
      self { @tween(duration: 200, easing: linear); scale ~> {} }
    }
    transition on -> off when !active {}
  }

  enter {
    @tween(duration: 400, easing: linear)
    opacity: 0
    self { @tween(duration: 200, easing: linear); scale: .8 }
  }

  leave {
    @tween(duration: 400, easing: linear)
    opacity: 0
    self { @tween(duration: 200, easing: linear); scale: .8 }
  }
}
</liva>
