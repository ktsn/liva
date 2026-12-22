import type { CallExpression } from '../../model/definition.ts'
import { releaseResources } from '../../evaluation/resource-cleanup.ts'
import type { ReactiveNotification } from '../../evaluation/events.ts'
import type { CallEvaluation, EvaluationOwner } from '../../evaluation/let-bindings.ts'
import {
  isReactiveSubscription,
  isReactiveCall,
  type PreparedUpdate,
  type ReactiveCall,
  type SourceConnection,
  type FunctionArguments,
  type FunctionResult,
  type ReactiveBuiltins,
  type ReactiveSubscription,
  type RuntimeValue,
} from '../../evaluation/reactive-value.ts'

type ReactiveDispatcher = (name: string, args: FunctionArguments) => FunctionResult

type CallSite = {
  readonly name: string
  readonly args: FunctionArguments
  readonly result: FunctionResult
}

type CallSites = Map<CallExpression, CallSite>

/** Delivery invalidation is independent of potentially throwing backend release. */
type SubscriptionConnection = {
  invalidate(): void
  readonly cleanup: () => void
}

/** One subscription session; identity separates queued occurrences from later bindings. */
type SubscriptionBinding = {
  connect: SourceConnection
  update: (notification?: ReactiveNotification) => void
  connections: Map<ReactiveSubscription, SubscriptionConnection>
}

/**
 * Manages built-in call results, subscriptions, and resource ownership for one let
 * graph. The caller owns expression evaluation and validation; this store accepts
 * call state only after that synchronous work succeeds.
 *
 * ReactiveCall preparation must be pure and commit must not throw. These contracts
 * preserve committed state on evaluation failures; arbitrary committed side effects
 * cannot be rolled back. Unbound stores read values without activating subscriptions.
 * Borrowed calls must be preserved with dispose(retained) when accepting or rejecting
 * a replacement store.
 */
export class ReactiveCallStore {
  #builtin(name: string, args: FunctionArguments): FunctionResult {
    if (typeof this.#builtins === 'function') {
      return this.#builtins(name, args)
    }

    if (!Object.hasOwn(this.#builtins, name)) {
      throw new Error(`Unknown function: ${name}`)
    }

    return this.#builtins[name](args)
  }

