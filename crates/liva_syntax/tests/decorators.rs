use liva_syntax::{
    Kind,
    ast::{AstNode, HasHeader, HasItems, HasValue},
    parse,
};

#[test]
fn all_decorator_positions_are_lossless_and_separate_from_css() {
    let source = "motion button { state idle { body { @quick; opacity: 1 @tween(duration: 150); translate ~> { @quick; 0%: 0 20px @easeOut; 100%: 0 0 } } } }";
    let parsed = parse(source);

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);
    assert_eq!(
        parsed
            .root
            .syntax()
            .descendants()
            .filter(|node| node.kind() == Kind::Decorator)
            .count(),
        4
    );

    let target = parsed
        .root
        .motions()
        .next()
        .unwrap()
        .states()
        .next()
        .unwrap()
        .targets()
        .next()
        .unwrap();

    assert_eq!(target.header().as_deref(), Some("body"));
    assert_eq!(
        target.properties().next().unwrap().value_text().as_deref(),
        Some("1")
    );
}

#[test]
fn shared_headers_expose_lossless_decorators_and_guarded_transitions() {
    let source = "// 日本語\r\nmotion sample(active: boolean) {\r\nlayer base { @tween(duration: 200);\r\nstate idle initial { @quick }\r\nstate on { @quick }\r\ntransition idle -> on\r\n when active { @spring(duration: 400) }\r\ntransition on -> idle\r\n when !active { @quick }\r\n}\r\nenter { @quick }\r\nleave { @quick }\r\n}";
    let parsed = parse(source);

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);

    let motion = parsed.root.motions().next().unwrap();
    let layer = motion.layers().next().unwrap();
    let decorator = layer.decorators().next().unwrap();
    let range = decorator.expression_range();

    assert_eq!(&source[range.start..range.end], decorator.expression_text());
    assert_eq!(decorator.expression_text().trim(), "tween(duration: 200)");
    assert!(layer.states().next().unwrap().is_initial());
    assert_eq!(layer.transitions().count(), 2);
    assert!(
        layer
            .transitions()
            .all(|transition| transition.condition().is_some())
    );
    assert_eq!(motion.enters().next().unwrap().decorators().count(), 1);
    assert_eq!(motion.leaves().next().unwrap().decorators().count(), 1);
}

#[test]
fn malformed_shared_decorators_keep_following_declarations_accessible() {
    let source =
        "motion sample { layer base { @(); state idle initial {} state on {} } leave { @quick } }";
    let parsed = parse(source);
    let motion = parsed.root.motions().next().unwrap();
    let layer = motion.layers().next().unwrap();

    assert_eq!(parsed.root.text(), source);
    assert_eq!(
        layer.decorators().next().unwrap().expression_text().trim(),
        "()"
    );
    assert_eq!(layer.states().count(), 2);
    assert_eq!(motion.leaves().count(), 1);
}

#[test]
fn standalone_timing_belongs_to_the_block_across_value_boundaries() {
    for separator in [";", "\n", " /* 日本語 */\r\n"] {
        let source = format!(
            "motion sample {{ layer base {{ opacity: 1{separator}@(quick){separator}body {{ scale: 1 @instant }} }} }}"
        );
        let parsed = parse(&source);

        assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
        assert_eq!(parsed.root.text(), source);

        let layer = parsed
            .root
            .motions()
            .next()
            .unwrap()
            .layers()
            .next()
            .unwrap();
        let target = layer.targets().next().unwrap();

        assert_eq!(
            layer.decorators().next().unwrap().expression_text(),
            "(quick)"
        );
        assert_eq!(layer.properties().next().unwrap().decorators().count(), 0);
        assert_eq!(target.decorators().count(), 0);
        assert_eq!(
            target
                .properties()
                .next()
                .unwrap()
                .decorators()
                .next()
                .unwrap()
                .expression_text(),
            "instant"
        );
    }
}

#[test]
fn missing_transition_body_preserves_the_following_transition() {
    let source = "motion sample { layer base { transition a -> b when true\ntransition b -> a when false {} } }";
    let parsed = parse(source);

    assert_eq!(parsed.root.text(), source);
    assert_eq!(parsed.diagnostics.len(), 1);
    assert!(parsed.diagnostics[0].message.contains("transition body"));
    assert_eq!(
        parsed
            .root
            .motions()
            .next()
            .unwrap()
            .layers()
            .next()
            .unwrap()
            .transitions()
            .count(),
        2
    );
}

#[test]
fn malformed_headers_preserve_source_and_following_layers() {
    for header in [
        "layer base @quick {}",
        "layer base { state off initial @quick {} state on {} transition off -> on @quick when true }",
        "enter @quick {}",
        "leave { body @quick { opacity @quick {} } }",
    ] {
        let source = format!("motion sample {{ {header}\nlayer next {{}} }}");
        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        assert!(
            parsed
                .root
                .motions()
                .next()
                .unwrap()
                .layers()
                .any(|layer| layer.name().as_deref() == Some("next"))
        );
    }
}

#[test]
fn prefixes_on_values_and_non_decoratable_declarations_are_rejected() {
    for source in [
        "@quick motion sample { layer base {} }",
        "motion sample { @quick layer base {} }",
        "motion sample { layer base { @quick body { opacity: 1 } } }",
        "motion sample { @quick let value = 1\nlayer base {} }",
        "motion sample { @quick event done when true\nlayer base {} }",
        "motion sample { layer base { body { @quick opacity: 1 } } }",
        "motion sample { layer base { body { opacity ~> { @easeOut 0%: 0; 100%: 1 } } } }",
    ] {
        let parsed = parse(source);

        assert_eq!(parsed.root.text(), source);
        assert!(!parsed.diagnostics.is_empty(), "{source}");
    }
}

#[test]
fn timing_expressions_accept_keyword_named_bindings_and_nested_calls() {
    let source = "motion sample { let layer = tween()\nlayer base { @layer; body { @tween(duration: 100 * (2 + 1)); opacity: 1 } } }";
    let parsed = parse(source);

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);
    assert_eq!(
        parsed
            .root
            .motions()
            .next()
            .unwrap()
            .layers()
            .next()
            .unwrap()
            .decorators()
            .next()
            .unwrap()
            .expression_text(),
        "layer"
    );
}
