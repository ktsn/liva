# Liva

Liva is a declarative animation language for interactive Web UI. Define conditional
layers, local states, transitions and lifecycle animations in a Vue `<liva>` block.
Vue retains component structure, application state and business logic.

**Alpha** · The language and APIs may change between releases.

## Install

Start with a Vue 3.5 application using Vite 7 or 8 and `@vitejs/plugin-vue`.
Use Node.js 22.13+ on the 22.x line or Node.js 24+.

```sh
npm install @liva-ui/vue
npm install -D @liva-ui/vite
```

## Vue integration

Add the Liva plugin before the Vue plugin in `vite.config.ts`.

```ts
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import liva from '@liva-ui/vite'

export default defineConfig({ plugins: [liva(), vue()] })
```

Install the Vue plugin in the application entry.

```ts
import { createApp } from 'vue'
import liva from '@liva-ui/vue'
import App from './App.vue'

createApp(App).use(liva).mount('#app')
```

## Animate a button

Save this component as `App.vue`. Clicking the button toggles the `active`
state. The `fade` motion animates the button between half and full opacity.

```vue
<script setup lang="ts">
import { ref } from 'vue'

const active = ref(false)
</script>

<template>
  <button
    v-liva:fade="{ active }"
    v-liva-target:button
    :aria-pressed="active"
    @click="active = !active"
  >
    Toggle opacity
  </button>
</template>

<liva lang="liva">
motion fade(active: boolean) {
  @tween(duration: 100, easing: linear)
  layer base { button { opacity: 0.5 } }
  layer active when active { button { opacity: 1 } }
}
</liva>
```

See the [language reference](https://github.com/ktsn/liva/blob/main/docs/language/README.md)
for layers, transitions and more examples.

## Check and format animations

The [Liva CLI](https://github.com/ktsn/liva/blob/main/packages/cli/README.md)
checks standalone `.liv` files and Vue components without starting Vite.
Run these read-only checks locally or in CI.

```sh
npm install --save-dev @liva-ui/cli
npx liva check .
npx liva fmt --check .
```

Use `npx liva fmt src/Button.vue` to write changes in place. The formatter
currently skips some valid features, including the `@tween` decorator in
the example above. Both formatting modes leave these files unchanged and
report how many they skipped. Skips alone succeed. Invalid inputs and
formatting differences in supported files still fail the read-only checks.

## Open the editor

Run your development server on `127.0.0.1` and open `/__liva/` on the same
origin. Saving in the editor writes changes to your component.

For local builds and tests, see [Contributing](https://github.com/ktsn/liva/blob/main/CONTRIBUTING.md).

## License

[MIT](https://github.com/ktsn/liva/blob/main/LICENSE)