  #calls: CallSites = new Map()
  #borrowed = false
  #deferred?: (() => void)[]
  #evaluating = false
  #disposed = false
  #notificationPending = false
  #notificationQueued = false
  #eventNotificationQueued = false
  readonly #eventNotifications: {
    binding: SubscriptionBinding
    notification: ReactiveNotification
  }[] = []

  #notify = (notification?: ReactiveNotification) => {
    if (!this.#binding) {
      return
    }

    if (!this.#evaluating && !this.#eventNotificationQueued) {
      this.#binding.update(notification)
      return
    }

    // Binding and commit may publish synchronously. Reentry here would expose only
    // part of the candidate state, so wait until the store leaves the current phase.
    if (notification?.event) {
      this.#eventNotifications.push({ binding: this.#binding, notification })
    } else {
      this.#notificationPending = true
    }
  }

  #flushNotifications() {
    // Event pulses carry distinct snapshots and must retain their order rather than
    // coalescing like ordinary state changes. A replaced binding cannot receive them.
    if (this.#eventNotifications.length > 0 && !this.#eventNotificationQueued) {
      const pending = this.#eventNotifications.splice(0)
      this.#eventNotificationQueued = true

      queueMicrotask(() => {
        try {
          // Keep the queue owned through delivery. Synchronous publications made
          // after scheduling or during a callback must follow this entire batch.
          for (const { binding, notification } of pending) {
            if (this.#binding === binding) {
              binding.update(notification)
            }
          }
        } finally {
          this.#eventNotificationQueued = false
          this.#flushNotifications()
        }
      })
    }

    if (!this.#notificationPending) {
      return
    }

    this.#notificationPending = false

    if (this.#notificationQueued) {
      return
    }

    this.#notificationQueued = true

    // Several updates can finish before this task runs; one notification reads their
    // latest committed state. Delivery checks that a binding still exists.
    queueMicrotask(() => {
      this.#notificationQueued = false
      this.#notify()
    })
  }

  #binding?: SubscriptionBinding

  readonly #builtins: ReactiveBuiltins | ReactiveDispatcher

  constructor(builtins: ReactiveBuiltins | ReactiveDispatcher) {
    this.#builtins = builtins
  }

  /**
   * Seeds a separate store with calls from this store. The map pairs a new call site
   * with its compatible old site. The recipient must preserve the donor on disposal.
   */
  fork(
    builtins: ReactiveBuiltins | ReactiveDispatcher,
    sites: ReadonlyMap<CallExpression, CallExpression>,
  ): ReactiveCallStore {
    const next = new ReactiveCallStore(builtins)

    for (const [candidate, previous] of sites) {
      const site = this.#calls.get(previous)

      if (site) {
        next.#calls.set(candidate, site)
      }
    }

    next.#borrowed = next.#calls.size > 0

    return next
  }

  /**
   * Runs read synchronously. When nested, the parent owns settlement of the
   * prepared calls and staged connections until its validation completes.
   * read must complete all validation before returning and must not retain its reader.
   * Evaluation or subscription-binding failures propagate, preserving committed calls
   * and releasing candidate resources. Disposed or recursive evaluation throws.
   * Notifications emitted during evaluation are deferred until it finishes.
   */
  evaluate<T>(
    read: (evaluation: CallEvaluation) => T,
    notification?: ReactiveNotification,
    parent?: EvaluationOwner,
  ): T {
    if (this.#disposed) {
      throw new Error('Cannot evaluate a disposed let graph')
    }

    if (this.#evaluating) {
      throw new Error('Cannot reenter a let evaluation')
    }

    // Isolate candidate caches and snapshots while the callback evaluates and validates
    // the whole graph. Notifications cannot reenter until this transaction finishes.
    this.#evaluating = true
    const pendingEvents = this.#eventNotifications.length
    const pendingNotification = this.#notificationPending

    // Newly activated input sources must be connected before their first
    // snapshot. Keep them separate from the live binding until validation.
    const added = new Map<ReactiveSubscription, SubscriptionConnection>()
    const evaluation = new PreparedCalls(
      this.#calls,
      this.#borrowed,
      (name, args) => this.#builtin(name, args),
      (source) => this.#stage(source, added),
      notification,
    )
    const finish = () => {
      this.#evaluating = false
      this.#flushNotifications()
    }

    const discard = () => {
      try {
        releaseResources([
          () => releaseConnections([...added.values()]),
          () => evaluation.discard(),
        ])
      } finally {
        this.#notificationPending = pendingNotification
        this.#eventNotifications.length = pendingEvents
        finish()
      }
    }

    const reject = (error: unknown): never => {
      const failure = this.#rollbackConnections(added, error)

      try {
        discard()
      } catch (cleanupError) {
        // eslint-disable-next-line preserve-caught-error -- Both failures are retained; cause identifies the rejected evaluation.
        throw new AggregateError(
          [failure, cleanupError],
          'Could not discard failed call evaluation',
          { cause: failure },
        )
      }

      throw failure
    }

    let value: T
    let active: Set<FunctionResult>

    try {
      value = read(evaluation)
      active = callResults(evaluation.calls)
      this.#stageSubscriptions(active, added)
      evaluation.stageControls()
    } catch (error) {
      return reject(error)
    }

    const commit = () => {
      try {
        this.#acceptSubscriptions(active, added)
        evaluation.commitUpdates()
      } catch (error) {
        reject(error)
      }

      const removed = callResults(this.#calls)
      this.#calls = evaluation.calls

      try {
        // Never dispose borrowed instances during initial evaluation.
        if (!this.#borrowed) {
          this.#retire(callDisposals(removed, active))
        }

        this.#borrowed = false
        evaluation.releaseTransient(active)
      } finally {
        finish()
      }
    }

    if (parent?.defer) {
      parent.defer(commit, discard)
    } else {
      commit()
    }

    return value
  }

  /**
   * Releases subscriptions and calls once, except calls also held by retained.
   * Retain the replacement on acceptance, or the live store on candidate rejection.
   * Further evaluation throws; queued notifications no longer reach the binding.
   */
  dispose(retained?: ReactiveCallStore) {
    if (this.#disposed) {
      return
    }

    this.#disposed = true

    // Invalidate identity before cleanup: queued or disposer-time publications
    // cannot reach a binding whose owner has already begun teardown.
    const binding = this.#binding
    this.#binding = undefined
    const cleanups = [...(binding?.connections.values() ?? [])]
    binding?.connections.clear()
    const owned = callResults(this.#calls)
    this.#calls.clear()

    releaseResources([
      ...invalidateConnections(cleanups),
      ...callDisposals(owned, retained ? callResults(retained.#calls) : new Set()),
    ])
  }

  /** Retain terminal controller input until the current handoff has finished.
   * Invalidate publications immediately, then unbind and dispose in order. */
  deferDisposal() {
    const deferred: (() => void)[] = []
    this.#deferred = deferred

    return () => {
      this.#deferred = undefined
      releaseResources(deferred)
    }
  }

  #retire(cleanups: (() => void)[]) {
    if (this.#deferred) {
      this.#deferred.push(...cleanups)
    } else {
      releaseResources(cleanups)
    }
  }

  /** Release the calls of a completed playback, retaining shared sources. */
  release(calls: Iterable<CallExpression>) {
    const removed = callResults(this.#calls)

    for (const call of calls) {
      this.#calls.delete(call)
    }

    const active = callResults(this.#calls)
    // Removed calls have no remaining owner, even if unbinding fails.
    releaseResources([
      () => this.#updateSubscriptions(active),
      () => this.#retire(callDisposals(removed, active)),
    ])
  }

  #stage(
    subscription: ReactiveSubscription,
    added: Map<ReactiveSubscription, SubscriptionConnection>,
  ) {
    const binding = this.#binding

    if (!binding || binding.connections.has(subscription) || added.has(subscription)) {
      return
    }

    let subscribed = true
    let cleanup: () => void

    try {
      cleanup = binding.connect(subscription, (value, notification) => {
        // Ignore callbacks retained by a removed subscription or an older binding.
        if (!subscribed || this.#binding !== binding) {
          return
        }

        const snapshots = new Map<ReactiveSubscription, RuntimeValue>(notification?.snapshots)
        const time = notification?.time ?? performance.now()

        // Capture all committed calls at one time before notifying the graph, so
        // event handling and dependent controllers consume the same input sample.
        for (const result of callResults(this.#calls)) {
          if (isReactiveSubscription(result) && !snapshots.has(result)) {
            snapshots.set(result, sourceSnapshot(result, { time }))
          }
        }

        snapshots.set(subscription, value)
        this.#notify({
          ...notification,
          time,
          snapshots,
        })
      })
    } catch (error) {
      // The connector may retain its callback even though no cleanup was
      // returned. Reject that delivery before rolling back earlier additions.
      subscribed = false

      throw error
    }

    added.set(subscription, {
      invalidate() {
        subscribed = false
      },
      cleanup,
    })
  }

  #updateSubscriptions(results: ReadonlySet<FunctionResult>) {
    const added = new Map<ReactiveSubscription, SubscriptionConnection>()

    try {
      this.#stageSubscriptions(results, added)
      this.#acceptSubscriptions(results, added)
    } catch (error) {
      throw this.#rollbackConnections(added, error)
    }
  }

  #stageSubscriptions(
    results: ReadonlySet<FunctionResult>,
    added: Map<ReactiveSubscription, SubscriptionConnection>,
  ) {
    for (const result of results) {
      if (isReactiveSubscription(result)) {
        this.#stage(result, added)
      }
    }
  }

  #acceptSubscriptions(
    results: ReadonlySet<FunctionResult>,
    added: Map<ReactiveSubscription, SubscriptionConnection>,
  ) {
    const binding = this.#binding

    if (!binding) {
      return
    }

    // A failed retirement cannot undo a backend release. Remove its logical
    // registration first so retained calls can reconnect on a subsequent attempt.
    // Staged additions remain unowned until every old cleanup succeeds.
    const retired = [...binding.connections].filter(([subscription]) => !results.has(subscription))

    for (const [subscription] of retired) {
      binding.connections.delete(subscription)
    }

    // A handler may have finished before validation. Its temporary input
    // must be disconnected without joining the committed subscriptions.
    for (const [source, connection] of added) {
      if (!results.has(source)) {
        added.delete(source)
        retired.push([source, connection])
      }
    }

    this.#retire(invalidateConnections(retired.map(([, connection]) => connection)))

    for (const [subscription, connection] of added) {
      binding.connections.set(subscription, connection)
    }

    added.clear()
  }

  #rollbackConnections(added: Map<ReactiveSubscription, SubscriptionConnection>, error: unknown) {
    const connections = [...added.values()]
    added.clear()

    try {
      releaseConnections(connections)
    } catch (cleanupError) {
      return new AggregateError([error, cleanupError], 'Could not roll back source connections', {
        cause: error,
      })
    }

    return error
  }

  /**
   * Activates cached sources through connect and delivers later changes to update.
   * Returns cleanup callbacks that stop this binding while retaining cached call values.
   * Synchronous bind-time notifications are deferred; subscription errors propagate.
   */
  bind(
    connect: SourceConnection,
    update: (notification?: ReactiveNotification) => void,
  ): (() => void)[] {
    const previous = this.#binding
    const pendingEvents = this.#eventNotifications.length
    const pendingNotification = this.#notificationPending
    const binding = {
      connect,
      update,
      connections: new Map<ReactiveSubscription, SubscriptionConnection>(),
    }
    this.#binding = binding

    // Initial source connection may notify immediately. Use the evaluation guard until every
    // subscription has bound so the consumer cannot observe a partially bound store.
    this.#evaluating = true
    let bound = false

    try {
      this.#updateSubscriptions(callResults(this.#calls))
      bound = true
    } finally {
      if (!bound) {
        // Added subscriptions were cleaned by updateSubscriptions. Discard their
        // publications too, without erasing occurrences accepted before this bind.
        this.#eventNotifications.length = pendingEvents
        this.#notificationPending = pendingNotification
        this.#binding = previous
      }

      this.#evaluating = false
      this.#flushNotifications()
    }

    return [
      () => {
        if (this.#binding === binding) {
          this.#binding = undefined
        }

        const cleanups = [...binding.connections.values()]
        binding.connections.clear()

        releaseConnections(cleanups)
      },
    ]
  }
}

