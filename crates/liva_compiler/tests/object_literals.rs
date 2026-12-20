mod support;

use liva_compiler::{
    analysis::{completions, hovers},
    compile,
};
use support::valid;

#[test]
fn object_literals_infer_nested_members_and_preserve_string_literals() {
    let source = r#"motion sample(input: number) {
        let selected = config.property
        let config = {
            property: "value",
            nested: { /* computed */ amount: input * factor },
            empty: {},
        }
        let factor = 2
        layer base { opacity: ${config.nested.amount} }
    }"#;

    valid(source);
    let found = hovers(source);

    for label in [r#"selected: "value""#, "config.nested.amount: number"] {
        assert!(found.iter().any(|hover| hover.label == label), "{found:?}");
    }

    let offset = source.find(".amount").unwrap() + 1;
    let members = completions(source, offset);

    assert!(
        members
            .iter()
            .any(|member| member.label == "amount" && member.detail == "number"),
        "{members:?}"
    );
}

#[test]
fn object_literals_supply_named_fields_to_record_parameters() {
    valid(
        r#"motion move(dx: number) {
        layer base { translate := link(input: { y: 0, x: dx }) }
    }"#,
    );
}

#[test]
fn shorthand_and_explicit_properties_emit_identical_bindings() {
    let source = "motion sample(y: number) { let point = { x, y }; let x = 10; layer base {} }";
    let shorthand = valid(source);
    let explicit = valid(&source.replace("{ x, y }", "{ x: x, y: y }"));

    assert_eq!(
        serde_json::to_value(&shorthand.definitions[0].let_bindings).unwrap(),
        serde_json::to_value(&explicit.definitions[0].let_bindings).unwrap()
    );
}

#[test]
fn float_spellings_reference_parameters_in_both_property_forms() {
    for name in ["inf", "NaN", "Infinity"] {
        let source = format!(
            "motion demo({name}: number) {{ let value = {{ {name}, explicit: {name} }}; layer base {{}} }}"
        );
        let result = valid(&source);
        let initializer = &result.definitions[0].let_bindings[0].initializer;

        let object = serde_json::to_value(initializer).unwrap();
        let reference = serde_json::json!({ "kind": "reference", "path": [name] });
        assert_eq!(object["properties"][0]["value"], reference);
        assert_eq!(object["properties"][1]["value"], reference);
    }
}

#[test]
fn shorthand_resolves_forward_dependencies_in_the_current_scope() {
    let source = r#"motion sample(x: number, y: number) {
        layer base {
            let mixed = { x, top: y }
            let selected = mixed.x
            let x = "local"
            opacity: ${mixed.top}
        }
    }"#;

    valid(source);
    let found = hovers(source);

    for label in [r#"selected: "local""#, "mixed.top: number"] {
        assert!(found.iter().any(|hover| hover.label == label), "{found:?}");
    }
}

#[test]
fn shorthand_reports_the_unknown_reference_or_second_key() {
    for (entries, token, message) in [
        ("x, missing", "missing", "Unknown variable: missing"),
        ("x, x: y", "x", "Duplicate property: x"),
        ("x: y, x", "x", "Duplicate property: x"),
    ] {
        let source = format!(
            "motion demo(x: number, y: number) {{ let value = {{ /* 😀 */\r\n {entries} }}; layer base {{}} }}"
        );
        let result = compile(&source, false);

        assert!(result.definitions.is_empty());
        let error = result
            .diagnostics
            .iter()
            .find(|d| d.message == message)
            .unwrap();
        let start = source.rfind(token).unwrap();
        assert_eq!(
            error.range.start..error.range.end,
            start..start + token.len()
        );
    }
}

#[test]
fn invalid_object_literals_and_unknown_members_are_diagnosed() {
    for (expression, expected) in [
        ("{ x: 1, x: false }", "Duplicate property: x"),
        ("{ x: missing }", "Unknown variable: missing"),
        ("{ x: }", "Expected expression"),
        ("{ x 1 }", "Expected property name and colon"),
        (
            "{ x: link(input: 1) }",
            "Controllers cannot be stored in object literals",
        ),
        ("config.missing", "Unknown variable member: config.missing"),
    ] {
        let source = format!(
            "motion demo {{ let config = {{ x: 1 }}; let value = {expression}; layer base {{}} }}"
        );

        let result = compile(&source, false);

        assert!(result.definitions.is_empty(), "{expression}");
        assert!(
            result
                .diagnostics
                .iter()
                .any(|item| item.message == expected),
            "{expression}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn hovers_abbreviate_repeated_record_expansion_without_losing_member_types() {
    let mut source = String::from("motion demo { let item0 = 'ready';");

    for n in 1..=10 {
        let previous = n - 1;
        source.push_str(&format!(
            "let item{n} = {{ left: item{previous}, right: item{previous} }};"
        ));
    }

    source.push_str("let finalValue = item10.left.left.left.left.left.left.left.left.left.left; layer base {} }");

    let found = hovers(&source);

    assert!(
        found
            .iter()
            .any(|hover| hover.label.starts_with("item10: ") && hover.label.contains('…'))
    );
    assert!(
        found
            .iter()
            .any(|hover| hover.label == r#"finalValue: "ready""#)
    );
}
