# Language specification

Liva defines how Vue elements change appearance in response to application state,
browser input, and DOM changes. Write a `motion` in a Vue single-file component's
`<liva>` block to declare the styles that apply in each situation and the timing
for changes between them. Vue owns the elements and application state.

- [Layers and state transitions](layers.md) for targets, states, and the CSS cascade.
- [Animation timing and keyframes](animation.md) for decorators, easing, and spring momentum.
- [Reactive inputs and property controllers](interaction.md) for browser input, timers, and drag release.
- [Vue lifecycle and events](vue.md) for element presence and events sent to Vue.
- [Layout animation](layout.md) for `$layout`.

## A motion in Vue

This switch passes its checked state to Liva. The base layer sets the thumb's
position and animation timing. When `checked` is true, the later layer changes
the position. The thumb uses the base timing in both directions.

```vue
<script setup>
import { ref } from 'vue'

const checked = ref(false)
</script>

<template>
  <button
    v-liva:toggle="{ checked }"
    type="button"
    role="switch"
    :aria-checked="checked"
    @click="checked = !checked"
  >
    Wi-Fi
    <span v-liva-target:thumb class="thumb" aria-hidden="true">●</span>
  </button>
</template>

<style scoped>
.thumb {
  display: inline-block;
}
</style>

<liva lang="liva">
motion toggle(checked: boolean) {
  layer base {
    thumb { @tween(duration: 180, easing: easeOut); translate: 0 0 }
  }

  layer checked when checked {
    thumb { translate: 16px 0 }
  }
}
</liva>
```

