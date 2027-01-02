# Reactive inputs and property controllers

[Language specification](README.md)

Observe browser interactions or elapsed time in a motion. Use property controllers
to turn input changes into movement and release events to choose a destination.

## Reactive inputs

### Drag input

`drag(target: self)` tracks the primary pointer when its main button is pressed.
Pass a target variable such as `self` or `thumb`. The target argument has target
type, so a string containing the name is invalid. Set
`touch-action: none` on draggable elements in your application CSS.

| Member                    | Value                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `active`                  | Boolean indicating an active drag.                                                                                              |
| `offset.x` and `offset.y` | Pixel displacement from the current pointer-down. It resets on the next pointer-down and retains the last offset after release. |
| `released`                | Boolean that becomes true after a successful pointer-up publishes its final offset. It stays true until the next pointer-down.  |
| `release`                 | Event emitted once for each successful pointer-up. See [release event transitions](#release-event-transitions).                 |

Cancellation and lost capture end the gesture with `released: false` and emit no
release event. Target replacement and disposal remove the listeners and release
pointer capture.

### Browser interaction input

`interaction(target: self)` exposes the target's browser-managed interaction
state. Each Boolean reports whether the element matches the corresponding
pseudo-class.

| Member         | Browser pseudo-class |
| -------------- | -------------------- |
| `hover`        | `:hover`             |
| `active`       | `:active`            |
| `focus`        | `:focus`             |
| `focusVisible` | `:focus-visible`     |
| `focusWithin`  | `:focus-within`      |

```liva
motion button(disabled: boolean) {
  let ui = interaction(target: self)

  layer base { scale: 1 }
  layer hover when ui.hover && !disabled { scale: 1.05 }
  layer press when ui.active && !disabled { scale: 0.95 }
  layer focus when ui.focusVisible { outline-width: 2px }
}
```

Pass application state such as `checked`, `selected`, or `disabled` as parameters.
Guard disabled hover and press styles explicitly because a disabled element may
still match `:hover`. Keyboard, touch, and pen activation follow the browser's
native CSS behavior. `active` therefore reflects `:active` even when a device's
pressed state differs.

Liva reads the initial snapshot when the target binds, before initial styles settle.
Pointer, mouse, focus, keyboard, click, capture, visibility, and window focus
events trigger an immediate check and one coalesced check on the next animation
frame to observe browser default actions. Only changed snapshots notify. A style
change or scrolling under a stationary pointer can change a match without a
trigger. The value catches up on the next observed event. Each instance has its
own subscription. Replacement and disposal clean up listeners and pending
checks. `interaction` and `drag` can observe the same target.

### Scoped timers

`timeout(duration: number)` starts when its scope becomes active. Its
`elapsed` event fires once after the specified delay in milliseconds. The
duration must be finite and nonnegative. Even zero schedules a later task.

```liva
state success {
  let feedback = timeout(duration: 1500)
  on feedback.elapsed { transition -> idle }
}
```

Changing the duration starts a fresh delay from that update, even after
expiry. An unchanged duration preserves the deadline. If no guard matches
when the timer fires, the occurrence is consumed. Later guard changes do
not replay it.

Leaving the scope cancels pending work. Reentry starts a fresh timer.
Target replacement, hot reload, and disposal invalidate pending deliveries.
In the async submit example, leaving the feedback state for a retry cancels
its timer while Vue continues to own the request and its outcome.

## Property controllers and release events

Use `link` with `:=` to control a CSS property with changes in an input.
Here, dragging the root horizontally changes its width from the width it had
when the drag started.

```liva
motion resize {
  let pointer = drag(target: self)

  layer base { width: 160px }

  layer resizing when pointer.active {
    width := link(input: pointer.offset.x)
  }
}
```

This form takes one number and returns a scalar controller. Use it with
`width`, `height`, `inline-size`, `block-size`, physical and logical inset
longhands, or scalar `rotate`.

Map a number to one axis of `translate` by passing `component: "x"` or
`component: "y"`.

```liva
translate := link(input: pointer.offset.x, component: "x")
```

To control both axes of `translate`, pass a record with numeric `x` and `y`
fields, such as the drag offset.

```liva
translate := link(input: pointer.offset)
```

An input delta of one moves the property by one CSS pixel or degree before
applying `sensitivity`, which defaults to `1` and can be negative. Translate
uses CSS pixels and preserves captured Z and any unmapped axis. Convert
viewport input explicitly if the property needs deltas in local coordinates.

A component expression must have a type whose possible values are all `"x"` or
`"y"`. For example, `link(input: distance, component: axis)` accepts a parameter
declared as `axis: "x" | "y"`. Either value can initialize a controller. Changing
it during that controller's lifetime causes a runtime diagnostic and retains
the last valid state.

Every controller, including a controller created in `let`, must attach to exactly
one target/property pair. Repeating the attachment in different layers or states
is valid at that same pair. Aliases refer to the original controller. Separate
inline calls create separate controllers. Unattached controllers, attachment to
multiple addresses, and input feedback cycles are compile errors. The compiler
checks that `:=` receives a controller. Use the property and input combinations
above to get a working runtime binding.

### Holding the displayed value

Use `hold()` in a lower layer to keep a property where an animation ends or is
interrupted. The higher layer uses ordinary property timing. Turning off
`moving` halfway through a linear step from (100, 20) CSS px holds (120, 30).
Turning it off after landing holds (140, 40).

```liva
motion walk(moving: boolean, x: number, y: number) {
  let position = hold()

  layer standing {
    body {
      translate := position
      --step-x: ${position.value.x}
      --step-y: ${position.value.y}
    }
  }

  layer step when moving {
    body {
      translate: ${x + 40}px ${y + 20}px @tween(duration: 400, easing: linear)
    }
  }
}
```

While standing, read the latest `--step-x` and `--step-y` numbers once from the
body's computed style. Pass them as `x` and `y` when starting the step and keep
them fixed until it ends. Using `position.value.x + 40` directly as a destination
would move that destination whenever another update samples the animation.

Each time `hold()` takes control, it captures the displayed value before the old
effect is canceled. It keeps that value until it yields control or loses the
receiver. While another layer owns the property, the controller remains attached.
Updates and explicit reads sample the displayed value without polling. Replacing
the target starts a fresh session. Disposal restores the prior inline styles.

| Property                                                                   | Type of `value` and `velocity` | Units of `value` |
| -------------------------------------------------------------------------- | ------------------------------ | ---------------- |
| `translate`                                                                | Numeric `x`, `y`, `z` fields   | CSS pixels       |
| `scale`                                                                    | Numeric `x`, `y`, `z` fields   | Ratios           |
| Scalar `rotate`                                                            | Number                         | Degrees          |
| `opacity`                                                                  | Number                         | Unitless         |
| Width, height, inline and block size, physical and logical inset longhands | Number                         | CSS pixels       |

`hold()` has no changing input, so its velocity is always zero on every axis,
including when it yields to a spring. For an absent, unrendered or unreadable
receiver, `attached` is false and every value component is zero. Ordinary styles
apply until the property can be read. A visible but undecodable value produces a
controller diagnostic.

### Controller position and velocity

If you grab a card while it is animating at `translate: 40px 0`, dragging
12 px farther to the right moves it to `52px 0` at the default sensitivity.
The drag starts from the position you see on screen.

When a controller takes over, it captures the displayed property value `P0` and
current input `I0`. It then applies `P0 + (input - I0) * sensitivity` immediately.
Acquiring control or changing sensitivity establishes a new baseline from the
displayed value. Ordinary input updates preserve the baseline. When control ends,
the destination comes from the current ordinary layers. To keep a resized value,
commit it in application state.

| Member     | Meaning                                                                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`    | Displayed property value, or the proposed control position during input evaluation.                                                                   |
| `velocity` | Rate of committed input changes after sensitivity and axis mapping, in CSS pixels or degrees per millisecond. Unmapped axes have zero input velocity. |
| `attached` | Whether the controlled property is available on a rendered target.                                                                                    |

The scalar controller's position and velocity are numbers. The translate
controller exposes `x`, `y`, and `z` for each. Updates and explicit snapshot reads
refresh these values without animation-frame polling. The velocity reflects input
and can differ from displayed motion when CSS constrains the property or when
another effect animates it. Acquisition and sensitivity changes reset input
history. Expired movement reads as zero even if the input value has stayed the same.

If the target is absent, detached, or unrendered, `value` falls back to the mapped
input and `attached` is false. Target availability alone does not publish a
snapshot, and input velocity continues to update independently. If a visible
property cannot be decoded, binding or control reports a deduplicated diagnostic
and preserves ordinary presentation until recovery. Invalid or non-finite input
retains the last committed state.

### Release event transitions

Use `on pointer.release { ... }` in a [stateful layer](layers.md#stateful-layers)
or inside one of its states to choose a transition on each successful pointer-up. A guard reads the final
position and input velocity, which lets you choose a destination using both how
far and how fast the element was dragged.

```liva
motion swipe {
  let pointer = drag(target: self)
  let movement = link(input: pointer.offset.x, component: "x")
  let projected = movement.value.x + movement.velocity.x * 200

  @spring(stiffness: 300, damping: 25)
  layer position {
    translate: 0 0
    state closed initial {}
    state open { translate: 96px 0 }

    on pointer.release {
      transition closed -> open when projected > 48
      transition open -> closed when projected <= 48
    }
  }

  layer dragging when pointer.active { translate := movement }
}
```

Here, the projection looks 200 ms ahead and uses 48 px as the decision threshold.
Those two values are part of the example's snap behavior.

An `on` block accepts an event expression, including an alias. Inside the block,
combine local `let` bindings, transitions, and [notifications to Vue](vue.md#motion-events).
Each transition or notification can have its own Boolean guard. A handler in an
active layer without states can also send notifications. Nested event blocks and
arbitrary callbacks are unsupported.

Each occurrence supplies one snapshot to all layers. Event and ordinary
transitions share the same source order, and the last eligible transition from
each layer's starting state wins. Occurrences are processed in order without
coalescing. Unmatched events are discarded. Mount, reconnection, target
replacement, hot reload, and disposal never replay past releases.

The pointer-up input is applied to the previously active controller before any
release guard runs. All guards see that terminal control position and input
velocity. After transition selection, the released property can carry that
velocity into an [endpoint-only spring](animation.md#automatic-spring-momentum).

### Property completion

Use `on target.property.finished` to react to the end of a tween or the
settling of a spring. Use `self` for a root property. The target must declare
the named CSS property in a layer or state. Its name must be a valid
[expression member](README.md#syntax-and-recovery), such as `background-color`.
Custom properties such as `--progress` cannot appear in a completion reference.

As with release events, you can
group the reference with parentheses or name it with a binding. For example,
`let landed = body.translate.finished` lets you write `on landed { event arrived }`.
The binding keeps the same target and property even if an inner scope uses the
same name for another target.

```liva
motion step(jump: boolean) {
  layer movement {
    state grounded initial {
      body { translate: 0px }
    }
    state airborne {
      body { translate: 40px 20px @tween(duration: 300) }
      on body.translate.finished {
        transition -> landed
        event arrived
      }
    }
    state landed { body { translate: 40px 20px } }
    transition grounded -> airborne when jump
  }
}
```

The final value is applied before the handler runs. An explicit `@instant`,
a zero-duration tween, or a new request with identical start and end values
queues completion after the update commits. Intermediate keyframes still play
when the endpoints match. Unchanged declarations do not request playback again.

A replacement request supersedes the previous one. Cancellation, target
replacement, and disposal discard pending completions. Each property finishes
independently, so a handler does not wait for other properties or targets.

### State and layer completion

Use `on finished` to wait for all outstanding playback in one state or layer.
For example, a card can signal when its closing animation lands, even if its
duration changes.

```liva
motion card(open: boolean, duration: number) {
  let done = finished

  layer visibility {
    state opened initial { opacity: 1 }
    state closing {
      opacity: 0 @tween(duration: duration)
      on done {
        transition -> closed
        event landed
      }
    }
    state closed { opacity: 0 }

    transition opened -> closing when !open
    transition closing -> opened when open
    transition closed -> opened when open
  }
}
```

`finished` is a built-in event value. The location of the `on` block sets the
scope, even when you use an alias. Here `on done` waits for properties declared
in `closing`. An `on done` directly in `visibility` would also wait for the
layer's common properties. Each motion instance tracks its own winning CSS
declarations across targets. A [property completion](#property-completion)
still fires independently.

Each new playback request joins the outstanding group. When the last tween
ends or spring settles, the group emits once. A later batch can finish again
in the same state. Retargeting replaces the old request. Reopening the card
leaves `closing` and discards its pending event. Cancellation, target replacement
and disposal never count as completion.

An empty state, an unchanged update, or a CSS change without effective timing
makes no request. Use `@instant` or a zero-duration tween for an immediate
request. It finishes after the update commits and still waits for any other
playback in the group. [Reduced motion](layers.md#motion-preferences) keeps
authored timing unless your application selects a shorter duration.

Use `timeout()` for a fixed delay. Use [enter and leave](vue.md#enter-and-leave)
for DOM removal or hiding. Update application data when the action occurs,
even if visual follow-up must wait. Avoid cycles that start new playback on
every completion. The [event chain limit](vue.md#notify-on-each-occurrence)
only stops immediate cycles.
