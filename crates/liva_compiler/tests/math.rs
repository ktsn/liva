mod support;

use liva_compiler::{
    analysis::{completions, hovers},
    compile,
};
use support::valid;

#[test]
fn math_names_resolve_with_trivia_and_keep_member_ranges() {
    let source = "motion demo { let distance = math /* 😀 */ . hypot(y: 4, x: 3) + math.pi; layer base { scale: ${distance} } }";
    valid(source);

    let found = hovers(source);
    for (token, label) in [
        ("distance", "distance: number"),
        ("hypot", "math.hypot(x: number, y: number): number"),
        ("pi", "math.pi: number"),
    ] {
        assert!(
            found.iter().any(|item| {
                &source[item.range.start..item.range.end] == token && item.label == label
            }),
            "{found:?}"
        );
    }
}

#[test]
fn math_member_completions_include_named_arguments_and_result_types() {
    let source = "motion demo { let distance = math. }";
    let offset = source.find('.').unwrap() + 1;

    let items = completions(source, offset);

    assert!(
        items.iter().any(|item| item.label == "atan2"
            && item.detail == "math.atan2(y: number, x: number): number"),
        "{items:?}"
    );
    assert!(
        items
            .iter()
            .any(|item| item.label == "pi" && item.detail == "number")
    );
}

#[test]
fn math_diagnostics_identify_the_member_or_argument() {
    for (expression, message) in [
        ("math.unknown()", "Unknown function: math.unknown"),
        ("math.tau", "Unknown variable member: math.tau"),
        ("math.pi()", "Value is not callable: math.pi"),
        ("math.sin", "Functions cannot be used as values"),
        ("math", "Namespace cannot be used as a value"),
        (
            "math.abs(value: false)",
            "Invalid argument type for math.abs.value",
        ),
        ("math.hypot(x: 1)", "Missing argument for math.hypot: y"),
        ("math.min(a: 1, a: 2)", "Duplicate argument: a"),
        (
            "math.max(a: 1, b: 2, c: 3)",
            "Unknown argument for math.max: c",
        ),
    ] {
        let source = format!("motion demo {{ let n = {expression}; layer base {{}} }}");

        let result = compile(&source, true);

        assert!(result.definitions.is_empty(), "{expression}");
        assert!(
            result
                .diagnostics
                .iter()
                .any(|item| item.message.starts_with(message)),
            "{expression}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn shadowing_math_hides_its_members() {
    for expression in ["math.pi", "math.sqrt(value: 9)"] {
        let source =
            format!("motion demo {{ let n = {expression}; let math = 4; layer base {{}} }}");

        let result = compile(&source, true);
        let items = completions(&source, source.find('.').unwrap() + 1);

        assert!(result.definitions.is_empty());
        assert!(items.is_empty());
    }
}
