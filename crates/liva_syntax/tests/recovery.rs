use liva_syntax::{
    ast::{AstNode, HasHeader, HasItems, HasValue, expression::Expr},
    parse,
};

#[test]
fn every_prefix_preserves_source_ranges_and_supports_ast_access() {
    for source in [
        include_str!("../../../fixtures/toggle.liv"),
        include_str!("../../../fixtures/card.liv"),
        include_str!("../../../fixtures/reactive-toggle.liv"),
        include_str!("../../../fixtures/derived.liv"),
        include_str!("../../../fixtures/presence.liv"),
        "日本語 {\r\n x: '\"😀' /* } */; y: var(--a, [a,b])\r\n}",
        "motion a { @tween: 1ms unknown( fn([1, 2], '),'), b: 1,) }",
        "motion a { @tween: 1ms x( \"unfinished",
        "motion a { /* unterminated",
        "motion progress( /* 😀 */ value: number,\r\n enabled: boolean, label: string) { state idle {} }",
        "motion card { let movement=custom(\r\n target: /* 😀 */ body,\r\n)\r\n state idle { body { opacity: 1 } } }",
        "motion demo { let value = custom(label: '日本😀', value: -(other.member + 2)); state when {} state active when value > 0 { body { opacity: ${value * 2} } } }",
        "motion demo( /* 😀 */ progress: number) { let value = progress + 1; state idle { body { opacity: ${value} } } transition { body { opacity ~> { 0%: 0 } } } }",
        r#"motion demo(max-value: number) { let value = max-value - 1; state idle { body { width: 20px; content: "\41 ${'😀}'} ${value} \n" } } }"#,
    ] {
        for end in (0..=source.len()).filter(|end| source.is_char_boundary(*end)) {
            assert_recoverable(&source[..end]);
        }
    }
}

fn assert_recoverable(source: &str) {
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);

    for diagnostic in &parsed.diagnostics {
        let range = &diagnostic.range;
        assert!(
            range.start <= range.end && range.end <= source.len(),
            "{source}: {diagnostic:?}"
        );
        assert!(source.is_char_boundary(range.start));
        assert!(source.is_char_boundary(range.end));
    }

    for motion in parsed.root.motions() {
        let _ = motion.name();
        for parameter in motion.parameters() {
            let _ = (parameter.header_node(), parameter.type_reference());
        }
        for binding in motion.bindings() {
            let _ = (binding.header_node(), binding.initializer());
        }
        for state in motion.states() {
            let _ = (
                state.name(),
                state.condition().and_then(|node| node.expression()),
            );
            for target in state.targets() {
                for property in target.properties() {
                    let _ = (property.header_node(), property.value_node());
                }
            }
        }
        for event in motion.events() {
            let _ = (
                event.name(),
                event.condition().and_then(|node| node.expression()),
            );
        }
        let _ = (motion.enters().count(), motion.leaves().count());

        for transition in motion.transitions() {
            let _ = transition.selector();
            for target in transition.targets() {
                for property in target.children::<liva_syntax::ast::PropertyBlock>() {
                    for frame in property.keyframes() {
                        let _ = frame.header_node();
                    }
                }
            }
        }
    }

    for expression in parsed.root.syntax().descendants().filter_map(Expr::cast) {
        let _ = (
            expression.view(),
            expression.operands().count(),
            expression.operator(),
            expression.names().count(),
            expression.function(),
        );
        for argument in expression.named_entries() {
            let _ = (argument.name(), argument.value());
        }
    }
}

