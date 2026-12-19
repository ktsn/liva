import { createApp } from 'vue'
import liva from '@liva-ui/vue'
import { createCompiledLivaPlugin } from '@liva-ui/vue/compiled'
import GeneratedPlayback from './GeneratedPlayback.vue'

const custom = new URLSearchParams(window.location.search).has('custom')
const app = createApp(GeneratedPlayback).use(custom ? createCompiledLivaPlugin() : liva)

app.mount('#app')
document.getElementById('unmount')?.addEventListener('click', () => app.unmount(), { once: true })
