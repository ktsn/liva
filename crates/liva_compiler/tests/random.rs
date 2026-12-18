mod support;

use liva_compiler::compile;
use support::valid;

#[test]
fn random_supports_both_numeric_signatures_in_expressions() {
    valid(
        r#"motion sample(bound: number) {
            let height = math.random(max: bound * 2, min: bound)
            let adjusted = height + math.random()
            layer base { opacity: ${math.random()} }
        }"#,
    );
}

#[test]
fn random_rejects_partial_ranges_and_invalid_arguments() {
    for arguments in [
        "min: 1",
        "max: 2",
        "min: 1, max: true",
        "min: false, max: 2",
        "min: 1, min: 2, max: 3",
        "seed: 3",
    ] {
        let result = compile(
            &format!(
                "motion sample {{ let value = math.random({arguments}); layer base {{ opacity: 1 }} }}"
            ),
            true,
        );

        assert!(result.definitions.is_empty(), "{arguments}");
        assert!(!result.diagnostics.is_empty(), "{arguments}");
    }
}

#[test]
fn grouped_targets_share_one_random_binding_per_authored_call() {
    let result = valid(
        r#"motion sample {
            layer base {
                a, b { opacity: ${math.random()} }
            }
        }"#,
    );
    let layer = &result.definitions[0].layers[0];

    assert_eq!(layer.let_bindings.len(), 1);
    assert_eq!(layer.targets[0].properties, layer.targets[1].properties);
}
