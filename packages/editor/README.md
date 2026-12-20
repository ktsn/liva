# @liva-ui/editor

Local development editor loaded by the Liva Vite plugin.

**Alpha** · This package is an internal dependency. Use `@liva-ui/vue` and `@liva-ui/vite` together in your Vue application.

```sh
npm install @liva-ui/vue
npm install -D @liva-ui/vite
```

Add the Liva plugin before the Vue plugin in `vite.config.ts`.

```ts
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import liva from '@liva-ui/vite'

export default defineConfig({ plugins: [liva(), vue()] })
```

Follow the [setup and button example](https://github.com/ktsn/liva#vue-integration)
and see the [language reference](https://github.com/ktsn/liva/blob/main/docs/language/README.md).
Open `/__liva/` on your local development server to use the editor.

[MIT license](https://github.com/ktsn/liva/blob/main/LICENSE)
