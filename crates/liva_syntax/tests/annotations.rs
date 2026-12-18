use liva_syntax::ast::{AstNode, TypeAnnotation, TypeReference};
use liva_syntax::{Range, parse};

#[test]
fn annotations_decode_string_members_without_creating_runtime_expressions() {
    for (annotation, expected) in [
        (r#""x""#, vec!["x"]),
        (r#"'x' | "y" | 'x'"#, vec!["x", "y", "x"]),
        (r#"'${unresolved}'"#, vec!["${unresolved}"]),
        (
            r#"'' | '日本語😀' | ',)|{}'"#,
            vec!["", "日本語😀", ",)|{}"],
        ),
        (r#""a\"b" | 'a\'b' | "a\\b""#, vec!["a\"b", "a'b", "a\\b"]),
        (
            "/* before */ 'a' /* between */ | // line\n 'b' /* after */",
            vec!["a", "b"],
        ),
    ] {
        let source = format!("motion sample(value: {annotation}) {{ layer base {{}} }}");

        let parsed = parse(&source);
        let reference = parsed
            .root
            .syntax()
            .descendants()
            .find_map(TypeReference::cast)
            .unwrap();

        assert!(
            parsed.diagnostics.is_empty(),
            "{source}: {:?}",
            parsed.diagnostics
        );
        assert_eq!(
            reference.annotation().unwrap(),
            TypeAnnotation::StringUnion(expected.into_iter().map(str::to_owned).collect())
        );
        assert!(
            !reference
                .syntax()
                .descendants()
                .any(|node| liva_syntax::ast::expression::Expr::cast(node).is_some())
        );
        assert_eq!(parsed.root.text(), source);
    }
}

#[test]
fn object_annotations_group_nested_fields_and_keep_following_parameters() {
    let source = r#"motion sample(config: {
        point: { x: number, y: number, } // a newline separates properties
        title: 'a,};' |
            "b", options: { } /* more
        fields */ active: boolean,
    }, label: string) { layer base {} }"#;

    let parsed = parse(source);
    let types = parsed
        .root
        .syntax()
        .descendants()
        .filter_map(TypeReference::cast)
        .map(|reference| reference.annotation())
        .collect::<Result<Vec<_>, _>>();

    let named = |name: &str, start: usize| {
        TypeAnnotation::Named(
            name.into(),
            Range {
                start,
                end: start + name.len(),
            },
        )
    };

    assert_eq!(parsed.root.text(), source);
    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(
        types.unwrap(),
        [
            TypeAnnotation::Object(vec![
                (
                    "point".into(),
                    TypeAnnotation::Object(vec![
                        ("x".into(), named("number", source.find("number").unwrap())),
                        ("y".into(), named("number", source.rfind("number").unwrap())),
                    ])
                ),
                (
                    "title".into(),
                    TypeAnnotation::StringUnion(vec!["a,};".into(), "b".into()])
                ),
                ("options".into(), TypeAnnotation::Object(vec![])),
                (
                    "active".into(),
                    named("boolean", source.find("boolean").unwrap())
                ),
            ]),
            named("string", source.find("string").unwrap()),
        ]
    );
}

#[test]
fn empty_object_types_can_precede_a_comma_or_closing_parenthesis() {
    let source = "motion sample(one: {}, two: { /* empty */ }) { layer base {} }";

    let parsed = parse(source);
    let parameters = parsed
        .root
        .motions()
        .next()
        .unwrap()
        .parameters()
        .map(|parameter| parameter.type_reference().unwrap().annotation().unwrap())
        .collect::<Vec<_>>();

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(
        parameters,
        [
            TypeAnnotation::Object(vec![]),
            TypeAnnotation::Object(vec![])
        ]
    );
}

#[test]
fn object_type_errors_preserve_later_parameters_and_the_motion_body() {
    let source = "motion sample(config: { x: number; y: number }, label: string) { layer base {} }";

    let parsed = parse(source);
    let mut references = parsed
        .root
        .syntax()
        .descendants()
        .filter_map(TypeReference::cast);

    assert_eq!(parsed.root.text(), source);
    assert_eq!(parsed.diagnostics.len(), 1, "{:?}", parsed.diagnostics);
    assert!(references.next().unwrap().annotation().is_err());
    assert_eq!(references.next().unwrap().semantic_text(), "string");
    assert_eq!(
        parsed
            .root
            .syntax()
            .descendants()
            .filter_map(liva_syntax::ast::Layer::cast)
            .count(),
        1
    );
}

#[test]
fn excessive_object_type_nesting_reports_a_diagnostic_without_losing_source() {
    for (depth, valid) in [(64, true), (65, false), (1024, false)] {
        let source = format!(
            "motion sample(config: {}number{}) {{ layer base {{}} }}",
            "{ x: ".repeat(depth),
            " }".repeat(depth)
        );

        let parsed = parse(&source);

        assert_eq!(parsed.root.text(), source);
        assert_eq!(
            parsed.diagnostics.is_empty(),
            valid,
            "{depth}: {:?}",
            parsed.diagnostics
        );
    }
}

#[test]
fn malformed_annotation_errors_identify_the_member_or_separator() {
    for annotation in [
        "{ x: number«;» y: string }",
        "{ x: number«;» }",
        "{ x: number\n«;» }",
        "{ x: { nested: boolean«;» } }",
        "{ x: number «y»: string }",
        "{ x: string, «x»: boolean }",
        "{ «1»: string }",
        "{ x «number» }",
        "{ x: «}»",
        "{ x: string, «,» y: number }",
        "{ x: string«»",
        "{ x: 'on' | «false» }",
        r#""x" |«»"#,
        r#"«|» "x""#,
        r#""x" «"y"»"#,
        r#""x" | «number»"#,
        r#"«string» | "x""#,
        r#"«"\q"»"#,
        r#""x" «||» "y""#,
    ] {
        let marked = format!("motion sample(value: {annotation}) {{ layer base {{}} }}");
        let start = marked.find('«').unwrap();
        let end = marked.find('»').unwrap() - '«'.len_utf8();
        let source = marked.replace(['«', '»'], "");

        let parsed = parse(&source);
        let error = parsed
            .diagnostics
            .iter()
            .find(|error| error.code == "syntax.type")
            .unwrap();

        assert_eq!(
            error.range,
            Range { start, end },
            "{marked}: {:?}",
            parsed.diagnostics
        );
    }
}

#[test]
fn every_annotation_prefix_preserves_source_and_valid_ranges() {
    let source =
        "// 😀\r\nmotion sample(value: '日本語,)|' /* 😀 */ | \"a\\\"b\" | '') { layer base {} }";

    for end in (0..=source.len()).filter(|end| source.is_char_boundary(*end)) {
        let prefix = &source[..end];

        let parsed = parse(prefix);

        assert_eq!(parsed.root.text(), prefix);

        for diagnostic in parsed.diagnostics {
            assert!(diagnostic.range.start <= diagnostic.range.end);
            assert!(diagnostic.range.end <= end);
            assert!(prefix.is_char_boundary(diagnostic.range.start));
            assert!(prefix.is_char_boundary(diagnostic.range.end));
        }

        for reference in parsed
            .root
            .syntax()
            .descendants()
            .filter_map(TypeReference::cast)
        {
            let _ = reference.annotation();
        }
    }
}
