use liva_syntax::{
    Diagnostic, Kind, SyntaxNode,
    ast::{
        AstNode, HasHeader, HasValue, Header, Layer, LayoutDeclaration, Motion, Property,
        PropertyBlock, State, Transition, TransitionSelector,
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

/// Format a standalone motion document with layers, bodyless
/// transitions and plain CSS declarations. Separate items with newlines instead
/// of semicolons, preserving header and value interiors.
/// Layers may contain unguarded states (including initial states) and guarded
/// directional transition blocks. Both accept plain CSS declarations or an
/// empty body. These transitions also accept empty CSS property tracks.
/// Consecutive bodyless transitions share a single newline. Separate their
/// group from other siblings with one blank line.
/// Allow one standalone `//` comment immediately above a plain declaration
/// directly inside a layer. Preserve its text at the declaration's indentation.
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

    let newline = match source.find(['\r', '\n']) {
        Some(i) if source[i..].starts_with("\r\n") => "\r\n",
        Some(i) if source[i..].starts_with('\r') => "\r",
        _ => "\n",
    };

    let root = parsed.root.syntax();
    let mut comment = None;
    // Trivia inside a quoted interpolation is invisible to a top-level lexer scan.
    for element in root.descendants_with_tokens() {
        match element.kind() {
            Kind::Trivia
                if element
                    .as_token()
                    .is_some_and(|t| !t.text().trim().is_empty()) =>
            {
                let token = element.as_token().unwrap();
                let range = token.text_range();
                let start = usize::from(range.start());
                let end = usize::from(range.end());
                if comment.is_some()
                    || !token.text().starts_with("//")
                    || !source[..start]
                        .trim_end_matches([' ', '\t'])
                        .ends_with(newline)
                {
                    return Err(SkipReason::Comment);
                }

                let layer = token
                    .parent()
                    .and_then(Layer::cast)
                    .ok_or(SkipReason::Comment)?;
                let declaration = layer
                    .syntax()
                    .children()
                    .find(|child| child.text_range().start() >= range.end())
                    .filter(|child| child.kind() == Kind::Declaration)
                    .ok_or(SkipReason::Comment)?;
                let offset = usize::from(declaration.text_range().start());
                if source[end..offset].trim_end_matches([' ', '\t']) != newline {
                    return Err(SkipReason::Comment);
                }
                comment = Some((offset, &source[range]));
            }
            Kind::Decorator | Kind::Error => return Err(SkipReason::Unsupported(element.kind())),
            _ => {}
        }
    }

    if source
        .split(newline)
        .any(|part| part.contains(['\r', '\n']))
    {
        return Err(SkipReason::MixedLineEndings);
    }

    let mut output = String::with_capacity(source.len());
    items(source, root, 0, newline, comment, &mut output)?;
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
    comment: Option<(usize, &str)>,
    output: &mut String,
) -> Result<(), SkipReason> {
    #[derive(Clone, Copy, PartialEq)]
    enum Item {
        Block,
        BodylessTransition,
        Declaration,
    }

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

        let item = match node.kind() {
            // A bodyless transition has only a header. Even an empty block has braces.
            Kind::Block if node.children_with_tokens().nth(1).is_none() => Item::BodylessTransition,
            Kind::Block => Item::Block,
            Kind::Declaration => Item::Declaration,
            kind => return Err(SkipReason::Unsupported(kind)),
        };

        if depth > 0 || previous.is_some() {
            output.push_str(newline);
        }
        if previous.is_some_and(|prev| prev != item || item == Item::Block) {
            output.push_str(newline);
        }
        previous = Some(item);
        let indent = "  ".repeat(depth);
        output.push_str(&indent);

        let empty_track = depth == 3 && is_empty_css_track(&node);
        match item {
            Item::Block
                if Motion::cast(node.clone()).is_some()
                    || Layer::cast(node.clone()).is_some()
                    || (depth == 2 && is_simple_layer_block(&node))
                    || empty_track =>
            {
                let header = node.child::<Header>().unwrap();
                output.push_str(header.text().trim_end());
                if empty_track {
                    output.push_str(" ~> {");
                } else {
                    output.push_str(" {");
                    items(source, &node, depth + 1, newline, comment, output)?;
                }
                output.push_str(newline);
                output.push_str(&indent);
                output.push('}');
            }
            Item::BodylessTransition => {
                let transition =
                    Transition::cast(node.clone()).ok_or(SkipReason::Unsupported(Kind::Block))?;
                let header = transition.header_node().unwrap();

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
            Item::Declaration if depth > 0 && LayoutDeclaration::cast(node.clone()).is_none() => {
                if let Some((offset, text)) = comment
                    && offset == usize::from(node.text_range().start())
                {
                    output.push_str(text);
                    output.push_str(newline);
                    output.push_str(&indent);
                }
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
            _ => return Err(SkipReason::Unsupported(node.kind())),
        }
    }
    Ok(())
}

fn is_simple_layer_block(node: &SyntaxNode) -> bool {
    let transition = Transition::cast(node.clone()).is_some_and(|transition| {
        transition.condition().is_some()
            && matches!(
                transition.selector(),
                Some(TransitionSelector::Directional { .. })
            )
    });

    (transition || State::cast(node.clone()).is_some_and(|state| state.condition().is_none()))
        && node.children().all(|child| {
            matches!(child.kind(), Kind::Header | Kind::Declaration)
                || (transition && child.kind() == Kind::Block)
        })
}

fn is_empty_css_track(node: &SyntaxNode) -> bool {
    PropertyBlock::cast(node.clone()).is_some_and(|track| {
        track
            .header()
            .is_some_and(|name| liva_syntax::is_property(&name))
            && node.children_with_tokens().all(|part| {
                matches!(part.kind(), Kind::Header | Kind::Trivia)
                    || part
                        .as_token()
                        .is_some_and(|t| matches!(t.text(), "~>" | "{" | "}"))
            })
    })
}
