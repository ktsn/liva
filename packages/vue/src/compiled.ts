import { historyUpdates, historyKey } from './history-update.ts'
import {
  isVNode,
  nextTick,
  watch,
  type App,
  type ComponentCustomOptions,
  type DirectiveBinding,
  type ObjectDirective,
  type ObjectPlugin,
  type VNode,
} from 'vue'
import {
  MotionRuntime,
  parameterValues,
  ResolvedMotionRuntime,
  BrowserExecutor,
  ROOT_TARGET,
  rootTargetBindings,
  releaseResources,
  installPreparedMotionFeatures,
  installMotionFeatures,
  resolveFeatures,
  type AppFeature,
  type Cleanup,
  type Definition,
  type Feature,
  type FeatureRoot,
  type MotionFeature,
  type MotionInputs,
  type PresenceBindingEntry,
  type RuntimeDiagnostic,
  type RuntimeInspection,
} from '@liva-ui/runtime'

import { prepareObservation, type PrepareObservation, type RootObservation } from './observation.ts'

export { LivaPresenceBoundary, livaEntry } from './presence.ts'

export type CompiledMotionFeatures = readonly Feature[]
type CompiledComponentFeatures = Readonly<Record<string, CompiledMotionFeatures>>

declare module 'vue' {
  interface ComponentCustomOptions {
    /** Opaque source identity attached by the Vite development plugin. */
    livaSource?: string
    livaDefinitions?: readonly Definition[]
    livaFeatures?: CompiledComponentFeatures
  }
}

/** Plain viewport-relative CSS-pixel bounds, read only when requested. */
export interface InstanceBounds {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
  readonly width: number
  readonly height: number
}

/** Editor/integration capabilities; target elements and native execution remain private to Vue. */
export interface InstanceBinding {
  /** Name of the consuming Vue component, falling back to the motion owner at the root. */
  readonly component?: string
  readonly label: string
  /** Optional opaque source identity supplied by the integration, never a filesystem path. */
  readonly source?: string
  readonly runtime: MotionRuntime
  /** Available when the development editor supplies inspection. */
  readonly inspection?: RuntimeInspection
  readonly definition: Definition

  /** Reads current viewport geometry; returns undefined after this registration unmounts. */
  bounds(): InstanceBounds | undefined
}

interface RootBinding extends FeatureRoot {
  readonly executor: BrowserExecutor
  readonly definition: Definition
  readonly hooks: readonly MotionFeature[]
  readonly cleanups: Cleanup[]
  readonly observation?: RootObservation
  vnode: VNode
}

interface NamedTargetBinding {
  readonly name: string
  readonly owner: object
  registration?: TargetRegistration
}

interface TargetRegistration {
  readonly hooks: readonly AppFeature[]
  readonly cleanups: readonly Cleanup[]
  readonly owner: object
}

type TargetScope = Pick<RootBinding, 'vnode' | 'root' | 'owner'>
type NamedBinding = [string, HTMLElement]

/** Append this author's ordinary targets in declaration order, stopping at their nested roots. */
function collectOrdinaryTargets(
  { vnode: rootVNode, root, owner }: TargetScope,
  rootTargets: WeakMap<object, TargetRegistration>,
  declared: ReadonlyMap<VNode['el'], NamedBinding>,
  bindings: NamedBinding[],
) {
  // VNodes preserve Teleport's declared parent. A component boundary
  // may render a slot, but only its author can supply a named target.
  const visit = (vnode: VNode) => {
    if (typeof vnode.type === 'string') {
      const element = vnode.el
      const registration = element && rootTargets.get(element)

      if (element !== root && registration?.owner === owner) {
        return
      }

      const binding = declared.get(element)

      if (binding) {
        bindings.push(binding)
      }
    }

    const branch = vnode.component?.subTree ?? vnode.suspense?.activeBranch

    if (branch) {
      visit(branch)
    } else if (Array.isArray(vnode.children)) {
      vnode.children.forEach((child) => isVNode(child) && visit(child))
    }
  }

  visit(rootVNode)
}

interface DiagnosticOptions {
  onDiagnostic?: (diagnostic: RuntimeDiagnostic) => void
}

