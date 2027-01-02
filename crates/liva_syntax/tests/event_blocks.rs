use liva_syntax::{
    ast::{AstNode, HasHeader},
    parse,
};

#[test]
fn event_structure_diagnostics_preserve_source_and_point_to_the_header() {
    for (body, message) in [
        (
            "on /* event */ pointer.release {} layer base {}",
            "on blocks belong inside a layer or one of its states",
        ),
        (
            "layer base { state idle initial {} on /* event */ pointer.release { @tween() } }",
            "on blocks accept only let, transition, and event declarations without a block decorator",
        ),
        (
            "layer base { state idle initial {} on /* event */ pointer.release { opacity: 1 } }",
            "on blocks accept only let, transition, and event declarations without a block decorator",
        ),
    ] {
        let source = format!("// 😀\nmotion example {{ {body} }}");
        let parsed = parse(&source);
        let diagnostics: Vec<_> = parsed
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "syntax.event")
            .collect();

        assert_eq!(parsed.root.text(), source);
        assert_eq!(diagnostics.len(), 1, "{body}: {:?}", parsed.diagnostics);
        assert_eq!(diagnostics[0].message, message);
        assert_eq!(
            &source[diagnostics[0].range.start..diagnostics[0].range.end],
            "on /* event */ pointer.release"
        );
    }
}

#[test]
fn handlers_can_precede_states_or_share_a_stateless_layer_with_an_on_target() {
    let source = "motion m { layer a { on p.release {} state idle initial {} } layer b { on {} on p.release { event done } } }";
    let parsed = parse(source);
    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);

    let motion = parsed.root.motions().next().unwrap();
    let mut layers = motion.layers();
    let first = layers.next().unwrap();
    let second = layers.next().unwrap();

    for layer in [&first, &second] {
        let headers: Vec<_> = layer
            .event_blocks()
            .map(|event| event.header().unwrap())
            .collect();
        assert_eq!(headers, ["on p.release"]);
    }
    assert_eq!(first.states().next().unwrap().name().unwrap(), "idle");
    assert_eq!(second.targets().next().unwrap().header().unwrap(), "on");
}

#[test]
fn nested_handlers_report_parent_then_child_errors_inside_forbidden_scopes() {
    let source = "// 😀\r\nmotion m { layer base { on /*注*/ p.release   { on nested { @quick; bad header {} } } } }";
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);

    let errors: Vec<_> = parsed
        .diagnostics
        .iter()
        .map(|d| (d.code.as_str(), &source[d.range.start..d.range.end]))
        .collect();
    assert_eq!(
        errors,
        [
            ("syntax.event", "on /*注*/ p.release"),
            ("syntax.event", "on nested"),
            ("syntax.event", "on nested"),
            ("syntax.name", "bad header "),
        ]
    );
}

#[test]
fn malformed_event_headers_still_recover_inside_the_handler() {
    let source = "motion m { layer base { on.p { event done } } }";
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);

    let errors: Vec<_> = parsed
        .diagnostics
        .iter()
        .map(|d| (d.code.as_str(), &source[d.range.start..d.range.end]))
        .collect();
    assert_eq!(
        errors,
        [
            ("syntax.expression", "."),
            ("syntax.expression", "p"),
            ("syntax.name", "on.p ")
        ]
    );
}
