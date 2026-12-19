import { createApp } from 'vue'
import { createCompiledLivaPlugin, type InstanceBinding } from '@liva-ui/vue/compiled'
import StateLifecycle from './StateLifecycle.vue'

const records = new Set<InstanceBinding>()
const diagnostics: unknown[] = []
const app = createApp(StateLifecycle).use(
  createCompiledLivaPlugin({
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    observe(event, record) {
      if (event === 'mount') {
        records.add(record)
      }

      if (event === 'unmount') {
        records.delete(record)
      }
    },
  }),
)
Object.assign(window, { records, diagnostics, teardown: () => app.unmount() })
app.mount('#app')