export interface LivaOptions extends DiagnosticOptions {
  /**
   * Extracts an optional opaque source identity before Runtime construction.
   * A thrown error reports vue.initialization and aborts assembly. Development
   * integration reads compiler mappings here; production needs no source metadata.
   */
  source?: (component: ComponentCustomOptions) => string | undefined
  observe?: (event: 'mount' | 'update' | 'unmount', instance: InstanceBinding) => void
}

interface CompiledBinding {
  readonly value: MotionInputs
  readonly owner: readonly unknown[]
  readonly entries?: readonly PresenceBindingEntry[]
}

/** Generated directives include route metadata under the compiler-owned modifier. */
function isCompiledBinding(
  binding: DirectiveBinding,
): binding is DirectiveBinding<CompiledBinding> {
  return !!binding.modifiers.compiled
}

function compiledBinding(binding: DirectiveBinding): CompiledBinding | undefined {
  return isCompiledBinding(binding) ? binding.value : undefined
}

function motionInputs(binding: DirectiveBinding<MotionInputs>): MotionInputs {
  const compiled = compiledBinding(binding)

  return compiled ? compiled.value : binding.value
}

interface PluginOptions extends LivaOptions {
  readonly features?: CompiledMotionFeatures
}

interface ResolveComponentFeatures<Runtime extends ResolvedMotionRuntime> {
  root(component: ComponentCustomOptions, name: string): CompiledMotionFeatures
  targets(component: ComponentCustomOptions): CompiledMotionFeatures
  Runtime: new (...args: ConstructorParameters<typeof ResolvedMotionRuntime>) => Runtime
  installFeatures: typeof installPreparedMotionFeatures
}

/** Vue integration for compiled or manually assembled Motion components. */
export function createCompiledLivaPlugin(options: PluginOptions = {}): ObjectPlugin {
  const appFeatures = options.features ?? []
  return createPlugin(
    options,
    {
      root: (component, name) =>
        resolveFeatures([...(component.livaFeatures?.[name] ?? []), ...appFeatures]),
      targets: (component) =>
        resolveFeatures([...Object.values(component.livaFeatures ?? {}).flat(), ...appFeatures]),
      Runtime: MotionRuntime,
      installFeatures: installMotionFeatures,
    },
    prepareObservation(options),
  )
}

/** Production virtual entry uses exactly the dependency order emitted for a component. */
export function createGeneratedLivaPlugin(): ObjectPlugin {
  const targetFeatures = new WeakMap<CompiledComponentFeatures, CompiledMotionFeatures>()

  return createPlugin(
    {},
    {
      root: (component, name) => component.livaFeatures?.[name] ?? [],
      targets(component) {
        const motions = component.livaFeatures

        if (!motions) {
          return []
        }

        const cached = targetFeatures.get(motions)

        if (cached) {
          return cached
        }

        // Targets can be created before their Motion root. Share the union across
        // instances of this component until the emitted feature map is replaced.
        const selected = [...new Set(Object.values(motions).flat())].filter(
          (feature) => feature.bindTargets,
        )
        targetFeatures.set(motions, selected)

        return selected
      },
      Runtime: ResolvedMotionRuntime,
      installFeatures: installPreparedMotionFeatures,
    },
  )
}

