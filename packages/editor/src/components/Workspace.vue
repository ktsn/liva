<script setup lang="ts">
import { onMounted, onScopeDispose, ref, shallowRef, useTemplateRef } from 'vue'
import type { EditorController } from '../controller.ts'
import ResizeHandle from './ResizeHandle.vue'
import { presets, zooms, useViewport } from '../viewport.ts'
import EditorPanel from './EditorPanel.vue'

const inspector = useTemplateRef<HTMLElement>('inspector')
const stage = useTemplateRef<HTMLElement>('stage')
const timeline = useTemplateRef<HTMLElement>('timeline')
const { settings, viewport, scale, resize, choose, changeDimension } = useViewport(stage)
const frame = useTemplateRef<HTMLIFrameElement>('frame')
const controller = shallowRef<EditorController>()
const { editor } = defineProps<{ editor: URL }>()
const address = ref(editor.searchParams.get('url') ?? '/')
const invalid = ref(false)
let connection: AbortController | undefined
let previous: string | undefined

// Keep the starting scale and dimensions stable while Fit recalculates.
let origin: { width: number; height: number; scale: number; inspector: number; timeline: number }

function begin() {
  origin = {
    ...viewport.value,
    scale: scale.value,
    inspector: inspector.value!.clientWidth,
    timeline: timeline.value!.clientHeight,
  }
}

function drag(x: number, y: number) {
  resize(origin.width + x / origin.scale, origin.height + y / origin.scale)
}

function resizeInspector(x: number) {
  settings.inspector = Math.max(1, Math.round(origin.inspector - x))
}

function resizeTimeline(_x: number, y: number) {
  settings.timeline = Math.max(1, Math.round(origin.timeline - y))
}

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

  if (!child) {
    return disconnect()
  }

  const current = child.location
  controller.value = child.__LIVA_EDITOR__
  connection = new AbortController()
  const { signal } = connection

  function sync() {
    if (current.href === previous) {
      return
    }

    previous = current.href

    // Preserve empty ? and # delimiters. A leading // would be parsed as a host.
    const path = current.href.slice(current.origin.length)
    address.value = path.startsWith('//') ? current.href : path
    invalid.value = false

    if (editor.searchParams.get('url') === address.value) {
      return
    }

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
  <main
    class="shell"
    :style="{ '--inspector': settings.inspector + 'px', '--timeline': settings.timeline + 'px' }"
  >
    <header class="tools">
      <strong>Liva editor</strong>
      <form class="address" @submit.prevent="navigate">
        <input v-model="address" aria-label="Application URL" :aria-invalid="invalid" />
        <button type="submit">Go</button>
      </form>
      <span v-if="invalid" role="alert">Enter a same-origin application URL.</span>
      <select
        aria-label="Viewport mode"
        class="mode"
        :value="settings.fixed ? 'fixed' : 'responsive'"
        @change="choose(($event.target as HTMLSelectElement).value)"
      >
        <option value="responsive">Responsive</option>
        <option value="fixed">Fixed</option>
        <option v-for="([width,height], index) in presets" :key="index" :value="index"
        >{{ width }} × {{ height }}</option>
      </select>
      <input
        aria-label="Viewport width"
        class="dimension"
        min="1"
        type="number"
        :value="viewport.width"
        @change="changeDimension('width', $event.target as HTMLInputElement)"
      />
      ×
      <input
        aria-label="Viewport height"
        class="dimension"
        min="1"
        type="number"
        :value="viewport.height"
        @change="changeDimension('height', $event.target as HTMLInputElement)"
      />
      <button
        aria-label="Rotate viewport"
        title="Rotate viewport"
        @click="resize(viewport.height, viewport.width)"
      >↻</button>
      <select v-model.number="settings.zoom" aria-label="Viewport zoom" class="zoom">
        <option :value="0"
        >Fit{{ settings.zoom ? '' : ' (' + Math.round(scale * 100) + '%)' }}</option>
        <option v-for="zoom in zooms" :key="zoom" :value="zoom">{{ zoom }}%</option>
      </select>
    </header>
    <div ref="stage" class="stage">
      <div class="scroll">
        <!-- Round the clipping surface outwards to contain fractional transformed edges. -->
        <div
          class="sheet"
          :style="{
            inlineSize: Math.ceil(viewport.width * scale) + 'px',
            blockSize: Math.ceil(viewport.height * scale) + 'px',
          }"
        >
          <div class="surface">
            <!-- oxlint-disable-next-line vue/no-unsandboxed-iframe -- The preview runs the user's trusted same-origin app with its normal browser capabilities. -->
            <iframe
              ref="frame"
              data-liva-preview
              name="liva-preview"
              title="Application"
              :style="{
                inlineSize: viewport.width + 'px',
                blockSize: viewport.height + 'px',
                transform: 'scale(' + scale + ')',
              }"
              @load="connect"
              @liva-connect="connect"
            />
          </div>
          <ResizeHandle
            aria-label="Resize viewport width"
            axis="x"
            class="right"
            @start="begin"
            @move="drag"
          />
          <ResizeHandle
            aria-label="Resize viewport height"
            axis="y"
            class="bottom"
            @start="begin"
            @move="drag"
          />
          <ResizeHandle
            aria-label="Resize viewport"
            axis="both"
            class="corner"
            @start="begin"
            @move="drag"
          />
        </div>
      </div>
    </div>
    <ResizeHandle aria-label="Resize inspector" axis="x" @start="begin" @move="resizeInspector" />
    <div ref="inspector" class="inspector">
      <EditorPanel v-if="controller" :controller="controller" :timeline-host="timeline" />
      <p v-else role="status">Disconnected. Open a page that uses Liva.</p>
    </div>
    <ResizeHandle
      aria-label="Resize timeline"
      axis="y"
      class="divider"
      @start="begin"
      @move="resizeTimeline"
    />
    <div ref="timeline" class="timeline-host" />
  </main>
