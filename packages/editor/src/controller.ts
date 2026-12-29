import { ROOT_TARGET } from '@liva-ui/runtime'
import type { PlaybackObserver } from '@liva-ui/runtime/features/preview'
import {
  capture,
  occurrences,
  historyKey,
  checkCandidate,
  recordedStarts,
  restore,
  type Recording,
} from './history.ts'
import type { InstanceBinding } from '@liva-ui/vue'
import type {
  Composition,
  CompositionTransition,
  PreviewOperation,
  RuntimeInspection,
} from '@liva-ui/runtime'
import type { EditorReply, EditorRequest, Edit, Inspection } from './communication/protocol.ts'

type EditorInstanceDetails = Pick<
  InstanceBinding,
  'component' | 'source' | 'definition' | 'label' | 'bounds'
>
type EditorRuntimeState = Pick<InstanceBinding['runtime'], 'definition' | 'composition'>
type EditorEnvironment = Pick<InstanceBinding['runtime']['environment'], 'values'>
type EditorRuntime = EditorRuntimeState & {
  readonly environment: EditorEnvironment
}

export type EditorBinding = EditorInstanceDetails & {
  readonly runtime: EditorRuntime
  readonly inspection: RuntimeInspection
}

interface Identity {
  id: string
  sourceId: string
  label: string
}

export interface Entry extends Identity {
  binding: EditorBinding
}

export class EditorController {
  readonly entries = new Map<string, Entry>()
  history: Recording[] = []
  historical?: Recording
  group: { record: Recording; inspection: Inspection; overlay: ReturnType<typeof restore> }[] = []
  #overflow = new WeakSet<object>()
  #groups = new WeakMap<object, string>()
  #pending = new Map<string, (() => Recording | undefined)[]>()

  #identities = new WeakMap<RuntimeInspection, Identity>()

