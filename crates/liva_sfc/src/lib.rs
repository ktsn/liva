//! Vue custom block boundaries in original UTF-8 byte offsets.
pub mod presence;

use std::ops::Range;
use vize_l0::Allocator;
use vize_l1::container::{ContainerErrorCode, ContainerFormat, Vue, vue::boundary::split_blocks};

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
    // The compatibility splitter used for incomplete edits follows JS comments
    // inside scripts. Vue ends raw blocks at the first HTML closing tag.
    let arena = Allocator::default();
    let document = Vue.split(&arena, source);
    let mut blocks = document.blocks.iter().filter(|block| block.name == "liva");
    let first = blocks.next();

    for error in &document.errors {
        let offset = error.offset as usize;
        if first.is_none()
            && !source[offset..].split("<liva").skip(1).any(|tail| {
                tail.is_empty() || tail.starts_with([' ', '\r', '\n', '\t', '\x0c', '/', '>'])
            })
        {
            continue;
        }

        let message = match error.code {
            ContainerErrorCode::DuplicateBlock => continue,
            ContainerErrorCode::UncertainInterpolation => "Unclosed Vue interpolation",
            ContainerErrorCode::UnterminatedOpenTag => "Unterminated opening tag",
            ContainerErrorCode::MissingCloseTag => "Missing closing tag",
            ContainerErrorCode::SourceTooLarge => "Component exceeds the Vue parser size limit",
        };

        return Err(Error {
            offset,
            message: message.into(),
        });
    }

    let Some(block) = first else {
        return Ok(None);
    };

    let second = blocks.next();
    if block.close_tag.is_none_or(|tag| tag.start == tag.end)
        || block.attr("src").is_some()
        || second.is_some()
    {
        return Err(Error {
            offset: second.unwrap_or(block).open_tag.start as usize,
            message: "Expected exactly one inline <liva> block".into(),
        });
    }

    let body = block.content.start as usize..block.content.end as usize;
    // Vue accepts trailing attributes on a raw closing tag. Vize may
    // instead pick a later closing tag inside another custom block.
    for (index, _) in source[body.clone()].match_indices("</") {
        let tail = &source[body.start + index + 2..body.end];
        if tail
            .as_bytes()
            .get(..4)
            .is_some_and(|name| name.eq_ignore_ascii_case(b"liva"))
            && tail
                .as_bytes()
                .get(4)
                .is_some_and(|byte| byte.is_ascii_whitespace() || matches!(byte, b'/' | b'>'))
        {
            return Err(Error {
                offset: body.start + index,
                message: "Ambiguous </liva> closing tag".into(),
            });
        }
    }

    Ok(Some(body))
}

#[test]
fn raw_boundaries_follow_html_even_in_script_comments_and_custom_blocks() {
    let script = "<script setup>const x = 1 // comment</script>\n";
    let commented = format!("{script}<!-- </script><liva>motion a {{}}</liva> -->");
    assert!(inline(&commented).unwrap().is_none());

    let source = "<template/><liva>body</liva\x0c><docs>example </liva></docs>";
    assert_eq!(&source[inline(source).unwrap().unwrap()], "body");

    let unclosed = "<template lang=''>{{ unfinished</template><liva>motion a {}</liva>";
    assert!(inline(unclosed).is_err());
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
        "<template/><liva>body</liva x><docs>example </liva></docs>",
        "<template/><liva>body</LiVa /><docs>example </liva></docs>",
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