#[test]
fn malformed_headers_and_groups_do_not_consume_later_motions() {
    for broken in [
        "broken\n",
        "motion a { state on { t { x: fn(1 } } } ",
        "motion broken(value: { state idle {} } ",
        "motion broken(value: { layer base { @tween(duration: 100) } } ",
        r#"motion broken(value: { layer base { @instant; background: ${"red"}, ${"blue"}, ${"green"} } } "#,
        r#"motion broken(value: { ; layer base { background: ${"red"}, ${"blue"}, ${"green"} } } "#,
        "motion broken(value: {} ",
        "motion broken(value: { /* empty */ } ",
        "motion broken(value: { ; layer base {} } ",
        "motion broken(value: { x: number } ",
        "motion broken(value: { x: { y: number } } { layer base {} } ",
        "motion broken(value: { x: { y: number }) { layer base {} } ",
        "motion broken(value: { x: { y: number } { layer base {} } ",
        "motion broken(value: { x: { y: } }) { layer base {} } ",
        "motion broken(value: { x number, y: string }) { layer base {} } ",
        "motion broken(value { state idle {} } ",
        "motion broken(,) { state idle {} } ",
    ] {
        let source = format!("{broken}motion valid {{ state idle {{}} }}");
        let parsed = parse(&source);
        assert!(!parsed.diagnostics.is_empty(), "{source}");
        assert_eq!(parsed.root.text(), source);
        assert_eq!(
            parsed.root.motions().last().unwrap().name().as_deref(),
            Some("valid"),
            "{source}"
        );
    }
}

#[test]
fn missing_parameter_types_preserve_decorated_layers_at_end_of_input() {
    for prefix in ["", ";", "/* separator */ ;"] {
        let source = format!("motion broken(value: {{ {prefix} layer base {{ @instant }} }}");

        let parsed = parse(&source);
        let motion = parsed.root.motions().next().unwrap();

        assert_eq!(parsed.root.text(), source);
        assert!(!parsed.diagnostics.is_empty(), "{source}");
        assert_eq!(motion.layers().count(), 1, "{source}");
    }
}

#[test]
fn incomplete_interpolation_recovers_at_newline_and_preserves_later_properties() {
    let source = "motion a { state idle { body { opacity: ${missing\nscale: 1\n} } }";
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);
    let properties: Vec<_> = parsed
        .root
        .motions()
        .next()
        .unwrap()
        .states()
        .next()
        .unwrap()
        .targets()
        .next()
        .unwrap()
        .properties()
        .map(|property| property.header().unwrap())
        .collect();
    assert_eq!(properties, ["opacity", "scale"]);
    let error = parsed
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.code == "syntax.interpolation")
        .unwrap();
    assert_eq!(&source[error.range.start..error.range.end], "${missing");
}

#[test]
fn malformed_motion_declarations_recover_before_following_declarations() {
    for declaration in [
        "enter",
        "leave",
        "event",
        "event dismissed",
        "event dismissed when",
        "event dismissed when !",
        "event dismissed when true &&",
        "event dismissed when (",
    ] {
        let source = format!(
            "motion broken {{
{declaration}
state idle {{}}
leave {{}}
event valid when true
}}
motion other {{ state idle {{}} }}"
        );
        let parsed = parse(&source);
        assert!(!parsed.diagnostics.is_empty(), "{source}");
        assert_recoverable(&source);

        let motion = parsed.root.motions().next().unwrap();
        assert_eq!(motion.states().count(), 1, "{source}");
        assert_eq!(motion.leaves().count(), 1, "{source}");
        assert_eq!(
            motion.events().last().unwrap().name().as_deref(),
            Some("valid"),
            "{source}"
        );
        assert_eq!(
            parsed.root.motions().last().unwrap().name().as_deref(),
            Some("other")
        );
    }
}

#[test]
fn unclosed_event_conditions_recover_at_every_motion_declaration() {
    for declaration in [
        "state idle {}",
        "state active when true {}",
        "enter {}",
        "leave {}",
        "transition {}",
        "transition idle -> active {}",
        "event valid when true",
        "let valid = true",
    ] {
        let source = format!("motion broken {{ event missing when (\n{declaration}\n}}");
        let parsed = parse(&source);
        assert!(!parsed.diagnostics.is_empty(), "{source}");
        assert_recoverable(&source);
        let motion = parsed.root.motions().next().unwrap();

        let recovered = motion
            .syntax()
            .children()
            .filter(|node| node.kind() != liva_syntax::Kind::Header)
            .map(|node| node.semantic_text())
            .collect::<Vec<_>>();
        assert_eq!(recovered, ["event missing when (", declaration], "{source}");
    }
}

