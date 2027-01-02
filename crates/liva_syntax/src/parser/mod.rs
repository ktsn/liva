pub(crate) mod expression;
mod template;

use crate::ast::{
    AstNode, Block, Document, HasHeader, Layer, Motion, OnBlock, PropertyBlock, State, Target,
    Transition, significant_range,
};
use crate::lexer::{Token, TokenKind, lex};
use crate::{Diagnostic, Kind, Liva, Parse, Range, SyntaxNode, is_name, is_property};
use rowan::{GreenNodeBuilder, Language};

struct Parser<'a> {
    tokens: Vec<Token<'a>>,
    index: usize,
    len: usize,
    builder: GreenNodeBuilder<'static>,
    diagnostics: Vec<Diagnostic>,
    lexical_diagnostics: Vec<Diagnostic>,
    expression_diagnostics: Vec<Diagnostic>,
}

impl Parser<'_> {
    fn start(&mut self, kind: Kind) {
        self.builder.start_node(Liva::kind_to_raw(kind));
    }

    fn end(&mut self) {
        self.builder.finish_node();
    }

    fn at(&self) -> &str {
        self.tokens.get(self.index).map_or("", |t| t.text)
    }

    fn offset(&self) -> usize {
        self.tokens.get(self.index).map_or(self.len, |t| t.start)
    }

    fn bump(&mut self) {
        if let Some(t) = self.tokens.get(self.index) {
            self.builder.token(
                Liva::kind_to_raw(if t.trivia { Kind::Trivia } else { Kind::Text }),
                t.text,
            );
            self.index += 1;
        }
    }

    fn gap(&mut self) {
        while self.tokens.get(self.index).is_some_and(|t| t.trivia) {
            self.bump();
        }
    }

    fn error(&mut self, message: &str) {
        let start = self.offset();
        self.diagnostics.push(Diagnostic::error(
            "syntax.expected",
            message,
            Range {
                start,
                end: start + self.at().len(),
            },
        ));
    }

    fn items(&mut self, depth: usize, in_track: bool, in_handler: bool) {
        while self.index < self.tokens.len() {
            self.gap();
            if self.at().is_empty() || self.at() == "}" {
                break;
            }
            if self.at() == ";" {
                self.bump();
                continue;
            }

            if depth > 64 {
                self.error("Maximum block nesting exceeded");
                while !self.at().is_empty() {
                    self.bump();
                }
                return;
            }

            if self.at() == "@" {
                if depth < 2 {
                    self.error("Timing belongs inside a layer, state, transition, target, or property track");
                }
                self.decorator(in_track);
                continue;
            }

            let checkpoint = self.builder.checkpoint();
            let starts_target_list = depth >= 2
                && self.tokens[self.index..]
                    .iter()
                    .filter(|token| !token.trivia)
                    .nth(1)
                    .is_some_and(|token| token.text == ",");

            if self.at() == "event" && !starts_target_list {
                if depth != 1 && !in_handler {
                    self.error("Events must be declared directly inside a Motion or an on block");
                }
                self.builder
                    .start_node_at(checkpoint, Liva::kind_to_raw(Kind::Event));
                self.bump();

                while self
                    .tokens
                    .get(self.index)
                    .is_some_and(|token| token.trivia)
                    && !matches!(self.at(), "\n" | "\r")
                {
                    self.bump();
                }
                self.start(Kind::Header);

                while !matches!(self.at(), "" | "when" | "{" | "}" | ";" | "\n" | "\r") {
                    self.bump();
                }
                self.end();

                if self.at() == "when" {
                    self.bump();
                    self.start(Kind::Condition);
                    self.expression_region(true);
                    self.end();
                } else if !in_handler {
                    self.error("Expected event condition after when");
                }
                self.end();
                continue;
            }

            if self.at() == "let" && !starts_target_list {
                self.builder
                    .start_node_at(checkpoint, Liva::kind_to_raw(Kind::Let));
                self.bump();
                self.gap();
                self.start(Kind::Header);

                while !matches!(self.at(), "" | "=" | "{" | "}" | ";" | "\n" | "\r") {
                    self.bump();
                }
                self.end();

                if self.at() == "=" {
                    self.bump();
                    self.start(Kind::Value);
                    self.expression_region(false);
                    self.end();
                } else {
                    self.error("Expected let initializer after =");
                }
                self.end();
                continue;
            }

            let begin = self.index;
            self.start(Kind::Header);

            // Keep colons and newlines inside parentheses or brackets in the header
            // expression so a named argument's colon in a state condition is not mistaken
            // for a property declaration separator, with the preceding header as its name.
            let mut nesting_depth = 0usize;
            let mut header_words = 0;
            let mut transition_arrow = None;
            let mut handler = false;

            while !self.at().is_empty()
                && !matches!(self.at(), "{" | "}" | ";" | "~>" | ":=")
                && !(nesting_depth == 0 && self.at() == ":")
            {
                if nesting_depth == 0 && matches!(self.at(), "\n" | "\r") {
                    let continuation = self.tokens[self.index..].iter().find(|token| !token.trivia);

                    let target_header = depth >= 2
                        && self.tokens[begin..self.index]
                            .iter()
                            .filter(|token| !token.trivia)
                            .all(|token| is_name(token.text) || token.text == ",");
                    let after_comma = self.tokens[begin..self.index]
                        .iter()
                        .rev()
                        .find(|token| !token.trivia)
                        .is_some_and(|token| token.text == ",");
                    if target_header
                        && (after_comma
                            || continuation.is_some_and(|token| matches!(token.text, "," | "{")))
                    {
                        self.gap();
                        continue;
                    }

                    if depth >= 1
                        && matches!(
                            self.tokens[begin].text,
                            "layer" | "state" | "transition" | "enter" | "leave"
                        )
                        && continuation
                            .is_some_and(|token| matches!(token.text, "when" | "initial" | "{"))
                    {
                        self.gap();
                        continue;
                    }

                    break;
                }

                if !starts_target_list
                    && self.tokens[begin].text == "transition"
                    && self.at() == "->"
                {
                    transition_arrow = Some(header_words);
                }

                if depth >= 2
                    && transition_arrow.is_some_and(|arrow| header_words == arrow + 2)
                    && self.at() == "when"
                {
                    self.bump();
                    self.start(Kind::Condition);
                    self.expression_region(true);
                    self.end();
                    break;
                }

                if self.tokens[begin].text == "on"
                    && header_words == 1
                    && self.at() != ","
                    && !self.tokens[self.index].trivia
                {
                    handler = true;
                    self.start(Kind::Condition);
                    self.expression_region(true);
                    self.end();
                    break;
                }

                if !starts_target_list
                    && (depth == 1 || depth == 2)
                    && matches!(self.tokens[begin].text, "state" | "layer")
                    && header_words == 2
                    && self.at() == "when"
                {
                    self.bump();
                    self.start(Kind::Condition);
                    self.expression_region(true);
                    self.end();
                    break;
                }
                if !self.tokens[self.index].trivia {
                    header_words += 1;
                }

                if depth == 0 && self.tokens[begin].text == "motion" && self.at() == "(" {
                    self.parameters();
                } else {
                    match self.at() {
                        "(" | "[" => nesting_depth += 1,
                        ")" | "]" => nesting_depth = nesting_depth.saturating_sub(1),
                        _ => {}
                    }

                    self.bump();
                }
            }
            self.end();

            let track = self.at() == "~>";

            if track {
                self.bump();
                self.gap();
            }

            if transition_arrow.is_some() {
                if self.tokens[self.index..]
                    .iter()
                    .find(|token| !token.trivia)
                    .is_some_and(|token| token.text == "{")
                {
                    self.gap();
                } else {
                    self.builder
                        .start_node_at(checkpoint, Liva::kind_to_raw(Kind::Block));
                    self.end();
                    continue;
                }
            }

            if matches!(self.at(), ":" | ":=") {
                self.builder
                    .start_node_at(checkpoint, Liva::kind_to_raw(Kind::Declaration));
                let name = self.tokens[begin..self.index]
                    .iter()
                    .map(|t| {
                        if t.kind == TokenKind::Comment {
                            " "
                        } else {
                            t.text
                        }
                    })
                    .collect::<String>();
                if name.trim() != "$layout"
                    && !is_property(name.trim())
                    && (!in_track
                        || !name
                            .trim()
                            .strip_suffix('%')
                            .is_some_and(|v| v.parse::<f64>().is_ok()))
                {
                    self.error("Expected a property name");
                }
                let attachment = self.at() == ":=";
                self.bump();
                self.start(Kind::Value);

                if attachment {
                    self.expression_region(false);
                } else {
                    self.raw(in_track);
                }
                self.end();
                self.end();
            } else if self.at() == "{" {
                self.builder
                    .start_node_at(checkpoint, Liva::kind_to_raw(Kind::Block));
                self.bump();
                self.items(depth + 1, track, handler);

                if self.at() == "}" {
                    self.bump();
                } else {
                    self.error("Expected closing brace");
                }
                self.end();
            } else {
                self.error("Expected a block or declaration");
                if self.index == begin {
                    self.bump();
                }
            }
        }
    }

    fn parameters(&mut self) {
        self.start(Kind::Parameters);
        self.bump();
        self.gap();

        while !matches!(self.at(), "" | ")" | "{" | "}") {
            self.start(Kind::Parameter);
            self.start(Kind::Header);

            while !matches!(self.at(), "" | ":" | "," | ")" | "{" | "}") {
                self.bump();
            }
            self.end();

            if self.at() == ":" {
                self.bump();
                self.type_reference();
            } else {
                self.error("Expected parameter type annotation");
            }
            self.end();

            if self.at() != "," {
                break;
            }
            self.bump();
            self.gap();
        }

        if self.at() == ")" {
            self.bump();
        } else {
            self.error("Expected closing parameter parenthesis");
        }
        self.end();
    }

    // A declaration after an incomplete expression or parameter list
    // should remain part of the motion body.
    fn declaration_follows(&self) -> bool {
        let mut next = self.tokens[self.index + 1..]
            .iter()
            .filter(|token| !token.trivia)
            .map(|token| token.text);

        match (next.next(), next.next(), next.next()) {
            (Some("state" | "layer"), Some(name), Some("{" | "when")) => is_name(name),
            (Some("enter" | "leave" | "transition"), Some("{"), _) => true,
            // `transition * value` can multiply a parameter inside this expression.
            (Some("transition"), Some("->"), _) | (Some("transition"), Some("*"), Some("->")) => {
                true
            }
            (Some("transition"), Some(name), Some("->" | ",")) => is_name(name),
            // Handler events may omit the guard.
            (Some("event"), Some(name), _) => is_name(name),
            (Some("let"), Some(name), Some("=")) => is_name(name),
            _ => false,
        }
    }

    // With an incomplete parameter list even an empty motion body looks
    // like an object type. Only consume its braces if the following token
    // can continue the parameter list or start the actual motion body.
    fn object_type_follows(&self) -> bool {
        let mut tokens = self.tokens[self.index + 1..]
            .iter()
            .filter(|token| !token.trivia)
            .map(|token| token.text)
            .peekable();

        if matches!(tokens.peek(), Some(&";")) {
            return false;
        }

        let mut depth = 0usize;

        while let Some(text) = tokens.next() {
            match text {
                // A parenthesis can close an unfinished type. An opening
                // parenthesis belongs to a call or decorator in the body.
                ")" => return true,
                "(" => return false,
                // An interpolation has its own closing brace, even when
                // followed by a comma in a CSS value.
                "{" | "${" => depth += 1,
                "}" if depth == 0 => {
                    return matches!(tokens.next(), Some("," | ")" | "{") | None);
                }
                "}" => depth -= 1,
                _ => {}
            }
        }

        true
    }

    // Keep nested properties in one flat reference. If the parameter list
    // is incomplete, an opening brace after a type belongs to the motion.
    fn type_reference(&mut self) {
        self.start(Kind::TypeReference);
        self.gap();

        if self.at() == "{" && !self.object_type_follows() {
            self.end();
            return;
        }

        let mut depth = 0usize;
        let mut expects_type = true;

        while !matches!(self.at(), "" | ")") {
            match self.at() {
                "," | "}" if depth == 0 => break,
                "{" if !expects_type || self.declaration_follows() => break,
                "{" => depth += 1,
                "}" => depth -= 1,
                _ => {}
            }

            if !self.tokens[self.index].trivia {
                expects_type = self.at() == ":";
            }

            self.bump();
        }

        self.end();
    }

    fn timing_sibling(
        line: &[Token<'_>],
        target_start: Option<usize>,
        can_start_argument: bool,
        in_track: bool,
    ) -> bool {
        let mut words = line.iter().filter(|t| !t.trivia);
        let Some(first) = words.next() else {
            return false;
        };
        if target_start.is_some_and(|start| first.start >= start) {
            return true;
        }
        let first = first.text;
        match (first, words.next().map(|t| t.text)) {
            // Tracks only contain percentage frames, so a named argument with
            // a value cannot be a sibling property there.
            (_, Some(":")) if is_name(first) => {
                return !can_start_argument || (!in_track && words.next().is_some());
            }
            ("on" | "state" | "transition" | "layer" | "let" | "event", Some(word))
                if word != "," =>
            {
                return true;
            }
            _ => {}
        }

        line.iter()
            .take_while(|t| !matches!(t.text, "," | "("))
            .any(|t| matches!(t.text, ":" | ":=" | "~>" | "->" | "="))
    }

    // A trailing comma can separate arguments or continue a target list.
    // Walk back from the brace once to find the complete list, if any.
    fn target_start(&self, begin: usize) -> Option<usize> {
        if self.at() != "{" {
            return None;
        }
        let mut header = self.tokens[begin..self.index]
            .iter()
            .rev()
            .filter(|t| !t.trivia);
        let mut start = header.next().filter(|t| is_name(t.text))?.start;
        while header.next().is_some_and(|t| t.text == ",") {
            let Some(name) = header.next().filter(|t| is_name(t.text)) else {
                break;
            };
            start = name.start;
        }
        Some(start)
    }

    fn decorator(&mut self, in_track: bool) {
        self.start(Kind::Decorator);
        self.bump();
        let begin = self.index;
        let mut depth = 0usize;

        while !self.at().is_empty() {
            match self.at() {
                "{" | "}" | ";" => break,
                "@" if depth > 0 => break,
                "\n" | "\r" if depth == 0 => break,
                "(" | "[" => depth += 1,
                ")" | "]" => depth = depth.saturating_sub(1),
                _ => {}
            }
            self.index += 1;
        }

        // Without a closing delimiter a named argument can look exactly like
        // a property. Prefer the surrounding block at the first ambiguous line.
        if depth > 0 {
            let target_start = self.target_start(begin);
            let mut boundary = begin;
            let mut expects_argument = false;
            let mut lines =
                self.tokens[begin..self.index].split_inclusive(|t| matches!(t.text, "\n" | "\r"));
            while let Some(line) = lines.next() {
                // A bare name and colon can only continue the call when the
                // next line can supply a value, or the cursor is still there.
                let can_start_argument = expects_argument
                    && (in_track
                        || line.iter().any(|t| t.text == ":")
                            && match lines.clone().find(|line| line.iter().any(|t| !t.trivia)) {
                                Some(next) => {
                                    !Self::timing_sibling(next, target_start, false, in_track)
                                }
                                None => self.at().is_empty(),
                            });
                if boundary > begin
                    && Self::timing_sibling(line, target_start, can_start_argument, in_track)
                {
                    self.index = boundary - 1;
                    break;
                }
                if let Some(last) = line.iter().rev().find(|t| !t.trivia) {
                    expects_argument = matches!(last.text, "(" | ",");
                }
                boundary += line.len();
            }
        }

        // Empty decorators and unfinished calls need the gap at the cursor for
        // completion. Keep trailing trivia outside a completed timing edit.
        if depth == 0 {
            let tokens = &self.tokens[begin..self.index];
            self.index = begin
                + tokens.iter().rposition(|t| !t.trivia).map_or_else(
                    || {
                        tokens
                            .iter()
                            .take_while(|t| t.kind == TokenKind::Whitespace)
                            .count()
                    },
                    |last| last + 1,
                );
        }
        expression::emit(
            &self.tokens[begin..self.index],
            self.offset(),
            &mut self.builder,
            &mut self.expression_diagnostics,
        );
        self.end();
    }

    fn raw(&mut self, in_track: bool) {
        let mut stack = vec![];

        while !self.at().is_empty() {
            if stack.is_empty() && self.at() == "@" {
                self.decorator(in_track);
                break;
            }

            if self.at() == "${" {
                self.interpolation();
                continue;
            }
            if !self.tokens[self.index].parts.is_empty() {
                template::emit(
                    &self.tokens[self.index].parts,
                    &mut self.builder,
                    &mut self.expression_diagnostics,
                );
                self.index += 1;
                continue;
            }
            self.validate_url();
            let text = self.at();

            if text == "}" {
                break;
            }

            if stack.is_empty() && matches!(text, ";" | "\n" | "\r") {
                break;
            }

            match text {
                "(" => stack.push(")"),
                "[" => stack.push("]"),
                ")" | "]" => {
                    if stack.pop() != Some(text) {
                        self.error("Mismatched delimiter");
                    }
                }
                "{" => {
                    self.error("Unexpected brace in value");
                }
                _ => {}
            }

            self.bump();
        }

        if !stack.is_empty() {
            self.error("Unclosed value group");
        }
    }

    fn validate_url(&mut self) {
        let invalid = if self.at() == "://" {
            Some(self.index)
        } else if self.at().eq_ignore_ascii_case("url") {
            let mut following =
                (self.index + 1..self.tokens.len()).filter(|&index| !self.tokens[index].trivia);
            if let Some(open) = following
                .next()
                .filter(|&index| self.tokens[index].text == "(")
            {
                match following.next() {
                    Some(index) if self.tokens[index].kind == TokenKind::String => None,
                    Some(index) => Some(index),
                    None => Some(open),
                }
            } else {
                None
            }
        } else {
            None
        };

        if let Some(index) = invalid {
            self.diagnostics.push(Diagnostic::error(
                "syntax.url",
                "URLs must be enclosed in quotes",
                self.tokens[index].range.clone(),
            ));
        }
    }

    fn expression_region(&mut self, header: bool) {
        let begin = self.index;
        let mut stack = vec![];

        while !self.at().is_empty() {
            let text = self.at();
            if matches!(text, "\n" | "\r") && !stack.is_empty() && self.declaration_follows() {
                break;
            }

            if matches!(text, "\n" | "\r") && stack.is_empty() {
                let next = self.tokens[self.index + 1..]
                    .iter()
                    .find(|token| !token.trivia);
                if next.is_some_and(|token| matches!(token.text, "&&" | "||")) {
                    self.index += 1;
                    continue;
                }
            }
            if (text == "}" && stack.last() != Some(&"}"))
                || text == ";"
                || (header && text == "{")
                || (stack.is_empty() && matches!(text, "\n" | "\r"))
                || (header && stack.is_empty() && text == ":")
            {
                break;
            }

            match text {
                "(" => stack.push(")"),
                "[" => stack.push("]"),
                ")" | "]" => {
                    if stack.pop() != Some(text) && !header {
                        self.error("Mismatched delimiter");
                    }
                }
                "{" => stack.push("}"),
                "}" => {
                    stack.pop();
                }
                _ => {}
            }
            self.index += 1;
        }
        if !header && !stack.is_empty() {
            self.error("Unclosed value group");
        }

        expression::emit(
            &self.tokens[begin..self.index],
            self.offset(),
            &mut self.builder,
            &mut self.expression_diagnostics,
        );
    }

    fn interpolation(&mut self) {
        let begin = self.index;
        let start = self.offset();
        let mut end = begin + 1;
        while end < self.tokens.len() {
            template::split_boundary(&mut self.tokens, end);
            if matches!(self.tokens[end].text, "}" | "\n" | "\r") {
                break;
            }
            end += 1;
        }
        let closed = self.tokens.get(end).is_some_and(|token| token.text == "}");

        // Interpolation contents are diagnosed by the expression parser. Lexical
        // string/comment errors here would duplicate the enclosing recovery error.
        let offset = self.tokens.get(end).map_or(self.len, |token| token.start);
        self.lexical_diagnostics.retain(|diagnostic| {
            diagnostic.range.start < start || diagnostic.range.start >= offset
        });

        if !closed {
            let range = Range { start, end: offset };
            if !self
                .tokens
                .get(end.saturating_sub(1))
                .is_some_and(|token| token.text.ends_with('}'))
            {
                self.lexical_diagnostics.push(Diagnostic::error(
                    "syntax.interpolation",
                    "Unclosed interpolation",
                    range.clone(),
                ));
            }
            self.expression_diagnostics.push(Diagnostic::error(
                "syntax.expression",
                "Unclosed CSS interpolation",
                range,
            ));
            while self.index < end {
                self.bump();
            }
            return;
        }

        self.start(Kind::Interpolation);
        self.bump();
        expression::emit(
            &self.tokens[self.index..end],
            self.tokens[end].start,
            &mut self.builder,
            &mut self.expression_diagnostics,
        );
        self.index = end;
        self.bump();
        self.end();
    }
}

