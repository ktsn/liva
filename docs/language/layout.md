# Layout animation

[Language specification](README.md)

Animate Vue-driven layout changes with `$layout`.

## Supported geometry

Projection reads scroll-neutral layout boxes and accounts for supported 2D
transforms on ancestors. The supported layout is ordinary single-box HTML.
Missing, disconnected, `display: none`, and unsupported boxes settle immediately.
`visibility: hidden` and genuine zero-size boxes still provide geometry.

Fragmented inline boxes, SVG, sticky or fixed positioning, CSS zoom, perspective,
3D transforms, and unresolved transforms are unsupported. Percentage
`translate` uses content dimensions for HTML `content-box` and `fill-box`
and border dimensions for `border-box` and `view-box`. Projection sizes use
border-box dimensions. HTML `stroke-box` transforms are unsupported
because browsers disagree on their percentage reference sizes. Content- or
fill-box rotation, scale, and skew are unsupported when content and border boxes
differ because browser-computed styles can lose the percentage origin needed to
recover the pivot. These cases settle immediately.
Translation alone works in content and fill boxes. Retained `calc()`
expressions that cannot be decoded are unsupported. Very small invertible
scales can amplify browser rounding even when the returned values are fractional.

## Layout configuration

Use `$layout` to animate changes to an element's layout position or visual size
while Vue manages the elements and applies the destination layout. A layout
declaration opts the root or a named target into automatic correction. Liva
writes a temporary `transform` for translation and scaling, so text uses the
destination line breaks throughout the animation.

```liva
motion item(dragging: boolean) {
  layer base {
    $layout: position size @spring(stiffness: 300, damping: 25)
    content { $layout: y height }
  }

  layer dragging when dragging {
    self { $layout: none }
  }
}
```

| Selection                                   | Effect                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------- |
| `position` or individual `x`, `y` axes      | Translate along the selected physical axes, with X increasing rightward and Y downward. |
| `size` or individual `width`, `height` axes | Scale along the selected physical axes. Vue and CSS supply the width and height.        |
| `none`                                      | Disable all automatic correction. It must appear alone.                                 |

Combine axes in any order, with each axis selected once. Empty values, unknown
keywords, and overlapping aliases such as `position x` are errors. An absent
effective selection also disables correction. A later active layer or selected
state replaces all the axes, so overriding `position size` with `position` drops
size correction. Use layers and states to change selection. Interpolation,
controller attachment, and selection keyframes are errors.

A named target with its own `$layout` declaration receives its own correction and
compensation for participating ancestor scales. Descendants that do not participate
scale with their parent.

### Layout timing and transform ownership

Timing cascades independently of the axis selection and follows the
[ordinary timing precedence](animation.md#layer-animation-selection).
Missing timing settles immediately.
A directional transition can override timing with an empty layout track.

```liva
motion panel(expanded: boolean) {
  layer phase {
    $layout: position @spring(duration: 350)
    state closed initial {}
    state open {}

    transition closed -> open when expanded {
      @instant
      $layout ~> {}
    }
  }
}
```

Only a transition from the layer that owns the effective selection can supply
this override. It applies to the update that selects the transition. A later
geometry change resolves current declaration timing again without advancing the
state machine. `enter` and `leave` cannot use `$layout` declarations or tracks.

An effective Liva `transform` declaration, including `transform: none`, disables
automatic projection and child compensation on that target. While projection
owns a target, it overrides its ordinary CSS transform. For example, a stylesheet
rotation can disappear during the layout animation and return when it finishes.
When projection releases a property, Liva restores the original inline declaration
or the latest value from the Vue template. Removing a template declaration clears
its inline value on release. Direct DOM writes to temporarily owned properties
do not supply restoration values. These rules apply to roots and named targets,
including named targets whose Vue styles update independently. Unrelated
declarations keep their ordinary ownership.

Changing a hidden target transform alone does not restart its layout motion.
Changes to the natural containing block of absolute descendants still count as
layout changes. CSS `width`, `height`, `translate`, and `scale` do not disable
projection and have no added continuity guarantee when combined with it.

### Vue-owned layout changes

Liva captures a Motion's layout receivers, including named targets, just before
Vue patches its `v-liva` directive. A receiver without a running projection uses
the geometry at that hook, which can include earlier patches in the same flush.
After Vue patches the DOM and reconciles the bindings, Liva measures the
updated Motions together and applies correction before paint. A nested Motion
participates when its own directive updates. Each Vue application owns its layout transactions.

Enabling layout while changing geometry in the same update uses a fresh
pre-update shape. Initial mount, replacement, missing geometry, and undefined
size ratios settle immediately. Interruption carries the displayed physical
origin, border edges, and velocity into the new destination using current timing.
Disabling layout or dropping an axis releases its correction. Reduced motion
settles immediately.

Projection uses the [supported geometry](#supported-geometry),
including its single-box HTML scope, 2D transforms, and scroll-neutral coordinates.
Singular or unsupported geometry settles. Browser rounding can affect the
recovered positions and sizes. Liva may temporarily fix a participating absolute
child's used logical padding and min/max sizes to preserve its destination text
layout. These adjustments honor writing mode and box sizing and are released
with the transform.

Only active projections recheck their geometry in response to supported signals,
such as receiver or viewport resize, and resource or font loading. A position-only
move from an unrelated DOM edit can go undetected until a supported signal fires.

See the runnable [layout example](../../playground/src/pages/layout-animation.vue).

### Corner and shadow correction

Liva corrects corner radii and box shadows against current, uncorrected CSS
values, including values animated by Liva. Participating children use their
cumulative generated distortion. Radius percentages use the destination border
box. Updates to Vue-bound inline styles and Liva paint effects refresh the
correction while running Liva effects keep their timing. Paint changes from other
sources can go undetected until a supported observation signal fires.

Corner correction preserves the ellipse's local radii under axis scaling before
the browser's overlap reduction. Shear can still distort corners. Shadow offsets
are transformed back through the full generated linear transform. Blur and spread
are divided by the geometric mean of the axis scales, so unequal scaling and
shear can leave residual distortion. If Liva cannot decode or represent a radius
or shadow value, the affected visual keeps its underlying CSS while other
corrections continue. Later CSS values can restore the correction.
