<script setup lang="ts">
import { ref, useId } from 'vue'

const selected = ref(0)
const anchor = `--layout-tab-${useId()}`
const expanded = ref(false)
const detailed = ref(false)
</script>

<template>
  <section class="demo">
    <h1>Responsive layout</h1>
    <div aria-label="View" class="layout-tabs" role="group" :style="{ '--tab-anchor': anchor }">
      <div v-liva:indicator="{ selected }" aria-hidden="true" class="layout-indicator"></div>
      <button class="layout-tab" :aria-pressed="selected === 0" @click="selected = 0"
      >Overview</button>
      <button class="layout-tab" :aria-pressed="selected === 1" @click="selected = 1"
      >Activity and updates</button>
      <button class="layout-tab" :aria-pressed="selected === 2" @click="selected = 2">Files</button>
    </div>

    <button :aria-expanded="expanded" aria-controls="layout-details" @click="expanded = !expanded"
    >{{ expanded ? 'Collapse' : 'Expand' }} details</button>
    <div
      id="layout-details"
      :inert="!expanded"
      :class="{ 'layout-shell--expanded': expanded }"
      class="layout-shell"
    >
      <div class="layout-panel">
        <div class="layout-inner">
          <p>The shell follows the naturally sized inner content, including responsive wrapping.</p>
          <p v-if="detailed"
          >Changing the text or viewport width changes the height of the open panel.</p>
        </div>
      </div>
    </div>
    <button :aria-pressed="detailed" @click="detailed = !detailed"
    >{{ detailed ? 'Less' : 'More' }} content</button>
  </section>
</template>

<style scoped>
.layout-tabs {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: 0.5rem;
  border: 1px solid #a9c8bd;
  border-radius: 1rem;
}

.layout-tab {
  position: relative;
  background: transparent;
  border: 0;

  &[aria-pressed='true'] {
    anchor-name: var(--tab-anchor);
  }
}

.layout-indicator {
  position: absolute;
  position-anchor: var(--tab-anchor);
  inset-block-start: anchor(self-start);
  inset-inline-start: anchor(self-start);
  inline-size: anchor-size(inline);
  block-size: anchor-size(block);
  background: #b8e6d2;
  border-radius: 0.5rem;
  pointer-events: none;

  @media (forced-colors: active) {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
}

@supports not ((position-anchor: --tab) and (inline-size: anchor-size(inline))) {
  .layout-indicator {
    display: none;
  }

  .layout-tab[aria-pressed='true'] {
    text-decoration: underline;
  }
}

.layout-shell {
  display: grid;
  grid-template-rows: 0fr;

  @media (prefers-reduced-motion: no-preference) {
    transition: grid-template-rows 350ms ease;
  }

  &.layout-shell--expanded {
    grid-template-rows: 1fr;
  }
}

.layout-panel {
  min-block-size: 0;
  overflow: clip;
}

.layout-inner {
  padding-block: 1rem;
  display: flow-root;
}
</style>

<liva lang="liva">
motion indicator(selected: number) {
  @spring(duration: 350, bounce: 0.1)
  layer selection {
    $layout: position size
  }
}
</liva>
