//! Locate top-level SFC custom blocks without treating script strings as tags.
pub fn blocks(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut blocks = vec![];
    let mut cursor = 0;
    let mut depth = 0usize;
    let mut scan_interpolations = false;
    let mut pre_depth = None;

    while let Some(relative) = text[cursor..]
        .find(|c| c == '<' || (scan_interpolations && pre_depth.is_none() && c == '{'))
    {
        let start = cursor + relative;

        // Comparisons and strings inside Vue interpolations can look like tags.
        if text[start..].starts_with('{') {
            cursor = start + 1;
            if let Some(expression) = text[start..].strip_prefix("{{") {
                if let Some(end) = interpolation_end(expression) {
                    cursor = start + 2 + end + 2;
                } else {
                    // Keep scanning tags without retrying every unmatched opening brace.
                    scan_interpolations = false;
                }
            }
            continue;
        }

        if text[start..].starts_with("<!--") {
            cursor = text[start + 4..]
                .find("-->")
                .map_or(text.len(), |end| start + 4 + end + 3);
            continue;
        }

        let Some((end, v_pre)) = tag_end(text, start) else {
            break;
        };
        let tag = &text[start + 1..end];
        let closing = tag.starts_with('/');
        let name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or("");
        cursor = end + 1;

        if closing {
            if pre_depth == Some(depth) {
                pre_depth = None;
            }
            depth = depth.saturating_sub(1);
            if depth == 0 {
                scan_interpolations = false;
            }
        } else if depth == 0 && matches!(name, "script" | "style" | "liva") && !tag.ends_with('/') {
            let closing = format!("</{name}>");
            let content_end = text[cursor..]
                .find(&closing)
                .map_or(text.len(), |relative| cursor + relative);

            if name == "liva" {
                blocks.push(cursor..content_end);
            }

            cursor = (content_end + closing.len()).min(text.len());
        } else if !tag.ends_with('/')
            && !matches!(
                name,
                "area"
                    | "base"
                    | "br"
                    | "col"
                    | "embed"
                    | "hr"
                    | "img"
                    | "input"
                    | "link"
                    | "meta"
                    | "param"
                    | "source"
                    | "track"
                    | "wbr"
            )
        {
            if depth == 0 {
                scan_interpolations = name == "template";
            }
            depth += 1;
            if v_pre && pre_depth.is_none() {
                pre_depth = Some(depth);
            }
        }
    }

    blocks
}

// Vue uses the first closing delimiter. Only look for host markup outside
// complete strings, and fall back to scanning tags for incomplete expressions.
fn interpolation_end(expression: &str) -> Option<usize> {
    let (body, _) = expression.split_once("}}")?;
    let mut chars = body.chars();

    while let Some(c) = chars.next() {
        if matches!(c, '\'' | '"' | '`') {
            loop {
                match chars.next()? {
                    '\\' => {
                        chars.next()?;
                    }
                    end if end == c => break,
                    _ => {}
                }
            }

            // An adjacent identifier means we paired with a quote in host text
            // (e.g. an attribute opener) while the string was still being typed.
            if chars
                .as_str()
                .starts_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '$'))
            {
                return None;
            }
            continue;
        }

        let after = chars.as_str();
        if c == '{' && after.starts_with('{') {
            return None;
        }
        if c != '<' {
            continue;
        }
        if after.starts_with('/') || after.starts_with("!--") {
            return None;
        }
        if after.starts_with(|c: char| c.is_ascii_alphabetic()) {
            let rest = after.trim_start_matches(|c: char| {
                c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')
            });
            if rest.starts_with(char::is_whitespace)
                && rest
                    .trim_start()
                    .starts_with(|c: char| c.is_ascii_alphabetic() || matches!(c, ':' | '@' | '#'))
            {
                return None;
            }
        }
    }

    (!body.trim_end().ends_with('>')).then_some(body.len())
}

fn tag_end(text: &str, start: usize) -> Option<(usize, bool)> {
    let mut v_pre = false;
    let mut quote = None;

    for (relative, c) in text[start + 1..].char_indices() {
        if let Some(current) = quote {
            if c == current {
                quote = None;
            }
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if c == '>' {
            return Some((start + 1 + relative, v_pre));
        } else if c.is_whitespace()
            && let Some(rest) = text[start + 1 + relative + c.len_utf8()..].strip_prefix("v-pre")
            && rest.starts_with(|c: char| c.is_whitespace() || matches!(c, '>' | '/' | '='))
        {
            v_pre = true;
        }
    }

    None
}