pub fn parse(source: &str) -> Parse {
    let (tokens, diagnostics) = lex(source);
    let mut p = Parser {
        tokens,
        index: 0,
        len: source.len(),
        builder: GreenNodeBuilder::new(),
        diagnostics: vec![],
        lexical_diagnostics: diagnostics,
        expression_diagnostics: vec![],
    };
    p.start(Kind::Document);
    p.items(0, false, false);

    while !p.at().is_empty() {
        p.error("Unexpected closing brace");
        p.bump();
    }
    p.end();

    let root = SyntaxNode::new_root(p.builder.finish());
    let root = Document::cast(root).unwrap();
    p.lexical_diagnostics
        .sort_by_key(|diagnostic| diagnostic.range.start);
    p.lexical_diagnostics.append(&mut p.diagnostics);
    p.lexical_diagnostics.append(&mut p.expression_diagnostics);
    p.diagnostics = p.lexical_diagnostics;
    validate_blocks(&root, 0, &mut p.diagnostics);

    for reference in root
        .syntax()
        .descendants()
        .filter_map(crate::ast::TypeReference::cast)
    {
        // Missing annotations retain the compiler's existing semantic.type diagnostic.
        if !reference.semantic_text().is_empty()
            && let Err(error) = reference.annotation()
        {
            p.diagnostics.push(error);
        }
    }

    Parse {
        root,
        diagnostics: p.diagnostics,
    }
}

