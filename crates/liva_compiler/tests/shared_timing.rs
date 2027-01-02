mod support;

use liva_compiler::compile;
use support::valid;

#[test]
fn shared_timing_preserves_all_scopes_and_transition_expressions() {
    let source = "motion sample(active: boolean) {
      let quick = tween(duration: 150)
      layer base {
        @quick
        body { @tween(duration: 200); opacity: 1 @spring(duration: 300) }
        state idle initial { @quick }
        state on { @spring(stiffness: 500); body { opacity: 0.5 } }
        transition idle -> on
          when active { @spring(duration: 400); body { @quick; opacity ~> { @tween(duration: 500); 50%: 0.8 @stepStart } } }
        transition on -> idle
          when !active { @quick }
      }
      enter { @quick; body { opacity: 0 } }
      leave { @spring(duration: 300); body { opacity: 0 } }
    }";
    let compiled = valid(source);
    let definition = &compiled.definitions[0];
    let layer = &definition.layers[0];

    assert!(layer.timing_expression.is_some());
    assert!(layer.targets[0].timing_expression.is_some());
    assert!(
        layer.targets[0].properties[0]
            .css()
            .unwrap()
            .timing_expression
            .is_some()
    );
    assert!(
        layer
            .states
            .iter()
            .all(|state| state.timing_expression.is_some())
    );
    assert!(
        layer
            .transitions
            .iter()
            .all(|transition| transition.transition.timing_expression.is_some())
    );
    assert!(layer.transitions[1].transition.targets.is_empty());
    assert!(
        definition
            .enter
            .as_ref()
            .unwrap()
            .timing_expression
            .is_some()
    );
    assert!(
        definition
            .leave
            .as_ref()
            .unwrap()
            .timing_expression
            .is_some()
    );
}

#[test]
fn style_tracks_accept_shared_timing_without_flattening_its_origin() {
    for source in [
        "motion sample { layer base { @tween(); body { opacity ~> { 50%: 0.5; 100%: 1 } } } }",
        "motion sample { layer base { state idle initial { @tween(); body { opacity ~> { 50%: 0.5; 100%: 1 } } } } }",
    ] {
        valid(source);
    }

    let result = valid("motion sample { layer base { body { @tween(); opacity: 1 } } }");
    let target = &result.definitions[0].layers[0].targets[0];

    assert!(target.timing_expression.is_some());
    assert!(
        target.properties[0]
            .css()
            .unwrap()
            .timing_expression
            .is_none()
    );
}

#[test]
fn unsupported_positions_and_mismatched_shared_types_are_rejected() {
    for source in [
        "motion sample { @tween(); layer base {} }",
        "motion sample { let value @tween() = 1; layer base {} }",
        "motion sample { event @tween() done when true; layer base {} }",
        "motion sample { layer base { @easeOut } }",
        "motion sample { layer base { state idle initial { @true } } }",
        "motion sample { layer base { state idle initial {} transition idle -> idle when false { @stepEnd } } }",
        "motion sample { layer base { body { opacity: 1 } } enter { @easeOut; body { opacity: 0 } } }",
        "motion sample { layer base @tween() @spring() {} }",
    ] {
        let result = compile(source, true);

        assert!(
            result
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.severity == "error"),
            "{source}"
        );
    }
}

#[test]
fn standalone_timing_has_one_owner_regardless_of_declaration_order() {
    let mut outputs = vec![];
    for body in [
        "@tween(duration: 150)\nopacity: 1\nscale: 1.2",
        "opacity: 1\n@tween(duration: 150)\nscale: 1.2",
        "opacity: 1\nscale: 1.2\n@tween(duration: 150)",
    ] {
        let result = valid(&format!("motion sample {{ layer base {{ {body} }} }}"));
        let layer = &result.definitions[0].layers[0];

        assert!(layer.timing_expression.is_some());
        assert!(
            layer
                .targets
                .iter()
                .all(|target| target.timing_expression.is_none())
        );
        assert!(
            layer.targets[0].properties.iter().all(|property| property
                .css()
                .unwrap()
                .timing_expression
                .is_none())
        );
        outputs.push(serde_json::to_value(layer).unwrap());
    }

    assert!(outputs.windows(2).all(|pair| pair[0] == pair[1]));
}

#[test]
fn optional_transition_bodies_preserve_timing_ownership() {
    for separator in [";", "\n", "\r\n"] {
        for body in ["", " {}", "\n{ @instant }"] {
            let source = format!(
                "motion demo {{ layer base {{ state a initial {{}} state b {{}}
                 transition a -> b when true{body}{separator}@tween(duration: 150)
                 transition b -> a when false }} }}"
            );
            let compiled = valid(&source);
            let layer = &compiled.definitions[0].layers[0];

            assert!(layer.timing_expression.is_some());
            assert_eq!(layer.transitions.len(), 2);
            assert_eq!(
                layer.transitions[0].transition.timing_expression.is_some(),
                body.contains("@instant")
            );
            assert!(layer.transitions[1].transition.timing_expression.is_none());
        }
    }
}

#[test]
fn transition_timing_is_invalid_outside_the_body_on_the_same_line() {
    for header in [
        "@instant transition a -> b when true",
        "transition a -> b @instant when true",
        "transition a -> b when true @instant",
        "transition a -> b when true @instant {}",
    ] {
        let source = format!(
            "motion demo {{ layer base {{ state a initial {{}} state b {{}} {header} }} }}"
        );

        assert!(!compile(&source, true).diagnostics.is_empty(), "{header}");
    }
}