The argument to `v-liva` names the motion. The directive's value supplies its
parameters, and `v-liva-target:thumb` binds the target named `thumb`. Initial layer
styles settle immediately. See the [Vue setup instructions](../../README.md#vue-integration)
and the complete [switch component](../../playground/src/components/Toggle.vue).

## Motions

A `motion` is a named definition for a group of related animations.

### Parameters

Name each parameter and its [type](#built-in-types) as `name: type`. Separate
parameters with commas. A trailing comma is optional.

```liva
motion progress(value: number, enabled: boolean) {
  layer base { opacity: 0 }
  layer visible when enabled { opacity: ${value} }
}
```

A motion without parameters can omit the parentheses or use `()`.

Each motion instance receives a complete parameter object on creation, on
updates, and on definition replacement. Unknown top-level names, missing parameters,
incorrect types, non-finite numbers, and values outside a declared string set
cause an error. An invalid initial input rejects creation. An invalid update
reports a runtime diagnostic and retains the previous valid parameters, derived
values, and presentation together. The same retention applies when evaluating
a new input produces an error.

### Let bindings

Use `let name = expression` to name a derived value. The compiler infers its type.

```liva
let doubled = value * 2
```

Bindings may refer to parameters, targets, and other bindings, including later
declarations. Cycles are compile errors. When parameters or reactive sources
change, Liva evaluates bindings in dependency order before conditions and CSS
templates.

A nested block can use enclosing names and shadow them with its own declarations.
Each name can be declared once per scope. Siblings and parents cannot read a
child's locals. Activation conditions, event headers and transition guards see
the enclosing scope, since they run before the body starts.

```liva
motion walk(scale: number, jumping: boolean) {
  let baseHeight = 10

  layer step {
    let height = baseHeight * scale
    state grounded initial {}

    state airborne {
      let jumpHeight = height * 1.2
      sprite { translate: 0 ${-jumpHeight}px }
      transition -> grounded when !jumping {}
    }

    transition grounded -> airborne when jumping {}
  }
}
```

Each instance owns its bindings. For example, changing `scale` while airborne
updates `jumpHeight`. Leaving and reentering a scope creates fresh bindings.
An invalid update discards candidate resources and keeps the accepted input
and presentation.

| Scope             | Created                 | Released                   |
| ----------------- | ----------------------- | -------------------------- |
| Motion            | Instance initialization | Disposal                   |
| Layer             | Activation              | Deactivation               |
| State             | Entry                   | Exit                       |
| Transition        | Start                   | Completion or interruption |
| `on`              | Event delivery          | End of handling            |
| `enter` / `leave` | Playback start          | Completion or interruption |

A transition reads its source state and event handler as they were when it
started. Even a transition back to the same state creates fresh state locals.
During playback, transition locals can react to their own subscriptions and
changes in motion or layer inputs. A change to the resulting timing or
keyframes updates playback. Unrelated inputs leave the running track alone.

## Built-in types

| Parameter type           | Example annotation                 |
| ------------------------ | ---------------------------------- |
| Number                   | `progress: number`                 |
| Boolean                  | `enabled: boolean`                 |
| String                   | `label: string`                    |
| Single string literal    | `axis: "x"`                        |
| Union of string literals | `position: "start" \| 'end'`       |
| Object                   | `offset: { x: number, y: number }` |

String literal types use the [expression string rules](#syntax-and-recovery).
Each member of a union is quoted. Comments and whitespace may surround the `|`
separators. Empty strings and Unicode are supported.

A quoted value has the literal type of its decoded text. A union represents the
set of its decoded members regardless of order or duplication. A literal or union
satisfies another string constraint when all its possible values are allowed by
that constraint. Both also satisfy `string`. A general `string` satisfies only the
unconstrained string type. Parentheses and aliases preserve literal and union
types, so you can pass constrained parameters through `let` bindings to built-in
options.

### Object types

Declare related inputs as a single parameter. Each property is required and
has its own type, which can itself be an object. Separate properties with a
comma or a line break. A trailing comma is allowed. Semicolons are invalid,
including after the last property.

```liva
motion move(options: {
  offset: { x: number, y: number }
  enabled: boolean
  axis: "x" | "y",
}) {
  let distance = options.offset.x
  layer base { translate: 0px }
  layer active when options.enabled { translate: ${distance}px }
}
```

Use unique identifier names. Each declared property must belong directly to
the input object. Liva copies the declared properties on update and ignores
extra properties inside the object. If a value is missing or invalid, the
diagnostic identifies its path, such as `options.offset.x`. Object types can
nest up to 64 levels.

## Expressions and CSS templates

### Literals

Write finite decimal numbers, Booleans, and strings. Strings use single or double
quotes.

```liva
let distance = 12.5
let enabled = true
let label = "Open"
```

### Object literals

Group values in braces as comma-separated `name: expression` entries. Each
name must be a unique identifier. A trailing comma is optional.

```liva
let config = { property: "value", offset: { x: distance * 2, y: 0 } }
let selected = config.property
let horizontal = config.offset.x
```

Each property keeps its expression's inferred type. Here, `selected` has the
literal type `"value"` and `horizontal` has type `number`. Read a property with
dot notation on a binding. To include a controller's current reading, store
`controller.value`. Keep the controller itself in its own binding so Liva can
track its property attachment.

When a property has the same name as a variable in scope, you can write the
name once. Here, `x` is shorthand for `x: x`.

```liva
let x = 10
let y = 20
let point = { x, top: y }
```

### References and member access

Refer to a parameter, target, or binding by name. Use `.` to read a member of a
value returned by a built-in, such as the horizontal offset of a drag. Here,
`distance` refers to the binding in the previous example.

```liva
let limit = distance
let pointer = drag(target: self)
let dragging = pointer.active
let horizontal = pointer.offset.x
```

Parameters, motion-level `let` bindings, and targets share a scope regardless
of declaration order. Each name can declare one variable. Referencing the same
target in several layers or states uses the same variable.

Built-in functions and easing constants are in the enclosing scope. A motion
declaration can shadow them. With `let tween = 1`, a reference to `tween` reads the
number and `tween()` is invalid. Functions cannot be used as values. The target
name `self` is reserved.

### Function calls

Pass arguments by name. Calls allow a trailing comma and use built-in signatures.

```liva
let quick = tween(duration: 180, easing: easeOut)
```

Ordinary call results are reused while arguments stay the same. Reactive
built-ins such as `drag` can publish new values even when their arguments stay
the same. Define calls that subscribe to reactive input in `let` initializers.

### Numeric functions

Use the `math` namespace for distances, directions, and bounds. Every argument
and result is a `number`. Angles are in radians, and `math.pi` is π.

```liva
let distance = math.hypot(x: dx, y: dy)
let heading = math.atan2(y: dy, x: dx)
let degrees = heading * 180 / math.pi
let progress = math.clamp(value: distance / 100, min: 0, max: 1)
```

| Signature                              | Result                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `math.abs(value: x)`                   | Absolute value                                                          |
| `math.min(a: x, b: y)`                 | Smaller of two numbers                                                  |
| `math.max(a: x, b: y)`                 | Larger of two numbers                                                   |
| `math.clamp(value: x, min: a, max: b)` | `Math.max(a, Math.min(b, x))`, so equal or reversed bounds return `a`   |
| `math.floor(value: x)`                 | Greatest integer at or below `x`                                        |
| `math.ceil(value: x)`                  | Smallest integer at or above `x`                                        |
| `math.round(value: x)`                 | Nearest integer, with ties toward positive infinity (`-1.5` gives `-1`) |
| `math.sqrt(value: x)`                  | Square root                                                             |
| `math.hypot(x: dx, y: dy)`             | Two-dimensional distance from the origin                                |
| `math.sin(angle: theta)`               | Sine                                                                    |
| `math.cos(angle: theta)`               | Cosine                                                                  |
| `math.tan(angle: theta)`               | Tangent                                                                 |
| `math.atan2(y: dy, x: dx)`             | Signed angle from the positive x-axis to the vector `(dx, dy)`          |

The functions follow JavaScript `Math` semantics. A non-finite result, such as
the square root of a negative number, fails evaluation. On update the motion
keeps its last valid presentation. A local declaration named `math` shadows
the entire namespace.

### Random samples

`math.random()` returns a number between 0 and 1, including both endpoints.
`math.random(min: a, max: b)` includes both numeric bounds and returns `a` when
`a >= b`.

Each call draws independently when its enclosing scope starts. The sample lasts
until a bound changes or the scope ends. Reentering the scope draws again.
Use one binding to share a sample across several expressions.

```liva
state airborne {
  let height = math.random(min: 8, max: 12)
  let adjustedHeight = height * scale
  sprite { translate: 0 ${-adjustedHeight}% }
}
```

Changing `scale` during this step updates the translation while preserving
`height`. A new visit to `airborne` samples a new height.

### Operators and grouping

Operators use their usual precedence. Use parentheses to group an expression.
In this example, the addition happens before multiplication.

```liva
let travel = (distance + 2) * 3
let farEnough = dragging && travel > 30
```

| Operation  | Operators                   | Operand types         |
| ---------- | --------------------------- | --------------------- |
| Arithmetic | `+ - * / %` and unary `+ -` | Numbers               |
| Ordering   | `< <= > >=`                 | Matching scalar types |
| Equality   | `== !=`                     | Matching scalar types |
| Logic      | `&&`, `\|\|`, and unary `!` | Booleans              |

`==` and `!=` compare matching scalar types without coercion.

All string types share the same comparison rules, so a literal, a union, and a
general string can be compared with one another. Expressions have no assignments,
computed member access, array literals, or implicit conversions.

### CSS templates

A CSS declaration retains ordinary CSS syntax. Use `${pointer.offset.x}` to
insert a scalar expression, and write any CSS units outside the interpolation.
Custom properties use the same syntax as other CSS properties.

```liva
translate: ${pointer.offset.x}px ${pointer.offset.y}px
```

Non-finite arithmetic results report a runtime diagnostic. Liva delegates CSS
validation and interpolation to the browser's CSS and Web Animations
implementations. Unsupported CSS may have no visible effect and produce no
diagnostic. Overlapping CSS shorthands, longhands, and transform properties
follow browser rules.

## Syntax and recovery

Separate declarations with a newline or semicolon. Balanced CSS groups and
structural headers can span lines. The syntax supports `//` and `/* */`
comments. Block nesting is limited to 64 levels.

Motion, layer, state, variable, function, and expression member names follow
`[A-Za-z_][A-Za-z0-9_-]*`. CSS property names also allow custom properties.
A hyphen within a name is part of the identifier, so write binary subtraction
with spaces on both sides as in `max - min`. Unary minus works in `-1` and
`-value`. Unit-bearing tokens such as `20px` and `100ms` are CSS text. Liva
arithmetic works on unitless numbers.

Expression strings decode `\n`, `\r`, `\t`, `\\`, `\'`, and `\"`.
Other escapes produce diagnostics. CSS strings pass their escapes to the
browser as written. Quote URLs, including inside `url()`, as in
`url("https://example.com/image.png")` or `url("image.png")`.

If an interpolation is missing its closing `}`, recovery stops at an unquoted
newline so later declarations can still be diagnosed. Definitions with errors
do not run. During development, invalid source edits retain the last valid
definition. In production, any compile error fails the build.