#[test]
fn wildcard_recovery_keeps_the_declaration_after_an_unclosed_guard() {
    let source = "motion test {
        layer main {
            state idle initial {}
            state active {}
            transition idle -> active when (
            transition * /* wildcard */ -> idle when true
        }
    }";

    let parsed = parse(source);

    assert!(!parsed.diagnostics.is_empty());
    assert_eq!(parsed.root.text(), source);

    let motion = parsed.root.motions().next().unwrap();
    let layer = motion.layers().next().unwrap();
    let transitions: Vec<_> = layer.transitions().collect();

    assert_eq!(transitions.len(), 2);
    assert_eq!(
        transitions[1].text().trim(),
        "transition * /* wildcard */ -> idle when true"
    );
}

#[test]
fn unclosed_handler_guards_recover_before_the_next_event() {
    for next in ["event moved", "event moved;", "event moved when true"] {
        let source = format!(
            "motion demo {{ layer main {{ on pointer.release {{ event a when (\r\n /* 😀 */ {next}\r\n}} }} }}"
        );
        let boundary = source.find("event moved").unwrap();

        let parsed = parse(&source);
        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();
        let handler = layer.event_blocks().next().unwrap();
        let names = handler
            .children::<liva_syntax::ast::Event>()
            .map(|event| event.name().unwrap())
            .collect::<Vec<_>>();

        assert_eq!(parsed.root.text(), source);
        assert_eq!(names, ["a", "moved"], "{next}");
        assert!(!parsed.diagnostics.is_empty());
        assert!(
            parsed
                .diagnostics
                .iter()
                .all(|error| error.range.end <= boundary),
            "{:?}",
            parsed.diagnostics
        );
    }
}

#[test]
fn unfinished_timing_calls_preserve_following_states_and_transitions() {
    for (timing, errors) in [
        ("@tween(duration: \n", 2),
        ("@tween(\nduration: \n", 1),
        ("@tween(\nduration: 100\n", 1),
        ("@tween(\nduration: 100;\n", 1),
        ("@tween(\nduration: 100;", 1),
        ("@tween(\nduration: 100\r\n", 1),
        ("@tween(\nduration:\n100\n", 1),
        ("@tween(\nduration: 100\n)\n", 0),
    ] {
        let source = format!(
            "motion test {{ layer base {{\n{timing}state off initial {{}}\nstate on {{}}\ntransition off -> on when true {{}}\n}} }}"
        );
        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        assert_eq!(parsed.diagnostics.len(), errors, "{:?}", parsed.diagnostics);

        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();
        let mut states = layer.states();
        let first = states.next().unwrap();

        if timing == "@tween(\nduration: \n" {
            assert_eq!(
                layer.properties().next().unwrap().header().as_deref(),
                Some("duration")
            );
        }
        assert!(first.is_initial());
        assert_eq!(first.name().as_deref(), Some("off"));
        assert_eq!(states.next().unwrap().name().as_deref(), Some("on"));
        assert_eq!(layer.transitions().count(), 1);
    }
}

#[test]
fn unfinished_timing_calls_preserve_handlers_and_grouped_targets() {
    for closing in ["", ")"] {
        let source = format!(
            "motion test {{ let p = drag(target: self); layer base {{ state off initial {{}} state active {{}}\n@tween(duration:\nvalue, easing: easeIn{closing}\non p.release {{ transition off -> active {{}} }}\n@spring(stiffness: 100{closing}\nicon, button, label {{ x: 1 }} }} }}"
        );
        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        assert_eq!(
            parsed.diagnostics.len(),
            if closing.is_empty() { 2 } else { 0 },
            "{:?}",
            parsed.diagnostics
        );

        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();
        let handler = layer.event_blocks().next().unwrap();

        assert_eq!(handler.event_expression().unwrap().text(), "p.release");
        assert_eq!(handler.transitions().count(), 1);
        assert_eq!(layer.targets().next().unwrap().references().len(), 3);
    }
}

