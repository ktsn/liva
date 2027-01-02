mod support;

use liva_compiler::compile;
use support::valid;

#[test]
fn event_blocks_flatten_transitions_in_source_order_with_typed_aliases() {
    let result = valid(
        r#"motion example {
      let pointer = drag(target: self)
      let release = pointer.release
      layer position {
        state closed initial {}
        state half {}
        state open {}
        on release {
          transition closed -> half when true {}
          transition half -> open {}
        }
        transition closed -> open when false {}
        on pointer.release { transition closed -> open when true {} }
      }
    }"#,
    );
    let transitions = &result.definitions[0].layers[0].transitions;

    assert_eq!(transitions.len(), 4);
    assert!(transitions[0].event.is_some());
    assert!(transitions[1].event.is_some());
    assert!(transitions[2].event.is_none());
    assert!(transitions[3].event.is_some());
}

#[test]
fn event_blocks_reject_invalid_input_scope_and_bodies() {
    for body in [
        "layer base { state idle initial {} on true { transition idle -> idle when true {} } }",
        "on pointer.release { transition idle -> idle when true {} } layer base {}",
        "layer base { state idle initial {} on pointer.release { on pointer.release {} } }",
        "layer base { state idle initial {} on pointer.release { opacity: 1 } }",
    ] {
        let result = compile(
            &format!("motion example {{ let pointer = drag(target: self); {body} }}"),
            true,
        );

        assert!(result.definitions.is_empty(), "{body}");
        assert!(!result.diagnostics.is_empty(), "{body}");
    }
}

#[test]
fn misplaced_event_blocks_are_rejected_in_compiled_and_skipped_scopes() {
    for body in [
        "on pointer.release {} layer base {}",
        "unknown { on pointer.release {} } layer base {}",
        "state idle { on pointer.release {} } layer base {}",
        "transition { on pointer.release {} } layer base {}",
        "transition idle -> idle when true { on pointer.release {} } layer base {}",
        "layer base {} enter { on pointer.release {} }",
        "layer base {} leave { self { on pointer.release {} } }",
        "layer base { self { on pointer.release {} } }",
        "layer base { self { unknown { on pointer.release {} } } }",
        "layer base { opacity ~> { on pointer.release {} } }",
        "layer base { state idle initial {} transition idle -> idle when true { on pointer.release {} } }",
        "layer base { state idle initial {} transition { on pointer.release {} } }",
    ] {
        let source = format!("motion example {{ let pointer = drag(target: self); {body} }}");
        let result = compile(&source, true);

        assert!(result.definitions.is_empty(), "{body}");
        let diagnostic = result
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "semantic.event")
            .unwrap_or_else(|| panic!("{body}: {:?}", result.diagnostics));

        assert_eq!(
            &source[diagnostic.range.start..diagnostic.range.end],
            "on pointer.release",
            "{body}"
        );
    }
}

