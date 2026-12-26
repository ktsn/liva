use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn compile(source: &str, development: bool) -> String {
    serde_json::to_string(&liva_compiler::compile(source, development))
        .expect("Compiler emits only finite JSON numbers")
}

#[wasm_bindgen(js_name = applyEdits)]
pub fn apply_edits(source: &str, edits: &str) -> String {
    let result = serde_json::from_str::<Vec<liva_compiler::edits::Edit>>(edits)
        .map_err(|error| error.to_string())
        .and_then(|edits| liva_compiler::edits::apply_edits(source, &edits));

    match result {
        Ok(result) => serde_json::to_string(&result).expect("Finite compiler output"),
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
}

/// Return an original UTF-8 body range, null for unrelated components,
/// or a boundary diagnostic that prevents safe compilation and writes.
#[wasm_bindgen(js_name = inlineBlock)]
pub fn inline_block(source: &str) -> String {
    match liva_sfc::inline(source) {
        Ok(range) => serde_json::to_string(&range).unwrap(),
        Err(error) => serde_json::json!({
            "code": "sfc.boundary",
            "severity": "error",
            "message": error.message,
            "range": { "start": error.offset, "end": error.offset }
        })
        .to_string(),
    }
}

/// Plan lifecycle ownership from the compiler's normalized Vue element list.
#[wasm_bindgen(js_name = analyzePresence)]
pub fn analyze_presence(input: &str) -> Result<String, String> {
    let template = serde_json::from_str(input).map_err(|error| error.to_string())?;
    match liva_sfc::presence::analyze(template) {
        Ok(plan) => serde_json::to_string(&plan),
        Err(diagnostic) => serde_json::to_string(&diagnostic),
    }
    .map_err(|error| error.to_string())
}

/// Format one standalone body. Every skip preserves the original bytes and
/// distinguishes syntax errors from valid constructs the formatter cannot print.
#[wasm_bindgen]
pub fn format(source: &str) -> String {
    use liva_formatter::{Outcome, SkipReason};
    use serde_json::json;

    match liva_formatter::format(source) {
        Outcome::Formatted(text) => json!({ "source": text }),
        Outcome::Skipped { source, reason } => match reason {
            SkipReason::Syntax(diagnostics) => json!({ "source": source, "diagnostics": diagnostics }),
            SkipReason::Comment => json!({ "source": source, "reason": "Unsupported comment placement" }),
            SkipReason::MixedLineEndings => json!({ "source": source, "reason": "Mixed line endings" }),
            SkipReason::Unsupported(kind) => json!({ "source": source, "reason": format!("Unsupported formatting for {kind:?}") }),
        },
    }.to_string()
}
