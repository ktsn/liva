use super::Parser;
use crate::ast::{Role, motion_name, valid_sources};
use crate::lexer::{Token, TokenKind, semantic_tokens};
use crate::{Diagnostic, Range, is_name, is_property};

pub(super) struct Context {
    pub depth: usize,
    role: Role,
    pub track: bool,
    pub handler: bool,
    pub invalid_handler_item: bool,
    pub dangling_track: bool,
    deferred: Vec<ChildHeader>,
    layer_state: bool,
    // An unnamed state still restricts directional transitions.
    state_named: Option<bool>,
}

impl Context {
    pub fn document() -> Self {
        Self {
            depth: 0,
            role: Role::Document,
            track: false,
            handler: false,
            invalid_handler_item: false,
            dangling_track: false,
            deferred: vec![],
            layer_state: false,
            state_named: None,
        }
    }
}

// A later dangling ~> can turn a target into a track. Retain only the
// immediate child checks whose result or message depends on that distinction.
struct ChildHeader {
    slot: usize,
    range: Range,
    valid_in_target: bool,
}

fn invalid_name(range: Range, in_target: bool) -> Diagnostic {
    Diagnostic::error(
        "syntax.name",
        if in_target {
            "Expected a property track: property ~> { ... }"
        } else {
            "Invalid block header or identifier"
        },
        range,
    )
}

pub(super) struct Header {
    begin: usize,
    pub end: usize,
    pub condition: Option<usize>,
    pub parameters: Option<std::ops::Range<usize>>,
    pub lists: usize,
}

impl Header {
    pub fn new(begin: usize) -> Self {
        Self {
            begin,
            end: begin,
            condition: None,
            parameters: None,
            lists: 0,
        }
    }
}

pub(super) fn spelling(tokens: &[Token<'_>]) -> String {
    tokens
        .iter()
        .map(|t| {
            if t.kind == TokenKind::Comment {
                " "
            } else {
                t.text
            }
        })
        .collect()
}

impl Parser<'_> {
    pub(super) fn block(&mut self, parent: &mut Context, header: Header, track: bool, body: bool) {
        let tokens = &self.tokens[header.begin..header.end];
        let start = self.tokens[header.begin].start;
        let end = tokens.last().map_or(start, |t| t.range.end);
        let text = semantic_tokens(tokens);
        let text = text.as_str();
        let direct = header.begin..header.condition.unwrap_or(header.end);
        let list = self.tokens[direct.clone()]
            .iter()
            .filter(|t| !t.trivia)
            .nth(1)
            .is_some_and(|t| t.text == ",");
        let scope = if parent.depth == 1 {
            Role::Motion
        } else {
            parent.role
        };
        let role = scope.child(text, list, header.condition.is_some());
        parent.invalid_handler_item |= role != Role::Transition;
        let mut words = text.split_whitespace();
        let keyword = words.next();
        let name = words.next();

        // Reserve the parent's place before parsing children so diagnostics
        // stay in source order even when the enclosing block finishes last.
        let slot = self.structural_diagnostics.len();
        self.structural_diagnostics.push(vec![]);
        let mut context = Context {
            depth: parent.depth + 1,
            role,
            track,
            // Even malformed headers like on.p parse their bodies as handlers.
            handler: header.condition.is_some() && self.tokens[header.begin].text == "on",
            layer_state: role == Role::State && parent.role == Role::Layer,
            state_named: match role {
                Role::State => Some(name.is_some()),
                Role::Handler if parent.role == Role::State => parent.state_named,
                _ => None,
            },
            ..Context::document()
        };
        if body {
            self.items(&mut context);
        }

        let track = track || context.dangling_track;
        let target = role == Role::TargetOrTrack && !track;
        for child in context.deferred {
            if !target || !child.valid_in_target {
                self.structural_diagnostics[child.slot].push(invalid_name(child.range, target));
            }
        }

        let diagnostics = &mut self.structural_diagnostics[slot];
        let significant = self.tokens[direct].iter().filter(|t| !t.trivia);
        if role == Role::Handler {
            let range = Range {
                start,
                end: self.tokens[header.begin..header.end]
                    .iter()
                    .rev()
                    .find(|t| !t.trivia)
                    .unwrap()
                    .range
                    .end,
            };
            if parent.role != Role::Layer && !parent.layer_state {
                diagnostics.push(Diagnostic::error(
                    "syntax.event",
                    "on blocks belong inside a layer or one of its states",
                    range.clone(),
                ));
            }
            if context.invalid_handler_item {
                diagnostics.push(Diagnostic::error(
                    "syntax.event",
                    "on blocks accept only let, transition, and event declarations without a block decorator",
                    range,
                ));
            }
        }

        let valid = match role {
            _ if parent.role == Role::Document => {
                if let Some(params) = header.parameters {
                    motion_name(
                        &spelling(&self.tokens[header.begin..params.start]),
                        header.lists,
                        &spelling(&self.tokens[params.end..header.end]),
                    )
                    .is_some()
                } else {
                    motion_name(text, 0, "").is_some()
                }
            }
            Role::Layer | Role::State => {
                name.is_some_and(is_name)
                    && match words.next() {
                        None => true,
                        Some("initial") => {
                            role == Role::State
                                && parent.role == Role::Layer
                                && words.next().is_none()
                        }
                        Some("when") => words.next().is_some(),
                        _ => false,
                    }
            }
            Role::Handler => keyword == Some("on") && name.is_some(),
            Role::Transition => {
                let mut selector: Vec<_> = significant.map(|t| t.text).collect();
                let guard = header.condition.is_none_or(|begin| {
                    selector.pop() == Some("when")
                        && self.tokens[begin..header.end].iter().any(|t| !t.trivia)
                });
                guard
                    && match selector.as_slice() {
                        ["transition" | "enter" | "leave"] => true,
                        ["transition", sources @ .., "->", to] if is_name(to) => {
                            match parent.state_named {
                                Some(named) => named && sources.is_empty(),
                                None => valid_sources(sources),
                            }
                        }
                        _ => false,
                    }
            }
            Role::TargetOrTrack if !track => {
                let names = significant.filter(|t| is_name(t.text));
                if names.clone().nth(1).is_some() {
                    for token in names {
                        let name = token.text;
                        if matches!(name, "let" | "event")
                            || (parent.role == Role::Layer
                                && matches!(name, "state" | "transition" | "enter" | "leave"))
                        {
                            diagnostics.push(Diagnostic::error(
                                "syntax.target-name",
                                format!("Target name `{name}` cannot be grouped in this scope: a standalone block would be parsed as a declaration; rename this target"),
                                token.range.clone(),
                            ));
                        }
                    }
                }
                text.split(',').all(|name| is_name(name.trim()))
            }
            _ if track => {
                (text == "$layout" || is_property(text))
                    && (parent.role == Role::TargetOrTrack || parent.role.accepts_targets())
            }
            _ => {
                parent.depth == 4
                    && text.strip_suffix('%').is_some_and(|n| {
                        !n.is_empty()
                            && n.bytes()
                                .all(|c| c.is_ascii_digit() || c == b'.' || c == b'-')
                    })
            }
        };

        if parent.role == Role::TargetOrTrack && (!valid || (track && role == Role::Other)) {
            parent.deferred.push(ChildHeader {
                slot,
                range: Range { start, end },
                valid_in_target: valid,
            });
        } else if !valid {
            diagnostics.push(invalid_name(Range { start, end }, false));
        }
    }
}