/** Invalidates the whole retiring group before any backend can publish during cleanup. */
function invalidateConnections(connections: readonly SubscriptionConnection[]): (() => void)[] {
  for (const connection of connections) {
    connection.invalidate()
  }

  return connections.map((connection) => connection.cleanup)
}

function releaseConnections(connections: readonly SubscriptionConnection[]) {
  releaseResources(invalidateConnections(connections))
}

/**
 * Holds tentative call results for one store evaluation. Reads expose candidate
 * snapshots without updating retained calls; the store must either commit prepared
 * updates or discard them and release newly created calls.
 */
class PreparedCalls implements CallEvaluation {
  readonly calls: CallSites = new Map()
  readonly #prepared = new Map<CallExpression, PreparedUpdate>()
  readonly #nested: { commit: () => void; discard: () => void }[] = []
  readonly #retired = new Set<CallExpression>()
  readonly #created = new Set<ReactiveCall>()
  readonly #snapshots: Map<FunctionResult, RuntimeValue>
  readonly #context: { readonly time: number }
  readonly #previous: CallSites
  readonly #initializing: boolean

  readonly #builtin: ReactiveDispatcher
  readonly #stage: (source: ReactiveSubscription) => void

  constructor(
    previous: CallSites,
    initializing: boolean,
    builtin: ReactiveDispatcher,
    stage: (source: ReactiveSubscription) => void,
    notification?: ReactiveNotification,
  ) {
    this.#builtin = builtin
    this.#stage = stage

    this.#previous = previous
    this.#initializing = initializing
    this.#snapshots = new Map(notification?.snapshots)
    this.#context = { time: notification?.time ?? performance.now() }
  }

