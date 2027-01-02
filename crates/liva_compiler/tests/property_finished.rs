mod support;

use liva_compiler::compile;
use support::valid;

#[test]
fn property_completions_resolve_root_and_named_targets_across_layers() {
    valid(
        r#"motion walk {
          layer phase {
            state idle initial {}
            state step {}
            on body.translate.finished { transition step -> idle }
            on self.opacity.finished { transition idle -> step }
          }
          layer pose {
            opacity: 1 @instant
            body { translate: 40px 20px @tween(duration: 100) }
          }
        }"#,
    );
}

#[test]
fn completion_references_must_name_a_declared_property_on_the_right_target() {
    for reference in [
        "missing.translate.finished",
        "body.opacity.finished",
        "self.translate.finished",
        "body.translate.finish",
        "body.translate",
    ] {
        let result = compile(
            &format!(
                "motion walk {{
                  layer pose {{
                    opacity: 1
                    body {{ translate: 40px 20px }}
                    state idle initial {{}}
                    state step {{}}
                    on {reference} {{ transition step -> idle }}
                  }}
                }}"
            ),
            true,
        );

        assert!(result.definitions.is_empty(), "{reference}");
        assert!(!result.diagnostics.is_empty(), "{reference}");
    }
}

#[test]
fn completion_aliases_keep_the_receiver_across_nested_scopes() {
    let result = valid(
        r#"motion step {
            let done = (receiver.translate.finished)
            let receiver = body
            layer pose {
                opacity: 1
                body { translate: 10px }
                state moving initial {
                    let landed = done
                    let receiver = self
                    on (landed) { transition -> idle; event arrived }
                }
                state idle {}
                on (self.opacity.finished) { event faded }
            }
        }"#,
    );
    let layer = &result.definitions[0].layers[0];

    for (event, expected) in [
        (
            layer.transitions[0].event.as_ref().unwrap(),
            "body.translate.finished",
        ),
        (&layer.occurrences[0].event, "body.translate.finished"),
        (&layer.occurrences[1].event, "self.opacity.finished"),
    ] {
        assert_eq!(*event, liva_compiler::expression::parse(expected).unwrap());
    }
}

#[test]
fn alias_initializers_diagnose_unknown_playback_properties() {
    let source = "motion walk { let done = (self.scale.finished); layer pose { opacity: 1 } }";

    let result = compile(source, true);

    assert!(result.definitions.is_empty());
    assert!(
        result
            .diagnostics
            .iter()
            .any(|error| error.message == "Unknown animation property: self.scale")
    );
}

#[test]
fn completion_tooling_uses_only_the_receivers_playback_properties() {
    use liva_compiler::analysis::{completions, hovers};

    let source = "motion walk { let done = self.opacity.finished; layer pose { opacity: 1; body { scale: 1 } on done { event landed } } }";
    let offset = source.find("opacity").unwrap();

    let properties = completions(source, offset);
    let members = completions(source, source.find("finished").unwrap());
    let found = hovers(source);

    assert_eq!(
        properties
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        ["opacity"]
    );
    assert!(
        members
            .iter()
            .any(|item| item.label == "finished" && item.detail == "event")
    );
    assert!(
        found
            .iter()
            .any(|item| item.label == "self.opacity.finished: event")
    );
    assert!(found.iter().any(|item| item.label == "done: event"));
}

#[test]
fn completion_candidates_must_be_valid_expression_members() {
    let source = r#"motion demo {
        layer base {
            --progress: 1
            background-color: red
            on self.background-color.finished { event painted }
        }
    }"#;
    valid(source);

    let offset = source.rfind("background-color").unwrap();
    let candidates = liva_compiler::analysis::completions(source, offset);

    assert_eq!(
        candidates
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        ["background-color"]
    );
}

#[test]
fn finished_binds_at_each_subscription_and_accepts_shadowing() {
    let result = valid(
        r#"motion step {
            let done = (finished)
            layer pose {
                state moving initial {
                    let again = done
                    on again { transition -> idle; event arrived }
                }
                state idle {}
                on done { transition moving -> idle; event settled }
                on finished { event direct }
            }
            layer other {
                let finished = self.opacity.finished
                opacity: 1 @instant
                on finished { event faded }
            }
        }"#,
    );
    let layers = &result.definitions[0].layers;
    let layer = &layers[0];

    assert_eq!(
        layer.transitions[0].event.as_ref(),
        Some(&layer.occurrences[0].event)
    );
    assert_eq!(
        layer.transitions[1].event.as_ref(),
        Some(&layer.occurrences[1].event)
    );
    assert_eq!(layer.occurrences[1].event, layer.occurrences[2].event);
    assert_ne!(layer.occurrences[0].event, layer.occurrences[1].event);
    assert_eq!(
        layers[1].occurrences[0].event,
        liva_compiler::expression::parse("self.opacity.finished").unwrap()
    );
}

#[test]
fn finished_is_an_ordinary_event_and_can_be_shadowed_by_a_controller() {
    use liva_compiler::expression::{Scope, Type};

    assert_eq!(
        Scope::motion().get("finished").unwrap().value_type(),
        Some(&Type::Event)
    );

    valid(
        "motion step {
            let finished = hold()
            let n = finished.value.x + 1
            layer base { translate := finished }
        }",
    );
}