#[test]
fn event_blocks_reject_decorators_and_nontransition_bodies() {
    for event in [
        "on pointer.release { @tween() }",
        "on pointer.release { self { opacity: 1 } }",
        "on pointer.release { state other {} }",
        "on pointer.release { on pointer.release {} }",
    ] {
        let source = format!(
            "motion example {{ let pointer = drag(target: self); layer base {{ state idle initial {{}} {event} }} }}"
        );
        let result = compile(&source, true);

        assert!(result.definitions.is_empty(), "{event}");
        assert!(
            result.diagnostics.iter().any(|diagnostic| {
                diagnostic.code == "semantic.event"
                    && diagnostic.message
                        == "on blocks accept only let, transition, and event declarations without a block decorator"
            }),
            "{event}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn empty_event_blocks_validate_their_expression_without_transitions() {
    for event in ["true", "unknown", "1", "pointer.offset"] {
        let source = format!(
            "motion example {{ let pointer = drag(target: self); layer base {{ state idle initial {{}} on {event} {{}} }} }}"
        );
        let result = compile(&source, true);

        assert!(result.definitions.is_empty(), "{event}");
        let diagnostic = result
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "semantic.expression")
            .expect("Expected an invalid event expression");
        assert_eq!(&source[diagnostic.range.start..diagnostic.range.end], event);
    }
}

#[test]
fn empty_event_blocks_accept_typed_event_aliases() {
    valid(
        "motion example { let pointer = drag(target: self); let release = pointer.release; layer base { state idle initial {} on release {} } }",
    );
}

#[test]
fn targets_named_on_remain_valid_in_style_and_animation_scopes() {
    for body in [
        "layer base { on { opacity: 1 } }",
        "layer base { state idle initial { on { opacity: 1 } } }",
        "layer base { on { opacity: 1 } } enter { @tween(); on { opacity: 0 } } leave { @tween(); on { opacity: 0 } }",
        "layer base { on { opacity: 1 } state idle initial {} state open {} transition idle -> open when true { @tween(); on { opacity: 0 } } }",
    ] {
        let result = valid(&format!("motion example {{ {body} }}"));

        assert!(
            result
                .mappings
                .as_ref()
                .is_some_and(|mappings| mappings.keys().any(|path| path.contains("/target/on"))),
            "{body}"
        );
    }
}

#[test]
fn shared_and_state_local_transitions_keep_source_order() {
    let result = valid(
        r#"motion walk(jumping: boolean) {
        let pointer = drag(target: self)
        layer step {
            transition * -> falling when false {}
            state grounded initial {
                transition -> airborne when jumping {}
                on pointer.release {
                    transition -> falling when !jumping {}
                    transition -> grounded {}
                }
            }
            state airborne {}
            state falling {}
            transition falling, /* also */ airborne -> grounded when true {}
        }
    }"#,
    );

    let transitions = serde_json::to_value(&result.definitions[0].layers[0].transitions).unwrap();
    let items = transitions.as_array().unwrap();

    assert_eq!(items.len(), 5);
    assert_eq!(items[0]["from"], "*");
    assert_eq!(items[1]["from"], "grounded");
    assert_eq!(items[1]["to"], "airborne");
    assert_eq!(items[2]["from"], "grounded");
    assert_eq!(items[2]["to"], "falling");
    assert!(items[2]["event"].is_object());
    assert_ne!(items[2]["when"], items[3]["when"]);
    assert_eq!(items[4]["from"], serde_json::json!(["falling", "airborne"]));
}

#[test]
fn release_notifications_support_guards_and_share_scope_with_transitions() {
    let result = valid(
        r#"motion example {
          let pointer = drag(target: self)
          layer position {
            state closed initial {
              on pointer.release {
                let far = pointer.offset.x > 80
                transition -> open when far {}
                event released
                event opened when far
              }
            }
            state open {}
            on pointer.release { event moved when pointer.offset.x != 0 }
          }
          layer logging {
            on pointer.release { event recorded }
          }
        }"#,
    );

    let definition = serde_json::to_value(&result.definitions[0]).unwrap();
    let position = &definition["layers"][0];
    let events = position["occurrences"].as_array().unwrap();

    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["name"], "released");
    assert_eq!(events[0]["state"], "closed");
    assert!(events[0].get("when").is_none());
    assert_eq!(events[1]["name"], "opened");
    assert_eq!(events[1]["event"], position["transitions"][0]["event"]);
    assert_eq!(events[1]["when"], position["transitions"][0]["when"]);
    assert_eq!(events[2]["name"], "moved");
    assert!(events[2].get("state").is_none());
    assert_eq!(
        definition["layers"][1]["occurrences"][0]["name"],
        "recorded"
    );
}

#[test]
fn release_notifications_reject_invalid_names_and_non_boolean_guards() {
    for body in [
        "event",
        "event when true",
        "event bad name",
        "event done when 1",
        "event done when missing",
    ] {
        let source = format!(
            "motion example {{ let pointer = drag(target: self); layer base {{ state idle initial {{}} on pointer.release {{ {body} }} }} }}"
        );
        let result = compile(&source, true);

        assert!(result.definitions.is_empty(), "{body}");
        assert!(
            result
                .diagnostics
                .iter()
                .any(|d| matches!(d.code.as_str(), "semantic.event" | "semantic.expression")),
            "{body}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn release_notifications_can_fire_without_a_transition() {
    let result = valid(
        r#"motion example {
          let pointer = drag(target: self)
          layer logging {
            on pointer.release {
              event released
              event moved when pointer.offset.x > 0
            }
          }
        }"#,
    );

    let definition = serde_json::to_value(&result.definitions[0]).unwrap();
    let events = definition["layers"][0]["occurrences"].as_array().unwrap();

    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["name"], "released");
    assert_eq!(events[1]["name"], "moved");
    assert!(events[1]["when"].is_object());
}