#[test]
fn unfinished_timing_calls_preserve_values_frames_and_tracks() {
    use liva_syntax::ast::{Keyframe, OnBlock, Property, PropertyBlock};

    fn check<T: AstNode>(body: &str, expected: &str) {
        let source = format!("motion m {{ layer a {{ {body} }} }}");
        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        assert_eq!(
            parsed.diagnostics.len(),
            1,
            "{body}: {:?}",
            parsed.diagnostics
        );
        assert!(
            parsed.diagnostics[0]
                .message
                .contains("closing call parenthesis")
        );

        assert!(
            parsed
                .root
                .syntax()
                .descendants()
                .filter_map(T::cast)
                .any(|item| item.text().trim() == expected),
            "{body}"
        );
    }

    check::<Property>(
        "@tween(duration: 100\nopacity: 1\nscale: ${missing}",
        "scale: ${missing}",
    );
    check::<Keyframe>("opacity ~> { @tween(duration: 100\n100%: 1 }", "100%: 1");

    for track in ["$layout ~> { @instant }", "--test ~> { 100%: 1 }"] {
        check::<PropertyBlock>(&format!("@tween(duration: 100\n{track}"), track);
    }

    let handler = "on (p.release) { transition off -> active {} }";
    check::<OnBlock>(&format!("@tween(duration: 100\n{handler}"), handler);
}

#[test]
fn unfinished_timing_diagnostics_stop_before_properties_and_multiline_headers() {
    for (timing, next) in [
        ("@tween(", "opacity: 1 @tween(duration: missing)"),
        (
            "@tween(duration: 1,",
            "opacity: 1 @tween(duration: missing)",
        ),
        ("@tween(", "opacity: ${missing}"),
        ("@tween(duration: 1,", "opacity: ${missing}"),
        (
            "@tween(duration: ",
            "state off initial\n{} state on {} transition off -> on when true {}",
        ),
    ] {
        let source = format!("motion m {{ layer a {{ {timing}\n{next} }} }}");
        let parsed = parse(&source);
        let boundary = source.find('\n').unwrap();

        assert_eq!(parsed.root.text(), source);
        assert!(!parsed.diagnostics.is_empty());
        assert!(
            parsed
                .diagnostics
                .iter()
                .all(|error| error.range.end <= boundary),
            "{:?}",
            parsed.diagnostics
        );

        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();

        if next.starts_with("state") {
            assert!(layer.states().next().unwrap().is_initial());
            assert_eq!(layer.transitions().count(), 1);
        } else {
            let property = layer.properties().next().unwrap();
            assert_eq!(property.text().trim(), next);
            assert_eq!(layer.decorators().count(), 1);
            assert_eq!(
                property.decorators().count(),
                usize::from(next.contains('@'))
            );
        }
    }
}