  invokeAt(
    key: CallExpression,
    args: FunctionArguments,
    configure?: (value: RuntimeValue) => void,
  ): RuntimeValue {
    const name = key.function
    const retained = this.#retired.has(key) ? undefined : this.#previous.get(key)
    const sameFunction = retained?.name === name
    const matches =
      sameFunction &&
      Object.keys(args).length === Object.keys(retained.args).length &&
      (Object.entries(args).every(
        ([argumentName, argument]) => retained.args[argumentName] === argument,
      ) ||
        (this.#initializing &&
          isReactiveCall(retained.result) &&
          retained.result.matchesArguments?.(args)))
    let site: CallSite

    if (matches) {
      site = retained
    } else if (sameFunction && !this.#initializing && isReactiveCall(retained.result)) {
      // Dependent expressions need the updated value before validation, but the live
      // instance must stay unchanged until the entire evaluation is accepted.
      const update = retained.result.prepareUpdate(args, this.#context)
      this.#prepared.set(key, update)
      this.#snapshots.set(retained.result, update.value)
      site = { name, args, result: retained.result }
    } else {
      // Changed ordinary calls are recomputed. During initial evaluation, changed
      // borrowed calls also need new instances to keep the live store untouched.
      const result = this.#builtin(name, args)

      if (isReactiveCall(result)) {
        this.#created.add(result)

        // Configure a newly entered controller before any dependent local
        // reads its position. Rejection releases this provisional connection.
        if (configure) {
          configure(result.value)
          this.#stage(result)
        }
      }

      site = { name, args, result }
    }

    // Record only calls reached by this evaluation. Omitting inactive branches lets
    // acceptance retire results that no active call still needs.
    this.calls.set(key, site)

    // Repeated reads of a shared result use one snapshot, even if its live getter
    // changes. A prepared snapshot above takes precedence over the committed value.
    if (!isReactiveSubscription(site.result)) {
      return site.result
    }

    // Plain sources such as interaction derive their initial value from the
    // receiver. Prepared calls (including controllers) expose a candidate
    // value directly and require configuration before connection.
    if (!isReactiveCall(site.result)) {
      this.#stage(site.result)
    }

    if (!this.#snapshots.has(site.result)) {
      this.#snapshots.set(site.result, sourceSnapshot(site.result, this.#context))
    }

    return this.#snapshots.get(site.result)!
  }

  retire(call: CallExpression) {
    this.calls.delete(call)

    // A self-transition may immediately reuse this site. Its new lifetime
    // needs a fresh instance while the outgoing one commits terminal input.
    this.#retired.add(call)
  }

  defer(commit: () => void, discard: () => void) {
    this.#nested.push({ commit, discard })
  }

  /** Terminal writes and velocity handoff need candidate input before acceptance. */
  stageControls() {
    for (const update of this.#prepared.values()) {
      update.stageControl?.()
    }
  }

  commitUpdates() {
    for (const update of this.#prepared.values()) {
      update.commit()
    }

    while (this.#nested.length) {
      this.#nested.shift()!.commit()
    }
  }

  releaseTransient(active: ReadonlySet<FunctionResult>) {
    disposeCalls(this.#created, active)
  }

  discard() {
    releaseResources([
      ...this.#nested.map(({ discard }) => discard),
      ...[...this.#prepared.values()].map((update) => () => update.discard()),
      ...[...this.#created].map((result) => () => result.dispose()),
    ])
  }
}

/** Reads the exported reactive value at the accepted observation clock. */
function sourceSnapshot(source: ReactiveSubscription, context: { readonly time: number }) {
  return isReactiveCall(source) && source.readSnapshot ? source.readSnapshot(context) : source.value
}

function callResults(calls: CallSites): Set<FunctionResult> {
  return new Set([...calls.values()].map((site) => site.result))
}

function callDisposals(
  results: ReadonlySet<FunctionResult>,
  retained: ReadonlySet<FunctionResult>,
): (() => void)[] {
  return [...results]
    .filter((result) => !retained.has(result))
    .filter(isReactiveCall)
    .map((result) => () => result.dispose())
}

function disposeCalls(results: ReadonlySet<FunctionResult>, retained: ReadonlySet<FunctionResult>) {
  releaseResources(callDisposals(results, retained))
}
