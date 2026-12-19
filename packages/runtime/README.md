# @liva-ui/runtime

Internal playback engine for animations compiled by Liva.

**Alpha** · This package is an internal dependency. Use `@liva-ui/vue` and `@liva-ui/vite` together in your Vue application.

```sh
npm install @liva-ui/vue
npm install -D @liva-ui/vite
```

Install the Vue plugin in the application entry.

```ts
import { createApp } from 'vue'
import liva from '@liva-ui/vue'
import App from './App.vue'

createApp(App).use(liva).mount('#app')
```

Follow the [setup and button example](https://github.com/ktsn/liva#vue-integration)
and see the [language reference](https://github.com/ktsn/liva/blob/main/docs/language/README.md).
Open `/__liva/` on your local development server to use the editor.

[MIT license](https://github.com/ktsn/liva/blob/main/LICENSE)