</template>

<!-- oxlint-disable-next-line vue/require-scoped-style -->
<style src="../editor.css"></style>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: minmax(200px,1fr) 6px clamp(260px,var(--inspector),60%);
  grid-template-rows: auto minmax(140px,1fr) 6px clamp(130px,var(--timeline),60%);
  block-size: 100dvh;
  min-inline-size: 760px;
  min-block-size: 460px;
  background: var(--liva-surface-panel);
}

.tools,
.divider,
.timeline-host {
  grid-column: 1/-1;
}

.tools,
.address {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}

.tools {
  padding: 8px 14px;
  border-block-end: 1px solid var(--liva-border-panel);
  flex-wrap: wrap;
}

.address {
  flex: 1;
  min-inline-size: 150px;
}

.dimension {
  inline-size: 78px;
}

.mode,
.zoom {
  inline-size: auto;
}

.stage {
  --gutter: 18px;

  position: relative;
  padding: var(--gutter);
  background: var(--liva-surface-ruler);
}

.scroll {
  position: absolute;
  inset: 0;
  display: flex;
  overflow: auto;
  padding: var(--gutter);
}

.sheet {
  position: relative;
  margin: auto;
  flex: none;
  box-shadow: 0 1px 8px #19372a20;
}

.surface {
  overflow: clip;
  block-size: 100%;
}

iframe {
  display: block;
  border: 0;
  background: white;
  transform-origin: top left;
}

.right,
.bottom,
.corner {
  position: absolute;
  border-radius: 4px;
}

.right {
  inset-inline-end: -12px;
  inset-block: 10%;
  inline-size: 8px;
}

.bottom {
  inset-block-end: -12px;
  inset-inline: 10%;
  block-size: 8px;
}

.corner {
  inset-inline-end: -14px;
  inset-block-end: -14px;
  inline-size: 12px;
  block-size: 12px;
}

.timeline-host,
.inspector {
  overflow: auto;
}
</style>
