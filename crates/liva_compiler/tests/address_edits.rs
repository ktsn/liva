//! Rust-only source rewriting and diagnostic contracts.
use liva_compiler::edits::{Edit, apply_edits};

const SOURCE: &str = "// 😀 日本語\r\nmotion fade {\r\n layer base { opacity: 1 }\r\n enter { @spring(); opacity: 0 }\r\n}";
const TRACK: &str = "fade/enter/target/self/property/opacity";

fn add(path: &str, offset: f64) -> Edit {
    Edit::AddFrame {
        path: path.into(),
        offset,
        value: ".4".into(),
        easing: Some("stepEnd".into()),
    }
}

#[test]
fn moving_a_fractional_frame_rekeys_following_edits_and_preserves_the_endpoint() {
    let old = format!("{TRACK}/frame/0.125");
    let new = format!("{TRACK}/frame/0.33299999999999996");

    let changed = apply_edits(
        SOURCE,
        &[
            add(TRACK, 0.125),
            Edit::Set {
                path: format!("{old}/offset"),
                value: "33.3%".into(),
            },
            Edit::Set {
                path: format!("{new}/value"),
                value: ".6".into(),
            },
        ],
    )
    .unwrap();

    let mappings = changed.compilation.mappings.unwrap();

    assert!(!mappings.contains_key(&old));
    assert!(
        changed
            .source
            .starts_with("// 😀 日本語\r\nmotion fade {\r\n")
    );

    for (field, expected) in [("offset", "33.3%"), ("value", ".6"), ("easing", "stepEnd")] {
        let range = &mappings[&format!("{new}/{field}")].range;

        assert_eq!(changed.source[range.start..range.end].trim(), expected);
    }

    let removed = apply_edits(&changed.source, &[Edit::RemoveFrame { path: new.clone() }]).unwrap();
    let mappings = removed.compilation.mappings.unwrap();

    assert!(!mappings.contains_key(&new));
    let endpoint = &mappings[&format!("{TRACK}/frame/0/value")].range;

    assert_eq!(removed.source[endpoint.start..endpoint.end].trim(), "0");
}

#[test]
fn missing_tracks_preserve_destination_diagnostic_precedence() {
    for (path, expected) in [
        (
            "fade/exit/target/self/property/opacity",
            "Select an existing layer transition for this property",
        ),
        (
            "unknown/layer/base/transition/bad/target/self/property/opacity",
            "Unknown motion",
        ),
        (
            "fade/layer/other/transition/bad/target/self/property/opacity",
            "Unknown layer",
        ),
        (
            "fade/layer/base/transition/bad/target/self/property/opacity",
            "Invalid transition declaration identity",
        ),
        (
            "fade/layer/base/transition/0/target/self/property/opacity",
            "Unknown transition declaration identity",
        ),
        (
            "fade/leave/target/self/property/color",
            "Cannot add an undeclared CSS property",
        ),
    ] {
        let error = apply_edits(SOURCE, &[add(path, 0.5)]).unwrap_err();

        assert_eq!(error, expected, "{path}");
    }
}