fn validate_blocks(node: &impl AstNode, depth: usize, diagnostics: &mut Vec<Diagnostic>) {
    for block in node.children::<Block>() {
        if let Some(event) = OnBlock::cast(block.syntax().clone()) {
            validate_event_structure(&event, diagnostics);
        }

        let header = block.header().unwrap_or_default();
        let words: Vec<_> = header.split_whitespace().collect();
        let valid = if depth == 0 {
            Motion::cast(block.syntax().clone())
                .and_then(|motion| motion.name())
                .is_some()
        } else if Layer::cast(block.syntax().clone()).is_some() {
            match words.as_slice() {
                ["layer", name] => is_name(name),
                ["layer", name, "when", ..] => is_name(name) && words.len() > 3,
                _ => false,
            }
        } else if OnBlock::cast(block.syntax().clone()).is_some() {
            words.first() == Some(&"on") && words.len() > 1
        } else if State::cast(block.syntax().clone()).is_some() {
            match words.as_slice() {
                ["state", name] => is_name(name),
                ["state", name, "initial"] => depth == 2 && is_name(name),
                ["state", name, "when", ..] => is_name(name) && words.len() > 3,
                _ => false,
            }
        } else if let Some(transition) = Transition::cast(block.syntax().clone()) {
            transition.selector().is_some()
        } else if PropertyBlock::cast(block.syntax().clone()).is_some() {
            (header == "$layout" || is_property(&header))
                && block.syntax().parent().is_some_and(|parent| {
                    Target::cast(parent.clone()).is_some()
                        || Layer::cast(parent.clone()).is_some()
                        || State::cast(parent.clone()).is_some()
                        || Transition::cast(parent).is_some()
                })
        } else if let Some(target) = Target::cast(block.syntax().clone()) {
            let references = target.references();
            if references.len() > 1 {
                let in_layer = target.syntax().parent().and_then(Layer::cast).is_some();
                for (name, range) in references {
                    if matches!(name.as_str(), "let" | "event")
                        || (in_layer
                            && matches!(name.as_str(), "state" | "transition" | "enter" | "leave"))
                    {
                        diagnostics.push(Diagnostic::error(
                            "syntax.target-name",
                            format!("Target name `{name}` cannot be grouped in this scope: a standalone block would be parsed as a declaration; rename this target"),
                            range,
                        ));
                    }
                }
            }
            header.split(',').all(|name| is_name(name.trim()))
        } else {
            depth == 4
                && header.strip_suffix('%').is_some_and(|n| {
                    !n.is_empty()
                        && n.bytes()
                            .all(|c| c.is_ascii_digit() || c == b'.' || c == b'-')
                })
        };

        if !valid {
            diagnostics.push(Diagnostic::error(
                "syntax.name",
                if block
                    .syntax()
                    .parent()
                    .is_some_and(|parent| Target::cast(parent).is_some())
                {
                    "Expected a property track: property ~> { ... }"
                } else {
                    "Invalid block header or identifier"
                },
                block.header_node().unwrap().range(),
            ));
        }

        validate_blocks(&block, depth + 1, diagnostics);
    }
}

fn validate_event_structure(event: &OnBlock, diagnostics: &mut Vec<Diagnostic>) {
    let layer = event
        .syntax()
        .parent()
        .and_then(Layer::cast)
        .or_else(|| Layer::cast(event.enclosing_state()?.syntax().parent()?));
    let range = || significant_range(&event.header_node().expect("on block has a header"));

    if layer.is_none() {
        diagnostics.push(Diagnostic::error(
            "syntax.event",
            "on blocks belong inside a layer or one of its states",
            range(),
        ));
    }

    if event.syntax().children().any(|child| {
        !matches!(child.kind(), Kind::Header | Kind::Let | Kind::Event)
            && Transition::cast(child).is_none()
    }) || event.decorators().next().is_some()
    {
        diagnostics.push(Diagnostic::error(
            "syntax.event",
            "on blocks accept only let, transition, and event declarations without a block decorator",
            range(),
        ));
    }
}
