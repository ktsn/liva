# Layers and state transitions

[Language specification](README.md)

A motion requires at least one layer. Layer names are unique within a motion.

## Targets and the Motion root

The element carrying `v-liva` is the **Motion root** and is available to
expressions as the target `self`. A CSS declaration or track directly inside a
layer, state, directional transition, `enter`, or `leave` applies to the root.
Use a named target block to style another element.

```liva
layer base {
  opacity: 1
  self { scale: 1 }
  icon { rotate: 0deg }
}
```

Both `opacity` and `scale` style the root. An explicit `self` block can give
its declarations shared timing and needs no `v-liva-target` binding. Use
distinct properties when mixing the two forms. Multiple blocks for one target
are allowed, but a repeated target/property in the same scope is an error,
including a value and a track for the same property.

### Target ownership

Bind a named target with `v-liva-target:name`, such as `v-liva-target:icon`.
Declare it on a Motion root or inside one in the same Vue component. The closest
`v-liva` on or around the target in the template or render function owns it.
For slot content, find the root in the component that supplies the content.

Teleport preserves that owner when it moves the target. Here, `panel` owns
`label` even when Vue renders the span under `body`.

```vue
<template>
  <section v-liva:panel>
    <Teleport to="body">
      <span v-liva-target:label>Panel status</span>
    </Teleport>
  </section>
</template>

<liva lang="liva">
motion panel {
  layer base { label { opacity: 0.8 } }
}
</liva>
```

If a target has no Motion root in its template, Vite reports a compile error.
In a handwritten render function, a target in that position stays unbound.

Ordinary targets bind one element. Lifecycle targets can bind multiple keyed
elements. Missing or duplicate required targets suspend the instance and report
a diagnostic. Read-only measurement targets may be absent. Removal cancels a
target's animations. Rebinding applies the current composition without replaying
previous animations. See [Vue presence support](vue.md#vue-presence-support).

## Target groups

Grouped names must also be valid standalone target blocks in the same scope, so
editing one member can safely split the group.

A comma-separated header applies the same declarations independently to each
listed Liva target. These names are Liva references, not CSS selectors:
classes, combinators, and DOM queries are not supported. Named targets in layers
and states establish motion-local target names; directional transitions and
lifecycle blocks refer to those targets.

```liva
motion button {
  layer base {
    @tween(duration: 100)
    opacity: 1 // implicit self
    self, icon {
      @spring(stiffness: 400)
      scale: 1.1
    }
    self { @tween(duration: 200); rotate: 10deg }
    icon { opacity: 0.8 }
  }
}
```

Here both scales use the spring; root rotation uses the 200 ms tween, and both
opacities use the layer's 100 ms tween. A block's timing applies only to its own
properties.

Duplicate members such as `icon, icon` are errors. Overlapping declarations such
as `self, icon { opacity: 1 } icon { opacity: 0 }` are also errors within one
scope. Common styles, individual states, individual transitions, and lifecycle
blocks are separate scopes.

## Conditional layers

Use conditional layers for independent visual conditions. An unconditional layer
is always active, while `layer name when condition` is active whenever its Boolean
condition is true. Several layers can be active together.

```liva
motion button(hovered: boolean, pressed: boolean) {
  layer base { scale: 1 }
  layer hover when hovered { scale: 1.05 }
  layer press when pressed { scale: 0.95 }
}
```

## Stateful layers

Use a stateful layer when a visual state must persist until a transition is
eligible. Each stateful layer is always active, has its own state names, and
requires exactly one `initial` state. Styles directly under the layer are common
to every state. The current state's styles replace common styles per property.
Use `when` on transitions to select the next state. Stateful layers and their
states do not accept their own `when` clauses. To use the destination styles
without overrides, omit the transition body or write `{}`. Put timing and
property overrides inside the transition body.

```liva
motion submission(pending: boolean, completed: boolean) {
  layer feedback {
    opacity: 1

    state idle initial { spinner { opacity: 0 } }
    state loading {
      opacity: 0.5
      spinner { opacity: 1 }
    }
    state success { spinner { opacity: 0 } }

    transition idle -> loading when pending {
      opacity: 0.5 @tween(duration: 150)
    }
    transition loading -> success when completed
  }
}
```

The first transition animates the root opacity to `0.5`. The second needs only
a guard and uses the destination state's styles.

On initialization and on each parameter or reactive input update, the layer
evaluates transitions out of its current state. The last eligible transition in
declaration order wins. A guard that is already true at initialization is eligible.
If nothing matches, the layer keeps its current state. Each layer can advance at
most once per update, and several layers can advance in the same update. A new
input notification is needed to take a further transition. Initial guards resolve
before target binding.

### Sharing transitions and declaring them inside states

List source states separated by commas to share one guard, timing and set of
keyframes. A wildcard (`*`) matches every state in the layer except the
destination. Inside a state, omit the source and start with `transition ->`.
This also works inside a [release handler](interaction.md#release-event-transitions).

```liva
motion walk(selected: boolean, collided: boolean, jumping: boolean) {
  let pointer = drag(target: self)

  layer step {
    state idle initial {
      transition -> walking when jumping
      on pointer.release {
        transition -> walking when !selected
      }
    }
    state walking {}
    state rushing {}
    state fallen {}

    transition idle, walking, fallen -> rushing when selected
    transition * -> fallen when collided
  }
}
```

All forms participate in the same source order, including declarations inside
states and event handlers. If both `selected` and `collided` are true in
`walking`, the last transition wins and the layer enters `fallen`. On the next
update in `fallen`, the wildcard cannot match and `selected` can take the layer
to `rushing`. In the Motion Editor, select the shared declaration once and use
**From** to preview a particular source. Timing and keyframe edits apply to
all its sources.

## Layer cascade and guarded updates

Active layers contribute styles in declaration order. Each later layer can replace
the CSS value of a property contributed by an earlier layer. In the button example,
`press` wins when both conditions are true. Values are resolved per target and
property, so unrelated properties remain active. If no active layer supplies a
property, the original CSS applies. Interpolated values are reevaluated on each
input update.

CSS values and [timing](animation.md#layer-animation-selection) cascade independently. A layer
can replace a value while inheriting an earlier layer's timing.

## CSS ownership

Give Liva exclusive control of authored animation properties. A competing Vue
style binding, CSS transition, or external animation on the same property is
unsupported. When Liva releases a property it still owns, it restores the original
inline value and preserves external edits.

Web Animations construction or playback failures report a diagnostic for the
affected track. Later updates can still be processed.

## Motion preferences

Liva and the Motion Editor use the authored timing even when the operating
system reports `prefers-reduced-motion: reduce`. Changing this preference during
playback leaves the current animation running. If your application relied on
automatic settling, choose an explicit zero-duration tween or `@instant` for
transitions that should finish immediately.