  readonly record: PlaybackObserver = (inspection, browser, previous, effects, phase, update) => {
    if (!this.#connected) {
      return
    }

    const snapshot = capture(browser, previous, effects, phase)
    if (!snapshot) {
      return
    }

    if (update && this.#overflow.has(update)) {
      return
    }
    const groupId = (update && this.#groups.get(update)) ?? crypto.randomUUID()
    if (update) {
      this.#groups.set(update, groupId)
    }

    // A presence enter can play before Vue's mounted hook publishes its source identity.
    const pending = this.#pending.get(groupId) ?? []
    pending.push(() => {
      const identity = this.#identities.get(inspection)
      if (!identity) {
        return undefined
      }

      const item = {
        groupId,
        ...snapshot,
        id: crypto.randomUUID(),
        instanceId: identity.id,
        sourceId: identity.sourceId,
        label: identity.label,
        bytes: 0,
      }
      item.bytes = JSON.stringify(item).length * 2
      return item
    })
    if (pending.length > 1) {
      return
    }
    this.#pending.set(groupId, pending)
    const generation = this.#historyGeneration
    queueMicrotask(() => {
      this.#pending.delete(groupId)
      if (generation !== this.#historyGeneration) {
        return
      }
      // Decide admission for the complete synchronous update before evicting older history.
      const incoming = pending.flatMap((read) => read() ?? []).toReversed()
      if (!incoming.length) {
        return
      }
      const candidates = [...incoming, ...this.history]
      // A replaced draft owns its snapshots until editing ends, but is no longer selectable.
      const pinned = this.draft.length || this.#saving ? this.group.map(({ record }) => record) : []
      let bytes = 16 * 1024 * 1024 - pinned.reduce((sum, member) => sum + member.bytes, 0)
      let slots = 50 - pinned.length
      const retained = new Set<string>()
      const keys = new Set<string>()
      for (const group of occurrences(candidates)) {
        const key = historyKey(group)
        if (keys.has(key)) {
          continue
        }
        const added = group.filter((item) => !pinned.includes(item))
        const size = added.reduce((sum, member) => sum + member.bytes, 0)
        if (size > bytes || added.length > slots) {
          if (group[0].groupId === groupId && update) {
            this.#overflow.add(update)
          }
          continue
        }
        bytes -= size
        slots -= added.length
        keys.add(key)
        retained.add(group[0].groupId)
      }
      this.history = candidates.filter((entry) => retained.has(entry.groupId))
      if (!pinned.length && this.historical && !this.history.includes(this.historical)) {
        void this.select('')
      }
      this.#notify()
    })
  }

  #historyGeneration = 0
  #connected = false
  connectHistory() {
    this.#connected = true
    const dismiss = () => {
      if (this.historical && this.inspection) {
        this.endPreview()
      }
    }
    const events = ['pointerdown', 'keydown', 'wheel', 'input']
    for (const event of events) {
      window.addEventListener(event, dismiss, true)
    }
    return () => {
      this.#connected = false
      for (const event of events) {
        window.removeEventListener(event, dismiss, true)
      }
      this.#clearHistory()
    }
  }

  #clearHistory() {
    this.#historyGeneration++
    this.history = []
    if (this.historical) {
      void this.select('')
    } else {
      this.#notify()
    }
  }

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
    return this.entries.get(entry.id) === entry || this.historical?.id === entry.id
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
      this.#identities.set(binding.inspection, {
        id: entry.id,
        sourceId,
        label: binding.component ?? binding.definition.name,
      })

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

      if (
        this.group.some((member) => member.record.instanceId === entry.id) &&
        this.previewActive
      ) {
        this.#sequence++
        this.#restoreSelected()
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
    for (const member of this.group) {
      member.overlay.dispose()
    }
    this.group = []
    this.historical = this.history.find((item) => item.id === id)
    this.selected = this.entries.get(id)
    this.inspection = undefined
    this.draft = []
    this.#pendingCommit = undefined
    this.stale = false
    const record = this.historical
    const sequence = this.#sequence
    if (record) {
      this.#notify()
      const records = this.history.filter((item) => item.groupId === record.groupId)
      const roots = new Set(records.map((item) => item.tree.identity))
      const requests = new Map<string, Promise<Inspection>>()
      const inspections = await Promise.all(
        records.map((item) => {
          const key = JSON.stringify([item.sourceId, item.name])
          let request = requests.get(key)
          if (!request) {
            request = this.#send({
              action: 'inspect',
              sourceId: item.sourceId,
              definition: item.name,
            })
            requests.set(key, request)
          }
          return request
        }),
      )
      if (sequence !== this.#sequence) {
        return
      }
      try {
        for (const [index, item] of records.entries()) {
          const inspection = inspections[index]
          checkCandidate(item, inspection.definition)
          const siblings = records.filter((other) => other.instanceId === item.instanceId)
          const background =
            siblings.length > 1 && (siblings.includes(record) ? record : siblings[0]) === item
          const overlay = restore(
            item,
            inspection.definition,
            (diagnostic) => this.report(diagnostic.message),
            background ? siblings.filter((other) => other !== item) : undefined,
            roots,
          )
          this.group.push({ record: item, inspection, overlay })
        }
      } catch (error) {
        for (const member of this.group) {
          member.overlay.dispose()
        }
        this.group = []
        throw error
      }
      const { inspection, overlay } = this.group[records.indexOf(record)]
      const { definition } = inspection
      this.selected = {
        id,
        sourceId: record.sourceId,
        label: record.label,
        binding: {
          definition,
          label: record.label,
          source: record.sourceId,
          bounds: () => undefined,
          runtime: overlay.runtime,
          inspection: overlay.inspection,
        },
      }
      this.inspection = inspection
      this.#notify()
      return
    }
    const selected = this.selected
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
      // Responsive CSS can switch history between live and reconstructed receivers.
      // Those inspection sessions cannot supersede each other's paused effects.
      if (this.historical) {
        this.#preview.operation.end()
      }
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
    this.message = 'Preparing preview…'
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

    if (this.historical) {
      this.#restoreSelected()
    }
    this.previewActive = false
    const create = () => {
      const record = this.historical
      if (record) {
        checkCandidate(record, reply.definition)
      }
      if (!record) {
        const preview = selected.binding.inspection
        return phase
          ? preview.previewLifecycle(phase, to, reply.definition)
          : preview.previewComposition(from, to, transitions, reply.definition)
      }

      const operations: PreviewOperation[] = []
      const masks = new Map<string, Animation>()
      const covered = new Set<object>()
      const end = () => {
        for (const mask of masks.values()) {
          mask.cancel()
        }
        for (const operation of operations) {
          operation.end()
        }
        for (const member of this.group) {
          member.overlay.hide()
        }
      }
      try {
        // Each live inspection owns just one preview. Reconstruct all members of a
        // repeated root together so its live endpoints cannot show through a fade.
        const order = this.group.toSorted(
          (a, b) =>
            a.record.depth - b.record.depth ||
            Number(b.record === record) - Number(a.record === record),
        )
        for (const { record: item, inspection: memberInspection, overlay } of order) {
          const definition = item === record ? reply.definition : memberInspection.definition
          const live = this.entries.get(item.instanceId)
          const shared = this.group.some(
            (other) => other.record !== item && other.record.instanceId === item.instanceId,
          )
          const useLive =
            live &&
            !shared &&
            !covered.has(item.tree.identity) &&
            live.binding.inspection.matchesReceivers?.(item.receivers) &&
            Object.entries(item.inputs).every(
              ([key, value]) => live.binding.runtime.environment.values()[key] === value,
            )
          if (!useLive) {
            const root = live?.binding.inspection.targetElement?.(ROOT_TARGET)
            if (shared && root && !masks.has(item.instanceId)) {
              const mask = root.animate([{ opacity: 0 }, { opacity: 0 }], {
                duration: 1,
                fill: 'both',
              })
              mask.pause()
              masks.set(item.instanceId, mask)
            }
            overlay.show()
            for (const child of overlay.nested) {
              covered.add(child)
            }
          }
          const preview = useLive ? live.binding.inspection : overlay.inspection
          operations.push(
            preview.previewComposition(
              item.from,
              item.to,
              item === record ? transitions : item.transitions,
              definition,
              item.phase,
              recordedStarts(item, definition),
            ),
          )
        }
        // Authored holds are already in the tracks. Snapshot timestamps include capture overhead.
        return {
          seek(time: number) {
            for (const operation of operations) {
              operation.seek(time)
            }
          },
          end,
        }
      } catch (error) {
        end()
        throw error
      }
    }
    this.#preview = {
      composition: JSON.stringify(selected.binding.runtime.composition),
      operation: create(),
      create,
    }
    this.previewActive = true
    this.errorMessage = ''
    this.message = this.historical
      ? 'Previewing history. Saving updates the shared source.'
      : 'Previewing this instance only. Source is unchanged.'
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

    if (id && (this.entries.has(id) || this.historical)) {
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
    if (
      this.selected?.sourceId !== sourceId &&
      !this.group.some((member) => member.record.sourceId === sourceId)
    ) {
      return
    }

    this.#sequence++
    this.stale = true
    this.#restoreSelected()

    if (this.historical && !this.#saving && !this.draft.length) {
      void this.select(this.historical.id).catch((error) => this.report(error))
      return
    }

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

        return found || this.historical?.id === selected.id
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

      for (const member of this.group) {
        if (
          member.record.sourceId === selected.sourceId &&
          member.record.name === current.definition.name
        ) {
          member.inspection = current
        }
      }
      this.inspection = current
      this.draft = []
      this.#pendingCommit = undefined
      this.stale = false
      this.#restoreSelected()
      this.errorMessage = ''
      if (this.historical && !this.history.includes(this.historical)) {
        await this.select('')
      }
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
