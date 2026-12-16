use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    source: String,
    motion: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    input: Input,
    expected: String,
    text: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    phase: Option<String>,
    layer: Option<String>,
    state: Option<String>,
    transition: Option<usize>,
    target: Option<String>,
    property: Option<String>,
    // Normalized decimal strings keep signed zero and avoid intermediary JSON rounding.
    offset: Option<String>,
    field: Option<String>,
}

impl Input {
    fn path(&self, motion: &str) -> String {
        let mut path = match (&self.phase, &self.layer) {
            (Some(phase), None) => child(motion, phase),
            (None, Some(name)) => layer(motion, name),
            _ => panic!("Expected a lifecycle phase or layer"),
        };

        if let Some(name) = &self.state {
            path = state(&path, name);
        }

        if let Some(index) = self.transition {
            path = transition(&path, index);
        }

        if let Some(name) = &self.target {
            path = target(&path, name);
        }

        if let Some(name) = &self.property {
            path = property(&path, name);
        }

        if let Some(offset) = &self.offset {
            path = frame(&path, offset.parse().unwrap());
        }

        if let Some(field) = &self.field {
            path = child(&path, field);
        }

        path
    }
}

#[test]
fn shared_addresses_match_authored_keys_and_utf8_source_ranges() {
    let fixtures: Vec<Fixture> =
        serde_json::from_str(include_str!("../../../../fixtures/source-addresses.json")).unwrap();

    for Fixture {
        source,
        motion,
        cases,
    } in fixtures
    {
        let compiled = crate::compile(&source, true);

        assert!(
            compiled.diagnostics.is_empty(),
            "{:?}",
            compiled.diagnostics
        );
        let mappings = compiled.mappings.unwrap();

        for Case {
            input,
            expected,
            text,
        } in cases
        {
            assert_eq!(input.path(&motion), expected);

            let mapping = &mappings[&expected];
            let range = &mapping.range;

            if let Some(text) = text {
                assert_eq!(mapping.kind, "value");
                assert_eq!(source[range.start..range.end].trim(), text, "{expected}");
            } else {
                assert_eq!(mapping.kind, "block");
            }
        }
    }
}
