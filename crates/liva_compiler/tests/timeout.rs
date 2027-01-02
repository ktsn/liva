mod support;

use liva_compiler::compile;
use support::valid;

#[test]
fn timeout_exposes_an_elapsed_event() {
    valid(
        r#"motion feedback(duration: number) {
          let timer = timeout(duration: duration * 2)
          let expired = timer.elapsed
          layer request {
            state visible initial { opacity: 1 }
            state idle { opacity: 0 }
            on expired { transition visible -> idle {} }
          }
        }"#,
    );
}

#[test]
fn timeout_requires_only_a_numeric_duration() {
    for call in [
        "timeout()",
        "timeout(when: true, duration: 100)",
        "timeout(duration: false)",
        "timeout(duration: 100, reset: true)",
    ] {
        let result = compile(
            &format!("motion feedback {{ let timer = {call}; layer base {{ opacity: 1 }} }}"),
            true,
        );

        assert!(result.definitions.is_empty(), "{call}");
        assert!(!result.diagnostics.is_empty(), "{call}");
    }
}

#[test]
fn neither_the_timer_nor_its_event_is_a_boolean() {
    for guard in ["timer", "timer.elapsed"] {
        let result = compile(
            &format!(
                "motion feedback {{ let timer = timeout(duration: 100); layer base when {guard} {{ opacity: 1 }} }}"
            ),
            true,
        );

        assert!(result.definitions.is_empty(), "{guard}");
        assert!(!result.diagnostics.is_empty(), "{guard}");
    }
}
