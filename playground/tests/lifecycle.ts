import { createApp } from 'vue'
import { createCompiledLivaPlugin, type InstanceBinding } from '@liva-ui/vue/compiled'
import Lifecycle from './Lifecycle.vue'

const records = new Set<InstanceBinding>()
const diagnostics: unknown[] = []
Object.assign(window, { records, diagnostics })
createApp(Lifecycle)
  .use(
    createCompiledLivaPlugin({
      onDiagnostic: (d) => diagnostics.push(d),
      observe: (event, record) => {
        if (event === 'mount') {
          records.add(record)
        }

        if (event === 'unmount') {
          records.delete(record)
        }
      },
    }),
  )
  .mount('#app')
