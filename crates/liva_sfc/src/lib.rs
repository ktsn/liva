//! Vue custom block boundaries in original UTF-8 byte offsets.
use std::ops::Range;
use vize_l0::{Allocator, ErrorCode};
use vize_l1::{container::vue::boundary::split_blocks, markup::parse_component};

/// A boundary failure at an original UTF-8 byte offset.
#[derive(Debug)]
pub struct Error {
    pub offset: usize,
    pub message: String,
}

/// Recover every paired body before an incomplete edit, including empty bodies.
pub fn blocks(source: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let _ = split_blocks(source, |block| {
        let loc = block.location;

        if block.tag_name == b"liva" && loc.end < loc.tag_end {
            ranges.push(loc.start..loc.end);
        }

        true
    });

    ranges
}

/// Locate one paired inline block for compilation or rewriting. Unrelated
/// components return None. Ambiguous or incomplete boundaries fail closed.
pub fn inline(source: &str) -> Result<Option<Range<usize>>, Error> {
    let mut body = None;
    let mut invalid = None;
    let mut templates = Vec::new();
    let result = split_blocks(source, |block| {
        let loc = block.location;
        match block.tag_name {
            b"liva" => {
                if body.is_some() || block.attrs.contains_key("src") || loc.end == loc.tag_end {
                    invalid.get_or_insert(loc.tag_start);
                }
                body = Some(loc.start..loc.end);
            }
            b"template" if block.attrs.get("lang").is_none_or(|lang| lang == "html") => {
                templates.push(loc.start..loc.end);
            }
            _ => {}
        }

        true
    });

    if let Err(error) = result
        && (body.is_some()
            || source[error.location.tag_start..]
                .split("<liva")
                .skip(1)
                .any(|tail| {
                    tail.is_empty() || tail.starts_with([' ', '\r', '\n', '\t', '\x0c', '/', '>'])
                }))
    {
        return Err(Error {
            offset: error.location.tag_start,
            message: error.message.to_string(),
        });
    }

    if let Some(offset) = invalid {
        return Err(Error {
            offset,
            message: "Expected exactly one inline <liva> block".into(),
        });
    }

    // Vize's boundary scanner can recover a closing template tag inside
    // an unfinished interpolation where Vue would consume the following block.
    if let Some(range) = &body {
        for template in templates.into_iter().filter(|t| t.end < range.start) {
            let text = &source[template.clone()];
            if !text.contains("{{") {
                continue;
            }

            let arena = Allocator::default();
            let parsed = parse_component(&arena, text).map_err(|_| Error {
                offset: template.start,
                message: "Template exceeds the Vue parser size limit".into(),
            })?;
            if let Some(error) = parsed
                .errors
                .iter()
                .find(|e| e.code == ErrorCode::MissingInterpolationEnd)
            {
                return Err(Error {
                    offset: template.start + error.offset as usize,
                    message: error.message(text).to_string(),
                });
            }
        }
    }

    Ok(body)
}

#[test]
fn strict_extraction_rejects_ambiguous_or_incomplete_documents() {
    for source in [
        "<liva/>",
        "<liva src='external.liv'/>",
        "<liva src=''>motion a {}</liva>",
        "<liva></liva><liva>motion a {}</liva>",
        "<liva>unfinished",
        "<liva>motion a {}</liva><style>",
        "<template>{{ unfinished</template><liva>motion a {}</liva>",
    ] {
        assert!(inline(source).is_err(), "{source}");
    }
}

#[test]
fn strict_extraction_ignores_unrelated_documents_and_preserves_body_bytes() {
    for source in [
        "<!-- <liva>example</liva> -->",
        "<style>unfinished",
        "<livable>",
    ] {
        assert!(inline(source).unwrap().is_none());
    }

    for body in ["", "\r\n日本😀\r\n"] {
        let text = format!("<template>雪</template>\r\n<liva lang='liva'>{body}</liva>");
        assert_eq!(&text[inline(&text).unwrap().unwrap()], body);
    }
}

#[test]
fn paired_blocks_keep_their_byte_ranges_before_an_incomplete_block() {
    let text = concat!(
        "<docs><liva>example</liva></docs>\r\n",
        "<liva/><liva></liva><liva lang=\"liva\">日本😀\r\n</liva>",
        "<liva>unfinished",
    );
    let empty = text.find("</liva><liva lang").unwrap();
    let start = text.find("日本").unwrap();

    assert_eq!(
        blocks(text),
        [empty..empty, start..start + "日本😀\r\n".len()]
    );
}
