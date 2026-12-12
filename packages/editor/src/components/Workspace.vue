<script setup lang="ts">
import { onMounted, onScopeDispose, ref, shallowRef, useTemplateRef } from 'vue'
import type { EditorController } from '../controller.ts'
import EditorPanel from './EditorPanel.vue'

const frame = useTemplateRef<HTMLIFrameElement>('frame')
const controller = shallowRef<EditorController>()
const { editor } = defineProps<{ editor: URL }>()
const address = ref(editor.searchParams.get('url') ?? '/')
const invalid = ref(false)
let connection: AbortController | undefined
let previous: string | undefined

onMounted(navigate)

function navigate() {
  const url = URL.parse(address.value, editor.origin)

  if (
    !url ||
    url.origin !== editor.origin ||
    url.protocol !== editor.protocol ||
    url.pathname === editor.pathname
  ) {
    invalid.value = true
    return
  }

  invalid.value = false
  frame.value!.src = url.href
}

function disconnect() {
  previous = undefined
  connection?.abort()
  controller.value = undefined
}

// Read the current document on every load. An external navigation makes
// contentDocument null, so the editor must release the previous frame's objects.
function connect() {
  connection?.abort()

  const child = frame.value?.contentDocument?.defaultView
  if (!child) return disconnect()

  const current = child.location
  controller.value = child.__LIVA_EDITOR__
  connection = new AbortController()
  const { signal } = connection

  function sync() {
    if (current.href === previous) return
    previous = current.href

    // Preserve empty ? and # delimiters. A leading // would be parsed as a host.
    const path = current.href.slice(current.origin.length)
    address.value = path.startsWith('//') ? current.href : path
    invalid.value = false
    if (editor.searchParams.get('url') === address.value) return

    editor.searchParams.set('url', address.value)
    history.replaceState(history.state, '', editor)
  }

  sync()
  child.navigation.addEventListener('currententrychange', sync, { signal })
  // History traversal can update the document URL after currententrychange in WebKit.
  child.addEventListener('popstate', sync, { signal })
  child.addEventListener('pagehide', disconnect, { signal })
}

onScopeDispose(disconnect)
</script>

<template>
  <main class="shell">
    <form class="address" @submit.prevent="navigate">
      <strong>Liva editor</strong>
      <input v-model="address" aria-label="Application URL" :aria-invalid="invalid" />
      <button type="submit">Go</button>
      <span v-if="invalid" role="alert">Enter a same-origin application URL.</span>
    </form>
    <!-- oxlint-disable-next-line vue/no-unsandboxed-iframe -- The preview runs the user's trusted same-origin app with its normal browser capabilities. -->
    <iframe
      ref="frame"
      data-liva-preview
      name="liva-preview"
      title="Application"
      @load="connect"
      @liva-connect="connect"
    />
    <EditorPanel v-if="controller" :controller="controller" />
    <p v-else role="status">Disconnected. Open a page that uses Liva.</p>
  </main>
</template>

<!-- oxlint-disable-next-line vue/require-scoped-style -->
<style src="../editor.css"></style>

<style scoped>
.shell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) minmax(0, 45%);
  block-size: 100dvh;
  background: var(--liva-surface-ruler);
}
.address {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  white-space: nowrap;
}
iframe {
  inline-size: 100%;
  block-size: 100%;
  background: white;
  border: 0;
}
</style>
