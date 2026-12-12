import { createApp } from 'vue'
import Workspace from './components/Workspace.vue'

createApp(Workspace, { editor: new URL(location.href) }).mount('#liva')
