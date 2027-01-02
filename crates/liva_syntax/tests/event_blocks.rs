use liva_syntax::{ast::AstNode, parse};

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
