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
