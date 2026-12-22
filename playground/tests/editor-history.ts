import { createApp } from 'vue'
import plugin from '@liva-ui/vue'
import EditorHistory from './EditorHistory.vue'

createApp(EditorHistory).use(plugin).mount('#app')
