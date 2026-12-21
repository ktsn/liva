use vize_l1::container::vue::boundary::split_blocks;

/// Return the original byte ranges of top-level Liva bodies identified by Vize.
pub fn blocks(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut ranges = Vec::new();

    // Keep complete blocks visited before an incomplete SFC boundary.
    let _ = split_blocks(text, |block| {
        let loc = block.location;

        // Only paired tags have a closing span, even when their body is empty.
        if block.tag_name == b"liva" && loc.end < loc.tag_end {
            ranges.push(loc.start..loc.end);
        }

        true
    });

    ranges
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
