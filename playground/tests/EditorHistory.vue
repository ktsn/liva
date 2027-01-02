<script setup lang="ts">
import { ref } from 'vue'
import Presence from './Presence.vue'

const visible = ref(false)
const pressed = ref(false)
const changed = ref(false)
const mounted = ref(true)
const open = ref(false)
const loaded = ref(false)
</script>

<template>
  <button @click="visible = true">Start enter</button>
  <button @click="pressed = true">Interrupt enter</button>
  <div v-if="visible" id="enter-probe" v-liva:replaceEnter="{ pressed }">Probe</div>
  <button @click="changed = true">Change private value</button>
  <div id="private-probe" v-liva:privateValue="{ changed }" />
  <div v-liva:distance="{ changed }">
    <span id="distance-child">Child</span>
  </div>
  <div id="fallback-probe" v-liva:fallback="{ changed }" />
  <button @click="mounted = !mounted">Toggle component</button>
  <Transition>
    <div v-if="mounted"><Presence /></div>
  </Transition>
  <button @click="open = !open">Toggle dialog</button>
  <button @click="loaded = true">Resolve request</button>
  <div v-show="open" id="shade" v-liva:shade>Shade</div>
  <div v-show="open" id="sheet" v-liva:sheet>Sheet</div>
  <div v-if="loaded" v-liva:response>Response</div>
</template>

<liva lang="liva">
motion replaceEnter(pressed: boolean) {
  layer base { @tween(duration: 300, easing: linear); scale: 1 }
  layer pressed when pressed { scale: 0.9 }

  enter { @tween(duration: 1000, easing: linear); scale: 0.5 }
}

motion privateValue(changed: boolean) {
  layer base { @tween(duration: 500); --secret: 98765 }
  layer changed when changed { --secret: 12345 }
}

motion distance(changed: boolean) {
  layer base { @tween(duration: 500); --distance: 1px }
  layer changed when changed { --distance: 3px }
}

motion fallback(changed: boolean) {
  layer base { @tween(duration: 500); translate: 0px }
  layer changed when changed { translate: var(--offset幅, var(--alias)) }
}

motion shade {
  layer base { opacity: 1 }
  enter { @tween(duration: 800, easing: linear); opacity: 0 }
  leave { @tween(duration: 500, easing: linear); opacity: 0 }
}

motion sheet {
  layer base { opacity: 1 }
  enter {
    @tween(duration: 800, easing: linear)
    opacity ~> {
      0%: 0
      25%: 0
    }
  }
  leave { @tween(duration: 500, easing: linear); opacity: 0 }
}

motion response {
  layer base { opacity: 1 }
  enter { @tween(duration: 400); opacity: 0 }
}
</liva>