function createPlugin<Runtime extends ResolvedMotionRuntime>(
  options: PluginOptions,
  features: ResolveComponentFeatures<Runtime>,
  prepare?: PrepareObservation<Runtime>,
): ObjectPlugin {
  return {
    install(app: App) {
      const history =
        import.meta.env?.DEV && options.features?.some((feature) => feature.id === 'preview')
          ? historyUpdates()
          : undefined
      if (history) {
        app.provide(historyKey, history)
      }
      let disposed = false
      // Vue can still deliver already-queued directive hooks after a callback
      // unmounts the application. Those hooks must not reacquire browser owners.
      const whileActive =
        <Args extends unknown[]>(action: (...args: Args) => void) =>
        (...args: Args) => {
          if (!disposed) {
            action(...args)
          }
        }
      const roots = new Map<HTMLElement, RootBinding>()
      const targets = new Map<HTMLElement, NamedTargetBinding>()
      const report = options.onDiagnostic ?? console.warn
      const appHooks = new Map<Feature, AppFeature>()
      const rootTargets = new WeakMap<object, TargetRegistration>()

      const rollbackInitialization = (cleanups: readonly Cleanup[]) => {
        try {
          releaseResources(cleanups)
        } catch (error) {
          report({ code: 'vue.initialization-cleanup', message: String(error), error })
        }
      }

      let bindingsDirty = false

      const afterPatch = (callback: () => void) => {
        void nextTick().then(whileActive(callback))
      }

      const reconcileReported = () => {
        try {
          reconcileNow()
        } catch (error) {
          report({ code: 'vue.binding', message: String(error), error })
        }
      }

      const resolveTargets = () => {
        const bindings = new Map<RootBinding, NamedBinding[]>()
        const ordinary = new Map<object, Map<VNode['el'], NamedBinding>>()

        for (const root of roots.values()) {
          bindings.set(root, [])
        }

        for (const [element, target] of targets) {
          const route = [...appHooks.values()]
            .map((hooks) => hooks.resolveRoot?.(element))
            .find((result) => result !== undefined)

          // A Presence route without a mounted root still owns the target.
          if (!route) {
            let named = ordinary.get(target.owner)

            if (!named) {
              named = new Map()
              ordinary.set(target.owner, named)
            }

            named.set(element, [target.name, element])
            continue
          }

          const root = route.root && roots.get(route.root.root)

          if (root?.owner === target.owner) {
            bindings.get(root)!.push([target.name, element])
          }
        }

        for (const [root, named] of bindings) {
          const declared = ordinary.get(root.owner)

          if (declared) {
            collectOrdinaryTargets(root, rootTargets, declared, named)
          }
        }

        return bindings
      }

      const reconcileNow = whileActive(() => {
        // Leave a failed binding eligible for the next directive update.
        bindingsDirty = true

        const bindings = resolveTargets()
        const failed: RootBinding[] = []
        const errors: unknown[] = []

        for (const [root, named] of bindings) {
          const entries = rootTargetBindings(root.root, named)

          if (root.executor.hasCurrentBinding(entries)) {
            continue
          }

          try {
            root.executor.bind(entries)
          } catch (error) {
            errors.push(error)
            failed.push(root)
          }
        }

        if (errors.length) {
          // Prevent unfinished executors from using stale receivers in either the
          // pending layout transaction or the next playback frame.
          releaseResources([
            ...errors.map((error) => () => {
              throw error
            }),
            ...failed.map((root) => whileActive(() => root.executor.interruptBinding())),
          ])
        }

        bindingsDirty = false
      })

      let bindingFlushScheduled = false

      const reconcile = () => {
        if (bindingFlushScheduled) {
          return
        }

        bindingFlushScheduled = true

        queueMicrotask(
          whileActive(() => {
            bindingFlushScheduled = false
            reconcileReported()
          }),
        )
      }

      app.onUnmount(() => {
        disposed = true
        releaseResources([...appHooks.values()].map((hooks) => () => hooks.dispose?.()))
      })

      const installFeature = (feature: Feature) => {
        let installed = appHooks.get(feature)

        if (!installed && feature.setupApp) {
          const hooks = feature.setupApp({
            roots,
            ...(history && { currentUpdate: history.current }),
            reconcile: reconcileNow,
            report,
          })

          installed = hooks
          appHooks.set(feature, hooks)
        }

        return installed
      }

      const bindFeatureTarget = (
        element: HTMLElement,
        binding: DirectiveBinding,
        owner: NonNullable<DirectiveBinding['instance']>,
        target: string,
      ) => {
        const component: ComponentCustomOptions = owner.$options
        const selected = features.targets(component)
        const compiled = compiledBinding(binding)
        const registered: AppFeature[] = []
        const cleanups: Cleanup[] = []

        try {
          for (const feature of selected) {
            const hooks = feature.bindTargets ? installFeature(feature) : appHooks.get(feature)

            if (!hooks?.bindTarget) {
              continue
            }

            const cleanup = hooks.bindTarget({
              element,
              owner,
              name: target,
              routeKey: compiled?.owner,
              entries: compiled?.entries,
            })

            registered.push(hooks)

            if (cleanup) {
              cleanups.push(cleanup)
            }
          }
        } catch (error) {
          rollbackInitialization(cleanups.toReversed())
          throw error
        }

        return { hooks: registered, cleanups, owner } satisfies TargetRegistration
      }

      const unbindFeatureTarget = (element: HTMLElement) => {
        const target = targets.get(element)
        const registrations = [rootTargets.get(element), target?.registration]
        rootTargets.delete(element)

        // The element can have both directives. Capture once with both names and
        // keep the ordinary receiver available until capture has finished.
        if (target) {
          target.registration = undefined
        }

        const hooks = new Set(registrations.flatMap((registration) => registration?.hooks ?? []))

        releaseResources([
          ...[...hooks].map((hook) => () => hook.beforeUnbindTarget?.(element)),
          ...registrations.flatMap((registration) => registration?.cleanups ?? []).toReversed(),
        ])
      }

      const mount = (
        element: HTMLElement,
        binding: DirectiveBinding,
        vnode: VNode,
        owner: NonNullable<DirectiveBinding['instance']>,
        component: ComponentCustomOptions,
        definition: Definition,
        inputs: Record<string, unknown>,
      ) => {
        const executor = new BrowserExecutor(report)
        const cleanups: Cleanup[] = []
        let runtime: ResolvedMotionRuntime | undefined

        try {
          const observe = prepare?.(component, owner)
          const selected = features.root(component, definition.name)
          const hooks = features.installFeatures(executor, selected, installFeature)
          const instance = new features.Runtime(
            executor,
            definition,
            inputs,
            report,
            selected,
            hooks,
          )
          runtime = instance
          executor.attach(instance.environment)

          instance.onEvent = whileActive((name: string) =>
            element.dispatchEvent(new CustomEvent(`liva-${name}`, { bubbles: true })),
          )
          const observation = observe?.(instance, hooks, element, definition, isRegistered)

          function isRegistered() {
            return roots.get(element) === record
          }

          const record: RootBinding = {
            root: element,
            owner,
            routeKey: compiledBinding(binding)?.owner,
            runtime: instance,
            executor,
            definition,
            observation,
            hooks,
            cleanups,
            vnode,
          }

          for (const hook of hooks) {
            const cleanup = hook.bindRoot?.(record)

            if (cleanup) {
              cleanups.push(cleanup)
            }
          }

          if (observation) {
            instance.onUpdate = whileActive(() => observation.updated())
          }

          roots.set(element, record)

          reconcile()
        } catch (error) {
          rollbackInitialization([...cleanups.toReversed(), () => (runtime ?? executor).dispose()])
          report({ code: 'vue.initialization', message: String(error), error })
        }
      }

      const unmount = (element: HTMLElement) => {
        const record = roots.get(element)

        if (!record) {
          return
        }

        // Capture while the old binding can still resolve its receivers. Capture
        // failures cannot skip another target, registration invalidation, or any
        // independent browser/runtime owner. Invalidate before release callbacks
        // so reentrant teardown cannot dispose/notify this registration twice.
        releaseResources([
          ...record.hooks.map((hook) => () => hook.beforeUnbindRoot?.(record)),
          () => {
            roots.delete(element)
          },
          ...record.cleanups.toReversed(),
          () => {
            try {
              record.runtime.dispose()
            } catch (error) {
              report({ code: 'vue.disposal', message: String(error), error })
            }
          },
          () => record.observation?.unmounted(),
          reconcile,
        ])
      }

      const bindRootTarget = (element: HTMLElement, binding: DirectiveBinding<MotionInputs>) => {
        if (rootTargets.has(element)) {
          return
        }

        // The target belongs to the Vue node even if initial inputs prevent a Motion mount.
        /* v8 ignore else -- @preserve: Vue withDirectives records the rendering instance before running directive hooks. */
        if (binding.instance) {
          rootTargets.set(
            element,
            bindFeatureTarget(element, binding, binding.instance, ROOT_TARGET),
          )
        }
      }

      // A directive can outlive a failed initialization. Keep its input lifetime
      // independent of the runtime so a missing field can be added in place.
      interface InputBinding {
        vnode: VNode
        stop?: Cleanup
      }

      const inputBindings = new WeakMap<HTMLElement, InputBinding>()

      const syncRoot = (
        element: HTMLElement,
        binding: DirectiveBinding<MotionInputs>,
        current: InputBinding,
        phase: 'create' | 'intermediate' | 'update',
      ) => {
        const owner = binding.instance
        const component: ComponentCustomOptions | undefined = owner?.$options
        const definition = component?.livaDefinitions?.find((d) => d.name === binding.arg)

        if (!owner || !component || !definition) {
          report({
            code: 'vue.definition',
            message: `Unknown component Liva definition: ${binding.arg}`,
          })
          return
        }

        const apply = (inputs: Record<string, unknown>) => {
          const record = roots.get(element)

          if (record) {
            if (history) {
              history.reserve()(() => record.runtime.updateParameters(inputs))
            } else {
              record.runtime.updateParameters(inputs)
            }
          } else {
            mount(element, binding, current.vnode, owner, component, definition, inputs)

            if (phase !== 'create') {
              roots.get(element)?.observation?.mounted()
            }
          }
        }

        const value = motionInputs(binding)
        const inputs = value === undefined ? {} : value
        const parameters = definition.parameters

        // Apply every queued patch in order so transient event edges survive.
        // Only the last vnode can keep watching after the update flush.
        if (
          phase === 'intermediate' ||
          !parameters?.some(({ type }) => typeof type === 'object' && type.kind === 'objectType')
        ) {
          apply(inputs)
          return
        }

        // Only validation reads reactive input paths. Vue's deep directive traversal
        // would run unrelated getters during render, outside our diagnostic boundary.
        const stop = watch(
          () => {
            try {
              return { values: parameterValues(parameters, {}, inputs) }
            } catch (error) {
              return { error }
            }
          },
          whileActive((snapshot) => {
            if ('error' in snapshot) {
              const { error } = snapshot
              const code = roots.has(element) ? 'runtime.parameter' : 'vue.initialization'

              report({ code, message: String(error), error })
            } else {
              apply(snapshot.values)
            }
          }),
          { immediate: true, flush: 'post' },
        )

        phase = 'update'

        // An immediate diagnostic can synchronously unmount the app before
        // watch returns its cleanup handle.
        if (inputBindings.get(element) === current) {
          current.stop = stop
        } else {
          stop()
        }
      }

      const rootDirective: ObjectDirective<HTMLElement, MotionInputs> = {
        created: whileActive(
          (element: HTMLElement, binding: DirectiveBinding<MotionInputs>, vnode: VNode) => {
            const current = { vnode }

            inputBindings.set(element, current)
            bindRootTarget(element, binding)
            syncRoot(element, binding, current, 'create')
          },
        ),
        ...(prepare && {
          // Vue has assigned attributes and children by the mounted hook.
          mounted: whileActive((element) => roots.get(element)?.observation?.mounted()),
        }),
        beforeUpdate: whileActive(
          (element: HTMLElement, binding: DirectiveBinding<MotionInputs>, vnode: VNode) => {
            inputBindings.get(element)?.stop?.()
            inputBindings.set(element, { vnode })

            const record = roots.get(element)

            if (!record || record.definition.name !== binding.arg) {
              return
            }

            record.vnode = vnode
            releaseResources(
              record.hooks.map((hook) => () => hook.beforeUpdateRoot?.(record, afterPatch)),
            )
          },
        ),
        updated: whileActive(
          (element: HTMLElement, binding: DirectiveBinding<MotionInputs>, vnode: VNode) => {
            const current = inputBindings.get(element)

            if (!current) {
              return
            }

            const record = roots.get(element)

            if (!record || record.definition.name !== binding.arg) {
              unmount(element)
              bindRootTarget(element, binding)
            }

            syncRoot(element, binding, current, current.vnode === vnode ? 'update' : 'intermediate')

            if (bindingsDirty) {
              reconcile()
            }
          },
        ),
        beforeUnmount(element) {
          inputBindings.get(element)?.stop?.()
          inputBindings.delete(element)
          releaseResources([() => unbindFeatureTarget(element), () => unmount(element)])
        },
      }

      const bindTarget = (element: HTMLElement, binding: DirectiveBinding) => {
        const { arg: name, instance: owner } = binding
        const previous = targets.get(element)

        if (previous && previous.name === name && previous.owner === owner) {
          if (bindingsDirty) {
            reconcile()
          }

          return
        }

        if (name && owner) {
          const registration = bindFeatureTarget(element, binding, owner, name)
          targets.set(element, { name, owner, registration })
        } else {
          targets.delete(element)
        }

        releaseResources([...(previous?.registration?.cleanups ?? []).toReversed(), reconcile])
      }

      app.directive('liva', rootDirective)
      app.directive('liva-target', {
        created: whileActive(bindTarget),
        mounted: reconcile,
        updated: whileActive(bindTarget),
        beforeUnmount(element: HTMLElement) {
          releaseResources([
            () => unbindFeatureTarget(element),
            () => {
              targets.delete(element)
            },
            reconcile,
          ])
        },
      })
    },
  }
}
