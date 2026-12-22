import type { InstanceBinding } from '@liva-ui/vue'
import type {
  Composition,
  CompositionTransition,
  PreviewOperation,
  RuntimeInspection,
} from '@liva-ui/runtime'
import type { EditorReply, EditorRequest, Edit, Inspection } from './communication/protocol.ts'

type EditorInstanceDetails = Pick<InstanceBinding, 'source' | 'definition' | 'label' | 'bounds'>
type EditorRuntimeState = Pick<InstanceBinding['runtime'], 'definition' | 'composition'>
type EditorEnvironment = Pick<InstanceBinding['runtime']['environment'], 'values'>
type EditorRuntime = EditorRuntimeState & {
  readonly environment: EditorEnvironment
}

export type EditorBinding = EditorInstanceDetails & {
  readonly runtime: EditorRuntime
  readonly inspection: RuntimeInspection
}

export interface Entry {
  id: string
  sourceId: string
  label: string
  binding: EditorBinding
}

export class EditorController {
  readonly entries = new Map<string, Entry>()
  selected?: Entry
  inspection?: Inspection
  draft: Edit[] = []
  stale = false
  message = 'Select an instance to inspect its motion.'
  errorMessage = ''
  playbackSpeed = 1
  playbackLoop = false
  previewActive = false
  #preview?: {
    composition: string
    operation: PreviewOperation
    create: () => PreviewOperation
  }
  #recaptureResize?: () => boolean
  #sequence = 0
  #revision = 0
  #saving = false
  #pendingCommit?: { signature: string; id: string }
  #listeners = new Set<() => void>()

  readonly #send: (request: EditorRequest) => Promise<EditorReply>

  constructor(send: (request: EditorRequest) => Promise<EditorReply>) {
    this.#send = send
  }

  setPlaybackPreferences(speed: number, loop: boolean) {
    this.playbackSpeed = speed
    this.playbackLoop = loop
  }

  subscribe(callback: () => void) {
    this.#listeners.add(callback)
    return () => this.#listeners.delete(callback)
  }
  #notify() {
    this.#listeners.forEach((listener) => listener())
  }
  #active(entry: Entry) {
    return this.entries.get(entry.id) === entry
  }

  observe(event: 'mount' | 'update' | 'unmount', binding: EditorBinding) {
    if (event === 'mount') {
      const sourceId = binding.source

      if (!sourceId) {
        return
      }

      const entry = {
        id: crypto.randomUUID(),
        sourceId,
        label: binding.label,
        binding,
      }
      this.entries.set(entry.id, entry)

      // Vue's created directive hook runs before attributes and children are set.
      // Resolve identity after that synchronous DOM setup, before reconnecting HMR.
      queueMicrotask(() => {
        if (!this.#active(entry)) {
          return
        }

        if (
          this.selected &&
          !this.#active(this.selected) &&
          this.selected.sourceId === sourceId &&
          this.selected.label === entry.label
        ) {
          this.selected = entry

          if (!this.inspection) {
            void this.select(entry.id).catch((error) => this.report(error))
          }
        }

        this.#notify()
      })

      return
    } else {
      const entry = [...this.entries.values()].find((candidate) => candidate.binding === binding)

      if (!entry) {
        return
      }

      if (event === 'unmount') {
        this.entries.delete(entry.id)
        if (this.selected === entry) {
          this.#sequence++
          this.previewActive = false
          this.#preview?.operation.end()
          this.#preview = undefined
        }
      } else if (this.selected === entry && this.inspection) {
        // A real state transition supersedes the preview even during a resize.
        if (
          this.#preview &&
          this.#recaptureResize &&
          this.#preview.composition === JSON.stringify(entry.binding.runtime.composition) &&
          this.#recaptureResize()
        ) {
          return
        }

        // Input updates invalidate a preview, but a pending source inspection
        // still describes this binding and must be allowed to finish.
        this.#preview?.operation.end()
        this.#preview = undefined
        this.previewActive = false
        this.#sequence++
        this.message = 'Application state superseded the preview. Your draft is retained.'
      }
    }

    this.#notify()
  }

  /** Reveal a manually selected target in the application's own viewport. */
  revealSelected() {
    const rect = this.selected?.binding.bounds()

    if (rect && (rect.top < 0 || rect.bottom > window.innerHeight)) {
      window.scrollBy(0, rect.top - Math.max(0, (window.innerHeight - rect.height) / 2))
    }
  }

  async select(id: string) {
    this.errorMessage = ''
    this.#revision++
    this.#sequence++
    this.#restoreSelected()
    this.selected = this.entries.get(id)
    this.inspection = undefined
    this.draft = []
    this.#pendingCommit = undefined
    this.stale = false
    const selected = this.selected
    const sequence = this.#sequence
    if (!selected) {
      this.#notify()
      return
    }
    this.message = 'Loading source…'
    this.#notify()
    const inspection = await this.#send({
      action: 'inspect',
      sourceId: selected.sourceId,
      definition: selected.binding.definition.name,
    })

    if (this.selected !== selected || sequence !== this.#sequence) {
      return
    }

    this.inspection = inspection
    this.message = 'Preview affects this instance. Saving updates the shared source.'
    this.#notify()
  }

  setDraft(edits: Edit[]) {
    this.#revision++
    this.#sequence++
    this.draft = edits
    this.#pendingCommit = undefined
    this.#notify()
  }

  seek(time: number) {
    if (!this.previewActive || !Number.isFinite(time)) {
      return
    }

    this.#preview?.operation.seek(time)
  }

  /** Listen in the application window. CSS zoom never resizes this viewport. */
  onResize(listener: () => void) {
    let width = window.innerWidth
    let height = window.innerHeight
    let timer: number

    // Application ResizeObservers can update inputs on either side of the
    // resize event. Compare against the last completed rendering step.
    this.#recaptureResize = () => {
      if (width === window.innerWidth && height === window.innerHeight) {
        return false
      }

      listener()
      return true
    }

    const resize = (event: Event) => {
      if (event.target !== window) {
        return
      }

      const { innerWidth, innerHeight } = window

      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        width = innerWidth
        height = innerHeight
      }, 0)
      listener()
    }

    window.addEventListener('resize', resize)

    return () => {
      window.removeEventListener('resize', resize)
      window.clearTimeout(timer)
      this.#recaptureResize = undefined
    }
  }

  /** Recapture layout from the last compiled candidate without resubmitting the draft. */
  refreshPreview(time: number) {
    if (!this.previewActive || !this.#preview) {
      return
    }

    try {
      this.#preview.operation = this.#preview.create()
      this.seek(time)
    } catch (error) {
      this.endPreview()
      this.report(error)
    }
  }

  async previewComposition(
    from: Composition,
    to: Composition,
    transitions: readonly CompositionTransition[] = [],
    phase?: 'enter' | 'leave',
  ): Promise<EditorReply | undefined> {
    const selected = this.selected
    const inspection = this.inspection

    if (!selected || !inspection || !this.#active(selected)) {
      throw new Error('Select a mounted instance')
    }

    const sequence = ++this.#sequence
    const reply = await this.#send({
      action: 'preview',
      sourceId: selected.sourceId,
      definition: selected.binding.definition.name,
      instanceId: selected.id,
      baseHash: inspection.hash,
      sequence,
      edits: this.draft,
    })

    if (
      sequence !== this.#sequence ||
      this.selected !== selected ||
      !this.#active(selected) ||
      reply.sequence !== sequence ||
      this.stale
    ) {
      return undefined
    }

    this.previewActive = false
    const create = () =>
      phase
        ? selected.binding.inspection.previewLifecycle(phase, to, reply.definition)
        : selected.binding.inspection.previewComposition(from, to, transitions, reply.definition)
    this.#preview = {
      composition: JSON.stringify(selected.binding.runtime.composition),
      operation: create(),
      create,
    }
    this.previewActive = true
    this.errorMessage = ''
    this.message = 'Previewing this instance only. Source is unchanged.'
    this.#notify()

    return reply
  }

  endPreview() {
    this.#sequence++
    this.#restoreSelected()
    this.#notify()
  }

  #restoreSelected() {
    this.previewActive = false
    this.#preview?.operation.end()
    this.#preview = undefined
  }

  async cancel() {
    this.#revision++
    const id = this.selected?.id
    this.#sequence++
    this.#restoreSelected()
    this.draft = []
    this.stale = false

    if (id && this.entries.has(id)) {
      await this.select(id)
    } else {
      this.inspection = undefined
      this.#notify()
    }
  }

  reportSourceDiagnostics(sourceId: string, message: string) {
    if (this.selected?.sourceId !== sourceId) {
      return
    }

    this.report(message)
  }

  sourceChanged(sourceId: string) {
    if (this.selected?.sourceId !== sourceId) {
      return
    }

    this.#sequence++
    this.stale = true
    this.#restoreSelected()

    if (!this.#saving) {
      this.message = 'Source changed. Draft retained; cancel to inspect the current revision.'
    }

    this.#notify()
  }

  async commit() {
    if (this.#saving) {
      throw new Error('A save is already in progress')
    }

    const revision = this.#revision
    const selected = this.selected
    const inspection = this.inspection

    if (!selected || !inspection) {
      throw new Error('Select an instance first')
    }

    const signature = JSON.stringify({
      sourceId: selected.sourceId,
      definition: selected.binding.definition.name,
      baseHash: inspection.hash,
      edits: this.draft,
    })
    this.#pendingCommit ??= { signature, id: crypto.randomUUID() }

    if (this.#pendingCommit.signature !== signature) {
      this.#pendingCommit = { signature, id: crypto.randomUUID() }
    }

    this.#saving = true
    this.#sequence++

    try {
      const reply = await this.#send({
        action: 'commit',
        sourceId: selected.sourceId,
        definition: selected.binding.definition.name,
        baseHash: inspection.hash,
        edits: this.draft,
        requestId: this.#pendingCommit.id,
      })

      const savedDefinition = JSON.stringify(reply.definition)
      // HMR can replace instances while we wait or inspect the saved source.
      const isSynchronized = () => {
        let found = false

        for (const entry of this.entries.values()) {
          if (
            entry.sourceId !== selected.sourceId ||
            entry.binding.definition.name !== selected.binding.definition.name
          ) {
            continue
          }

          if (JSON.stringify(entry.binding.definition) !== savedDefinition) {
            return false
          }

          found = true
        }

        return found
      }

      const deadline = Date.now() + 5000

      while (Date.now() < deadline && !isSynchronized()) {
        await new Promise((resolve) => setTimeout(resolve, 40))
      }

      const current = await this.#send({
        action: 'inspect',
        sourceId: selected.sourceId,
        definition: selected.binding.definition.name,
      })

      if (current.hash !== reply.hash || !isSynchronized()) {
        throw new Error(
          'Source saved, but live synchronization is pending. Draft retained; retry to verify.',
        )
      }

      if (revision !== this.#revision) {
        return
      }

      this.inspection = current
      this.draft = []
      this.#pendingCommit = undefined
      this.stale = false
      this.#restoreSelected()
      this.errorMessage = ''
      this.message = 'Saved to source. All shared instances are synchronized.'
      this.#notify()
    } finally {
      this.#saving = false
    }
  }

  report(error: unknown) {
    console.error('[Liva editor]', error)
    this.message = String(error)
    this.errorMessage = this.message
    this.#notify()
  }
}