#[test]
fn unfinished_timing_calls_preserve_plain_values_and_multiline_blocks() {
    for (timing, next) in [
        ("@tween(", "x: 1px"),
        ("@tween(duration: 1,", "content: \"hello ${missing}\""),
        ("@tween(", "opacity: 1\nopacity: 2"),
        ("@tween(duration: ", "icon,\nbutton { x: 1 }\nicon { x: 2 }"),
        (
            "@tween(duration: ",
            "on (\np.release\n) { transition off -> active {} }",
        ),
    ] {
        let source = format!("motion m {{ layer a {{ {timing}\n{next} }} }}");
        let parsed = parse(&source);
        let boundary = source.find('\n').unwrap();

        assert_eq!(parsed.root.text(), source);
        assert!(!parsed.diagnostics.is_empty());
        assert!(
            parsed
                .diagnostics
                .iter()
                .all(|error| error.range.end <= boundary),
            "{:?}",
            parsed.diagnostics
        );

        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();
        assert_eq!(layer.decorators().next().unwrap().text(), timing);

        if next.starts_with("on") {
            assert_eq!(
                layer.event_blocks().next().unwrap().transitions().count(),
                1
            );
        } else if next.starts_with("icon") {
            assert_eq!(layer.targets().next().unwrap().references().len(), 2);
            assert_eq!(layer.targets().count(), 2);
        } else {
            let values = layer
                .properties()
                .map(|property| property.text().trim().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(values.join("\n"), next);
        }
    }
}

#[test]
fn unfinished_timing_calls_keep_argument_values_before_following_states() {
    for prefix in ["", "opacity: 1 "] {
        for value in ["d,", "100", "d + 1,", "d"] {
            let timing = format!("@tween(duration:\n{value}");
            let source = format!(
                "motion m {{ layer a {{ let d = 100; {prefix}{timing}\nstate off initial {{}} state active {{}} transition off -> active when true {{}} }} }}"
            );
            let parsed = parse(&source);

            assert_eq!(parsed.root.text(), source);
            assert_eq!(parsed.diagnostics.len(), 1, "{:?}", parsed.diagnostics);
            assert!(
                parsed.diagnostics[0]
                    .message
                    .contains("closing call parenthesis")
            );

            let motion = parsed.root.motions().next().unwrap();
            let layer = motion.layers().next().unwrap();
            let decorator = if prefix.is_empty() {
                layer.decorators().next().unwrap()
            } else {
                layer
                    .properties()
                    .next()
                    .unwrap()
                    .decorators()
                    .next()
                    .unwrap()
            };

            assert_eq!(decorator.text(), timing);
            assert!(layer.states().next().unwrap().is_initial());
            assert_eq!(layer.states().count(), 2);
            assert_eq!(layer.transitions().count(), 1);
        }
    }
}

#[test]
fn unfinished_timing_calls_preserve_empty_values_with_suffixes() {
    for argument in ["", "duration: 100", "duration: 100,"] {
        let source = format!(
            "motion m {{ layer a {{ @tween({argument}\nopacity: @instant\nopacity: 2 }} }}"
        );
        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        let motion = parsed.root.motions().next().unwrap();
        let layer = motion.layers().next().unwrap();
        let mut properties = layer.properties();
        let first = properties.next().unwrap();

        assert_eq!(layer.decorators().count(), 1);
        assert_eq!(first.header().as_deref(), Some("opacity"));
        assert_eq!(first.decorators().next().unwrap().text(), "@instant");
        assert_eq!(
            properties.next().unwrap().header().as_deref(),
            Some("opacity")
        );
    }
}

#[test]
fn unfinished_timing_calls_preserve_empty_values_before_the_next_declaration() {
    for prefix in ["", "scale: 1 "] {
        for argument in ["", "duration: 1,"] {
            for separator in ["; ", "\n", " // empty\r\n", "\n\n", "\n// empty\n"] {
                let source = format!(
                    "motion m {{ layer a {{ {prefix}@tween({argument}\nopacity:{separator}opacity: 2 }} }}"
                );
                let parsed = parse(&source);
                let boundary = source.find('\n').unwrap();

                assert_eq!(parsed.root.text(), source);
                assert_eq!(parsed.diagnostics.len(), 1, "{:?}", parsed.diagnostics);
                assert!(parsed.diagnostics[0].range.end <= boundary);

                let motion = parsed.root.motions().next().unwrap();
                let layer = motion.layers().next().unwrap();
                let mut opacity = layer
                    .properties()
                    .filter(|p| p.header().as_deref() == Some("opacity"));

                assert_eq!(opacity.next().unwrap().semantic_text().trim(), "opacity:");
                assert_eq!(opacity.next().unwrap().value_text().as_deref(), Some("2"));
            }
        }
    }
}

#[test]
fn block_nesting_limit_preserves_the_remaining_source() {
    for depth in [64, 65] {
        let source = format!("{}x: 1{}", "a {".repeat(depth), "}".repeat(depth));
        let parsed = parse(&source);
        assert_eq!(parsed.root.text(), source);

        let limit = parsed
            .diagnostics
            .iter()
            .find(|d| d.message == "Maximum block nesting exceeded");
        assert_eq!(limit.is_some(), depth == 65);
        if let Some(error) = limit {
            assert_eq!(error.code, "syntax.expected");
            assert_eq!(&source[error.range.start..error.range.end], "x");
        }
    }
}
