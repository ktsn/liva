use liva_syntax::{
    Diagnostic, Kind, SyntaxNode,
    ast::{
        AstNode, HasHeader, HasValue, Header, Layer, LayoutDeclaration, Motion, Property,
        Transition,
    },
    parse,
};

/// A skipped document is returned verbatim, even if some items were supported.
#[derive(Debug)]
pub enum Outcome<'a> {
    Formatted(String),
    Skipped { source: &'a str, reason: SkipReason },
}

/// Syntax diagnostics take precedence over unsupported formatting features.
#[derive(Debug)]
pub enum SkipReason {
    Syntax(Vec<Diagnostic>),
    Comment,
    MixedLineEndings,
    Unsupported(Kind),
}

/// Format a standalone, comment-free motion document with layers, bodyless
/// transitions and plain CSS declarations. Separate items with newlines instead
/// of semicolons, preserving header and value interiors.
/// Preserve final newline presence for nonempty output.
/// Use LF when the input has no line breaks. No semantic checks are run.
pub fn format(source: &str) -> Outcome<'_> {
    match render(source) {
        Ok(text) => Outcome::Formatted(text),
        Err(reason) => Outcome::Skipped { source, reason },
    }
}

fn render(source: &str) -> Result<String, SkipReason> {
    let parsed = parse(source);
    if !parsed.diagnostics.is_empty() {
        return Err(SkipReason::Syntax(parsed.diagnostics));
    }

    let root = parsed.root.syntax();
    // Trivia inside a quoted interpolation is invisible to a top-level lexer scan.
    for element in root.descendants_with_tokens() {
        match element.kind() {
            Kind::Trivia
                if element
                    .as_token()
                    .is_some_and(|t| !t.text().trim().is_empty()) =>
            {
                return Err(SkipReason::Comment);
            }
            Kind::Decorator | Kind::Error => return Err(SkipReason::Unsupported(element.kind())),
            _ => {}
        }
    }

    let newline = match source.find(['\r', '\n']) {
        Some(i) if source[i..].starts_with("\r\n") => "\r\n",
        Some(i) if source[i..].starts_with('\r') => "\r",
        _ => "\n",
    };
    if source
        .split(newline)
        .any(|part| part.contains(['\r', '\n']))
    {
        return Err(SkipReason::MixedLineEndings);
    }

    let mut output = String::with_capacity(source.len());
    items(source, root, 0, newline, &mut output)?;
    if !output.is_empty() && source.ends_with(newline) {
        output.push_str(newline);
    }
    Ok(output)
}

fn items(
    source: &str,
    parent: &SyntaxNode,
    depth: usize,
    newline: &str,
    output: &mut String,
) -> Result<(), SkipReason> {
    let mut previous = None;
    for element in parent.children_with_tokens() {
        if let Some(token) = element.as_token() {
            match token.text() {
                _ if token.kind() == Kind::Trivia => {}
                "{" | "}" => {}
                // Only item separators occur here. Semicolons inside CSS belong to Value.
                ";" if previous.is_some() => {}
                _ => return Err(SkipReason::Unsupported(token.kind())),
            }
            continue;
        }

        let node = element.into_node().unwrap();
        if node.kind() == Kind::Header {
            continue;
        }

        if depth > 0 || previous.is_some() {
            output.push_str(newline);
        }
        if previous.is_some_and(|kind| kind == Kind::Block || node.kind() == Kind::Block) {
            output.push_str(newline);
        }
        previous = Some(node.kind());
        let indent = "  ".repeat(depth);
        output.push_str(&indent);

        match node.kind() {
            Kind::Block
                if Motion::cast(node.clone()).is_some() || Layer::cast(node.clone()).is_some() =>
            {
                let header = node.child::<Header>().unwrap();
                output.push_str(header.text().trim_end());
                output.push_str(" {");
                items(source, &node, depth + 1, newline, output)?;
                output.push_str(newline);
                output.push_str(&indent);
                output.push('}');
            }
            Kind::Block => {
                let transition =
                    Transition::cast(node.clone()).ok_or(SkipReason::Unsupported(Kind::Block))?;
                let header = transition.header_node().unwrap();

                // A bodyless transition consists solely of its header, even when
                // an empty braced transition would have the same item count.
                if node.text_range() != header.syntax().text_range() {
                    return Err(SkipReason::Unsupported(Kind::Block));
                }

                // Without the semicolon these keywords can continue the header
                // across blank lines unless a guard already ended the header.
                if transition.condition().is_none()
                    && node
                        .next_sibling()
                        .and_then(|next| next.first_token())
                        .is_some_and(|token| matches!(token.text(), "when" | "initial"))
                {
                    return Err(SkipReason::Unsupported(Kind::Block));
                }
                output.push_str(header.text().trim_end());
            }
            Kind::Declaration if depth > 0 && LayoutDeclaration::cast(node.clone()).is_none() => {
                let property = Property::cast(node).unwrap();
                if property.is_attachment() {
                    return Err(SkipReason::Unsupported(Kind::Declaration));
                }
                output.push_str(property.header_node().unwrap().text().trim_end());
                output.push_str(": ");
                let value = property.value_node().unwrap();
                // A CSS escape can end in whitespace that belongs to a Text token.
                let range = value
                    .syntax()
                    .children_with_tokens()
                    .filter(|part| part.kind() != Kind::Trivia)
                    .map(|part| part.text_range())
                    .reduce(|a, b| a.cover(b))
                    .ok_or(SkipReason::Unsupported(Kind::Value))?;

                // An escape consumes CR alone, leaving LF as a declaration separator.
                // Replacing that separator with CRLF would duplicate the CR.
                if newline == "\r\n" && source[range].ends_with('\r') {
                    return Err(SkipReason::Unsupported(Kind::Value));
                }
                output.push_str(&source[range]);
            }
            kind => return Err(SkipReason::Unsupported(kind)),
        }
    }
    Ok(())
}
