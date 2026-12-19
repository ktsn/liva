import { callBuiltin } from '../../../__test__/helpers/builtins.ts'
import { standardFeatureScope } from '../../../standard-features.ts'
import { controllerAddresses } from '../../preview/controller-addresses.ts'
import { standaloneEvaluation } from '../../../evaluation/interpreter.ts'
import type { VariableValues } from '../../../evaluation/scope.ts'
import { LetBindingGraph, type LetBindingNode } from '../../../evaluation/let-bindings.ts'
import { matchingCalls } from '../../preview/candidate-evaluation.ts'
import { ReactiveCallStore } from '../reactive-call-store.ts'
import type { ReactiveNotification } from '../../../evaluation/events.ts'
import type { LetBinding, Property, Target } from '../../../model/definition.ts'

/** Test assembly for exercising graph evaluation within independently owned call stores. */
export class EvaluationFixture {
  readonly nodes: readonly LetBindingNode[]
  readonly graph: LetBindingGraph
  readonly calls: ReactiveCallStore
  readonly #addresses: ReadonlyMap<string, string>

  constructor(
    bindings: readonly LetBinding[],
    values: VariableValues,
    previous?: EvaluationFixture,
    targets: readonly Target<Property>[] = [],
  ) {
    this.graph = new LetBindingGraph(bindings, standardFeatureScope, standaloneEvaluation)
    this.nodes = this.graph.prepare!(bindings).nodes
    this.#addresses = controllerAddresses(this.nodes, targets)
    this.calls = previous
      ? previous.calls.fork(
          (name, args) => callBuiltin(name, args),
          matchingCalls(this, previous, this.#addresses, previous.#addresses),
        )
      : new ReactiveCallStore((name, args) => callBuiltin(name, args))

    try {
      this.evaluate(values)
    } catch (error) {
      this.calls.dispose(previous?.calls)

      throw error
    }
  }

  evaluate(
    variables: VariableValues,
    validate: (values: VariableValues) => void = () => {},
    notification?: ReactiveNotification,
  ): VariableValues {
    return this.calls.evaluate(
      (operations) =>
        this.graph.evaluate(variables, operations, (values) => {
          validate(values)

          return values
        }),
      notification,
    )
  }

  bind(
    targets: ReadonlyMap<string, HTMLElement>,
    update: (notification?: ReactiveNotification) => void,
  ) {
    return this.calls.bind((source, publish) => source.bind(targets, publish), update)
  }

  dispose(retained?: EvaluationFixture) {
    this.calls.dispose(retained?.calls)
  }
}
