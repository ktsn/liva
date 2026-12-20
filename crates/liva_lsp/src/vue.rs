//! Locate top-level SFC custom blocks without treating script strings as tags.
pub fn blocks(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut blocks = vec![];
    let mut cursor = 0;
    let mut depth = 0usize;
    let mut scan_interpolations = false;
    let mut pre_depth = None;
    let mut interpolation_close = 0;

    while let Some(relative) = text[cursor..]
        .find(|c| c == '<' || (scan_interpolations && pre_depth.is_none() && c == '{'))
    {
        let start = cursor + relative;

        // Comparisons and strings inside Vue interpolations can look like tags.
        if text[start..].starts_with('{') {
            cursor = start + 1;
            if text[start..].starts_with("{{") {
                cursor = start + 2;
                // Retry at the next opener after incomplete input, but search
                // for each closing delimiter only once.
                if interpolation_close < cursor {
                    interpolation_close = text[cursor..]
                        .find("}}")
                        .map_or(text.len(), |offset| cursor + offset);
                }
                if interpolation_close < text.len()
                    && is_complete_interpolation(&text[cursor..interpolation_close])
                {
                    cursor = interpolation_close + 2;
                }
            }
            continue;
        }

        if text[start + 1..].starts_with(char::is_whitespace) {
            cursor = start + 1;
            continue;
        }

        if text[start..].starts_with("<!--") {
            cursor = text[start + 4..]
                .find("-->")
                .map_or(text.len(), |end| start + 4 + end + 3);
            continue;
        }

        let Some((end, v_pre)) = tag_end(text, start, scan_interpolations) else {
            break;
        };
        // A comparison can look like an opening tag until the next
        // unquoted tag opener or logical operator.
        if !text[end..].starts_with('>') {
            cursor = end;
            continue;
        }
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
fn is_complete_interpolation(body: &str) -> bool {
    let mut chars = body.chars();

    while let Some(c) = chars.next() {
        if matches!(c, '\'' | '"' | '`') {
            let start = chars.as_str();
            if skip_string(&mut chars, c).is_none() {
                return false;
            }

            // During editing the apparent closing quote can instead open
            // an attribute containing the delimiter, or belong to host text.
            let tail = chars.as_str();
            let literal = &start[..start.len() - tail.len() - 1];
            if let Some((_, markup)) = literal.rsplit_once('<') {
                if c != '`' && starts_unexpected_word(tail) {
                    return false;
                }
                // A dangling operator after a possible attribute opener
                // cannot complete a binary expression.
                if starts_tag_with_attributes(markup)
                    && !markup.contains('>')
                    && markup.trim_end().ends_with('=')
                    && !tail.trim().is_empty()
                    && tail.trim().chars().all(|c| "+-*/%<>=!&|^?:".contains(c))
                {
                    return false;
                }
            }
            continue;
        }

        let after = chars.as_str();
        if c == '{' && after.starts_with('{') {
            return false;
        }
        if c != '<' {
            continue;
        }
        if after.starts_with('/') || after.starts_with("!--") || starts_tag_with_attributes(after) {
            return false;
        }
    }

    !body.trim_end().ends_with('>')
}

// Track nested ${...} expressions iteratively so editor input cannot
// exhaust the call stack.
fn skip_string(chars: &mut std::str::Chars<'_>, mut end: char) -> Option<()> {
    let mut parents = Vec::new();
    loop {
        let c = chars.next()?;
        if c == end {
            let Some(parent) = parents.pop() else {
                return Some(());
            };
            end = parent;
        } else if end == '}' {
            if matches!(c, '\'' | '"' | '`' | '{') {
                parents.push(end);
                end = if c == '{' { '}' } else { c };
            }
        } else if c == '\\' {
            chars.next()?;
        } else if end == '`' && c == '$' && chars.as_str().starts_with('{') {
            chars.next()?;
            parents.push(end);
            end = '}';
        }
    }
}

// Word operators can follow either a string or the RHS of a comparison.
fn starts_unexpected_word(text: &str) -> bool {
    let word = text
        .split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '$'))
        .next()
        .unwrap();
    !word.is_empty()
        && (!matches!(word, "in" | "instanceof" | "as" | "satisfies")
            || text[word.len()..].trim_start().is_empty())
}

fn starts_tag_with_attributes(after: &str) -> bool {
    if !after.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return false;
    }

    let rest = after
        .trim_start_matches(|c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'));
    if !rest.starts_with(char::is_whitespace) {
        return false;
    }

    let attributes = rest.trim_start();
    let value = attributes.trim_start_matches(|c: char| {
        c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '@' | '#' | '.')
    });
    if value.len() < attributes.len()
        && let Some(rhs) = value.trim_start().strip_prefix('=')
        && !rhs.starts_with(['=', '>'])
    {
        return true;
    }

    // A trailing minus followed by an operand belongs to the comparison.
    let name = &after[..after.len() - rest.len()];
    !name.ends_with(['-', ':'])
        && attributes.starts_with(|c: char| c.is_ascii_alphabetic())
        && starts_unexpected_word(attributes)
}

fn tag_end(text: &str, start: usize, in_template: bool) -> Option<(usize, bool)> {
    let mut v_pre = false;
    let mut quote = None;

    for (relative, c) in text[start + 1..].char_indices() {
        if let Some(current) = quote {
            if c == current {
                quote = None;
            }
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if matches!(c, '<' | '>')
            || (in_template
                && matches!(c, '&' | '|')
                && text[start + 2 + relative..].starts_with(c))
        {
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
