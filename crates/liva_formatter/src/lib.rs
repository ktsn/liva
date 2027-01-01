use std::collections::HashMap;

use liva_syntax::{
    Diagnostic, Kind, SyntaxNode,
    ast::{
        AstNode, HasHeader, HasValue, Header, Layer, LayoutDeclaration, LetBinding, Motion,
        Property, PropertyBlock, State, Target, Transition, TransitionSelector,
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
    let mut comments = HashMap::new();
    let mut comment_group = None;
    // Trivia inside a quoted interpolation is invisible to a top-level lexer scan.
    for element in root.descendants_with_tokens() {
        if element.kind() != Kind::Trivia
            && let Some((start, end)) = comment_group.take()
        {
            let offset = usize::from(element.text_range().start());
            let accepts_comments = element.kind() == Kind::Declaration
                || element.as_node().cloned().and_then(State::cast).is_some();
            if !accepts_comments || source[end..offset].trim_end_matches([' ', '\t']) != newline {
                return Err(SkipReason::Comment);
            }
            comments.insert(offset, &source[start..end]);
        }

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
                let text = token.text();
                let single_line_block =
                    text.starts_with("/*") && text.ends_with("*/") && !text.contains(['\r', '\n']);
                if !text.starts_with("//") && !single_line_block {
                    return Err(SkipReason::Comment);
                }
                // Unlike // tokens, block comments exclude trailing horizontal whitespace.
                let end = source.len() - source[end..].trim_start_matches([' ', '\t']).len();

                if let Some((first, previous_end)) = comment_group {
                    if source[previous_end..start].trim_end_matches([' ', '\t']) != newline {
                        return Err(SkipReason::Comment);
                    }
                    comment_group = Some((first, end));
                    continue;
                }

                if !source[..start]
                    .trim_end_matches([' ', '\t'])
                    .ends_with(newline)
                {
                    return Err(SkipReason::Comment);
                }

                if !token.parent().is_some_and(|parent| {
                    Layer::cast(parent.clone()).is_some()
                        || State::cast(parent.clone()).is_some()
                        || matches!(
                            Transition::cast(parent).and_then(|transition| transition.selector()),
                            Some(
                                TransitionSelector::Directional { .. }
                                    | TransitionSelector::General
                            )
                        )
                }) {
                    return Err(SkipReason::Comment);
                }
                comment_group = Some((start, end));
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
    items(source, root, 0, newline, &comments, &mut output)?;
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
    comments: &HashMap<usize, &str>,
    output: &mut String,
) -> Result<(), SkipReason> {
    #[derive(Clone, Copy, PartialEq)]
    enum Item {
        Block,
        BodylessTransition,
        Declaration,
        Let,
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
            Kind::Let if Motion::cast(parent.clone()).is_some() => Item::Let,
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

        if let Some(text) = comments.get(&usize::from(node.text_range().start())) {
            for line in text.split(newline) {
                output.push_str(line.trim_start_matches([' ', '\t']));
                output.push_str(newline);
                output.push_str(&indent);
            }
        }

        let empty_track = depth == 3 && is_empty_css_track(&node);
        match item {
            Item::Block
                if Motion::cast(node.clone()).is_some()
                    || (depth == 1
                        && Transition::cast(node.clone()).is_some_and(|transition| {
                            transition.condition().is_none()
                                && matches!(
                                    transition.selector(),
                                    Some(TransitionSelector::Enter | TransitionSelector::Leave)
                                )
                        })
                        && node.children().all(|child| {
                            child.kind() == Kind::Header || Target::cast(child).is_some()
                        }))
                    || (depth == 2
                        && Transition::cast(parent.clone()).is_some()
                        && node.children().all(|child| child.kind() == Kind::Header))
                    || Layer::cast(node.clone()).is_some()
                    || (depth == 2 && is_simple_layer_block(&node))
                    || (Target::cast(node.clone()).is_some()
                        && ((depth == 2 && Layer::cast(parent.clone()).is_some())
                            || (depth == 3
                                && (State::cast(parent.clone()).is_some()
                                    || is_guarded_directional_transition(parent))))
                        && node.children().all(|child| {
                            matches!(child.kind(), Kind::Header | Kind::Declaration)
                        }))
                    || empty_track =>
            {
                let header = node.child::<Header>().unwrap();
                output.push_str(header.text().trim_end());
                if empty_track {
                    output.push_str(" ~> {");
                } else {
                    output.push_str(" {");
                    items(source, &node, depth + 1, newline, comments, output)?;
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
            Item::Declaration
                if depth > 0
                    && (LayoutDeclaration::cast(node.clone()).is_none()
                        || Layer::cast(parent.clone()).is_some()
                        || State::cast(parent.clone()).is_some()
                        || (Target::cast(parent.clone()).is_some()
                            && parent.parent().is_some_and(|owner| {
                                Layer::cast(owner.clone()).is_some() || State::cast(owner).is_some()
                            }))) =>
            {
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
            Item::Let => {
                let binding = LetBinding::cast(node).unwrap();
                output.push_str("let ");
                output.push_str(binding.header_node().unwrap().text().trim_end());
                output.push_str(" = ");
                output.push_str(binding.value_node().unwrap().text().trim());
            }
            _ => return Err(SkipReason::Unsupported(node.kind())),
        }
    }
    Ok(())
}

fn is_guarded_directional_transition(node: &SyntaxNode) -> bool {
    Transition::cast(node.clone()).is_some_and(|transition| {
        transition.condition().is_some()
            && matches!(
                transition.selector(),
                Some(TransitionSelector::Directional { .. })
            )
    })
}

fn is_simple_layer_block(node: &SyntaxNode) -> bool {
    let selector = Transition::cast(node.clone()).and_then(|transition| transition.selector());
    let directional = matches!(selector, Some(TransitionSelector::Directional { .. }));
    let state = State::cast(node.clone()).is_some();

    (directional || selector == Some(TransitionSelector::General) || state)
        && node.children().all(|child| {
            matches!(child.kind(), Kind::Header | Kind::Declaration)
                || (directional && child.kind() == Kind::Block)
                || (state && Target::cast(child).is_some())
        })
}

fn is_empty_css_track(node: &SyntaxNode) -> bool {
    PropertyBlock::cast(node.clone()).is_some_and(|track| {
        track
            .header()
            .is_some_and(|name| name == "$layout" || liva_syntax::is_property(&name))
            && node.children_with_tokens().all(|part| {
                matches!(part.kind(), Kind::Header | Kind::Trivia)
                    || part
                        .as_token()
                        .is_some_and(|t| matches!(t.text(), "~>" | "{" | "}"))
            })
    })
}
