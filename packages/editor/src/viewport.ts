import { computed, onMounted, onScopeDispose, reactive, ref, watch, type Ref } from 'vue'

export const presets = [
  [320, 568],
  [390, 844],
  [430, 932],
  [768, 1024],
  [1280, 800],
  [1440, 900],
  [1920, 1080],
] as const
export const zooms = [25, 50, 75, 100, 125, 150, 200]
// Reserve two compact axis fields alongside the label, link and key controls.
export const minInspectorWidth = 380
const storageKey = 'liva.workspace'

interface Size {
  width: number
  height: number
}

interface Preferences {
  fixed: Size | null
  zoom: number
  inspector: number
  timeline: number
}

function dimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function restore(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null')

    if (
      saved &&
      dimension(saved.inspector) &&
      dimension(saved.timeline) &&
      (saved.zoom === 0 || zooms.includes(saved.zoom)) &&
      (saved.fixed === null || (dimension(saved.fixed?.width) && dimension(saved.fixed.height)))
    ) {
      saved.inspector = Math.max(minInspectorWidth, saved.inspector)
      return saved
    }
  } catch (error) {
    console.warn('Could not load Liva workspace preferences', error)
  }

  return { fixed: null, zoom: 0, inspector: minInspectorWidth, timeline: 245 }
}

/** The frame uses CSS pixels. Zoom affects only the size of its displayed surface. */
export function useViewport(stage: Readonly<Ref<HTMLElement | null>>) {
  const settings = reactive(restore())
  const available = ref({ width: 1, height: 1 })
  const viewport = computed(() => settings.fixed ?? available.value)
  const scale = computed(
    () =>
      settings.zoom / 100 ||
      Math.min(
        1,
        available.value.width / viewport.value.width,
        available.value.height / viewport.value.height,
      ),
  )
  const observer = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect
    available.value = {
      width: Math.max(1, Math.floor(width)),
      height: Math.max(1, Math.floor(height)),
    }
  })

  onMounted(() => observer.observe(stage.value!))
  onScopeDispose(() => observer.disconnect())

  watch(settings, () => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(settings))
    } catch (error) {
      console.warn('Could not save Liva workspace preferences', error)
    }
  })

  function resize(width: number, height: number) {
    settings.fixed = {
      width: Math.max(1, Math.round(width)),
      height: Math.max(1, Math.round(height)),
    }
  }

  function changeDimension(axis: keyof Size, input: HTMLInputElement) {
    if (input.validity.valid && dimension(input.valueAsNumber)) {
      settings.fixed = { ...viewport.value, [axis]: input.valueAsNumber }
    } else {
      input.value = String(viewport.value[axis])
    }
  }

  function choose(value: string) {
    if (value === 'responsive') {
      settings.fixed = null
    } else if (value === 'fixed') {
      settings.fixed = { ...viewport.value }
    } else {
      const [width, height] = presets[Number(value)]
      resize(width, height)
    }
  }

  return { settings, viewport, scale, resize, changeDimension, choose }
}
