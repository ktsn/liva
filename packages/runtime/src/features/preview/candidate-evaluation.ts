import { isReactiveSubscription, type ReactiveBuiltins } from '../../evaluation/reactive-value.ts'
import { LetBindingGraph, type LetBindingNode } from '../../evaluation/let-bindings.ts'
import type { VariableValues } from '../../evaluation/expression.ts'
import { standaloneEvaluation } from '../../evaluation/interpreter.ts'
import { definitionEvaluation } from '../../evaluation/scope.ts'
import {
  featureScope,
  resolveFeatures,
  type MotionFeatures,
} from '../../execution/motion-features.ts'
import type { ResolvedMotionRuntime } from '../../execution/motion-runtime.ts'
import type { CallExpression, Definition } from '../../model/definition.ts'
import { ReactiveEvaluation } from '../reactive/index.ts'
import { ReactiveCallStore } from '../reactive/reactive-call-store.ts'
import { controllerAddresses } from './controller-addresses.ts'
import { layerTargets } from '../../composition/layers.ts'

type MatchingGraph = { readonly nodes: readonly LetBindingNode[] }

// Include conditionally active scopes for call matching without eagerly
// evaluating them. Only calls the live store still owns can be borrowed.
function matchingGraph(definition: Definition, graph: LetBindingGraph) {
  const prepare = graph.prepare ?? standaloneEvaluation.prepare
  const nodes = [
    definition,
    ...definition.layers.flatMap((layer) => [layer, ...(layer.states ?? [])]),
  ].flatMap((scope) => (scope.letBindings ? prepare(scope.letBindings).nodes : []))

  return { nodes, addresses: controllerAddresses(nodes, layerTargets(definition)) }
}

/** Matches calls only when their entire initializer and controller addresses agree. */
export function matchingCalls(
  candidate: MatchingGraph,
  previous: MatchingGraph,
  candidateAddresses: ReadonlyMap<string, string>,
  previousAddresses: ReadonlyMap<string, string>,
): ReadonlyMap<CallExpression, CallExpression> {
  const calls = new Map<CallExpression, CallExpression>()
  const oldBindings = new Map(previous.nodes.map((node) => [node.definition.name, node]))

  for (const node of candidate.nodes) {
    const name = node.definition.name
    const old = oldBindings.get(name)

    if (
      !old ||
      JSON.stringify(node.definition.initializer) !== JSON.stringify(old.definition.initializer) ||
      candidateAddresses.get(name) !== previousAddresses.get(name)
    ) {
      continue
    }

    // Structurally identical initializers visit calls in the same order.
    const oldCalls = [...old.callSites.values()]
    let index = 0

    for (const call of node.callSites.values()) {
      calls.set(call, oldCalls[index++])
    }
  }

  return calls
}

/** Evaluates an edit without binding receivers or transferring borrowed call ownership. */
export function evaluateCandidate<T>(
  runtime: ResolvedMotionRuntime,
  features: MotionFeatures,
  definition: Definition,
  read: (values: VariableValues) => T,
  targets?: ReadonlyMap<string, HTMLElement>,
): T {
  const selected = resolveFeatures(features)
  const scope = featureScope(selected)
  const graph = new LetBindingGraph(
    definition.letBindings ?? [],
    scope,
    definitionEvaluation(definition) ?? standaloneEvaluation,
  )
  const values = runtime.environment.values()

  if (!selected.some((feature) => feature.id === 'reactive')) {
    return graph.evaluate(values, undefined, read)
  }

  // Only new calls consult these factories. Borrowed sources keep their live
  // snapshot, subscriptions and ownership in the original store.
  const builtins: ReactiveBuiltins = Object.fromEntries(
    Object.entries(scope.reactive).map(([name, create]) => [
      name,
      (args) => {
        const result = create(args)

        return targets && isReactiveSubscription(result) && result.readPreview
          ? result.readPreview(targets)
          : result
      },
    ]),
  )

  const evaluation = runtime.evaluation
  const live = evaluation instanceof ReactiveEvaluation ? evaluation : undefined
  let calls: ReactiveCallStore

  if (live) {
    const candidate = matchingGraph(definition, graph)
    const previous = matchingGraph(runtime.definition, live.program.graph)

    calls = live.calls.fork(
      builtins,
      matchingCalls(candidate, previous, candidate.addresses, previous.addresses),
    )
  } else {
    calls = new ReactiveCallStore(builtins)
  }

  try {
    return calls.evaluate((invoke) => graph.evaluate(values, invoke, read))
  } finally {
    calls.dispose(live?.calls)
  }
}
