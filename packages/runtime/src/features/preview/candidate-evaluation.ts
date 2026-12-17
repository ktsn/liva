import { LetBindingGraph, prepareLetBindingNodes } from '../../evaluation/let-bindings.ts'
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
import { receivingAddresses } from './controller-preview.ts'

type MatchingGraph = Pick<LetBindingGraph, 'nodes'>

// Include conditionally active scopes for call matching without eagerly
// evaluating them. Only calls the live store still owns can be borrowed.
function matchingGraph(definition: Definition, graph: LetBindingGraph) {
  const locals = definition.layers.flatMap((layer) =>
    [layer, ...(layer.states ?? [])].flatMap((scope) => scope.letBindings ?? []),
  )

  return { nodes: [...graph.nodes, ...prepareLetBindingNodes(locals)] }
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

  const evaluation = runtime.evaluation
  const live = evaluation instanceof ReactiveEvaluation ? evaluation : undefined
  const calls = live
    ? live.calls.fork(
        scope.reactive,
        matchingCalls(
          matchingGraph(definition, graph),
          matchingGraph(runtime.definition, live.program.graph),
          receivingAddresses(definition, graph),
          receivingAddresses(runtime.definition, live.program.graph),
        ),
      )
    : new ReactiveCallStore(scope.reactive)

  try {
    return calls.evaluate((invoke) => graph.evaluate(values, invoke, read))
  } finally {
    calls.dispose(live?.calls)
  }
}
