//! Parameter annotations are type syntax, independent of runtime expressions.
use super::{AstNode, TypeReference};
use crate::{Diagnostic, Kind, Liva, Range, is_identifier};
use rowan::SyntaxToken;
use std::collections::BTreeSet;

/// Named types keep their byte range for compiler diagnostics. Object properties
/// and decoded string choices retain source order. Only choices may repeat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeAnnotation {
    Named(String, Range),
    StringUnion(Vec<String>),
    Object(Vec<(String, TypeAnnotation)>),
}

impl TypeReference {
    /// Decode the parameter type, including nested object properties. Malformed
    /// syntax reports the offending token or the insertion point at the end.
    pub fn annotation(&self) -> Result<TypeAnnotation, Diagnostic> {
        let tokens: Vec<_> = self
            .syntax()
            .children_with_tokens()
            .filter_map(|element| element.into_token())
            .collect();

        let mut parser = TypeParser {
            tokens: &tokens,
            end: self.range().end,
            line_break: false,
        };
        parser.gap();

        let annotation = parser.annotation(0)?;

        if !parser.tokens.is_empty() {
            // Only quoted strings can form unions, including their first member.
            if let TypeAnnotation::Named(_, range) = annotation {
                return Err(Diagnostic::error(
                    "syntax.type",
                    "Expected quoted string union member",
                    range,
                ));
            }

            return Err(parser.error("Unexpected token after parameter type"));
        }

        Ok(annotation)
    }
}

struct TypeParser<'a> {
    tokens: &'a [SyntaxToken<Liva>],
    end: usize,
    line_break: bool,
}

impl TypeParser<'_> {
    fn at(&self) -> &str {
        self.tokens.first().map_or("", |token| token.text())
    }

    fn range(&self) -> Range {
        let Some(token) = self.tokens.first() else {
            return Range {
                start: self.end,
                end: self.end,
            };
        };

        let range = token.text_range();

        Range {
            start: u32::from(range.start()) as usize,
            end: u32::from(range.end()) as usize,
        }
    }

    fn error(&self, message: &str) -> Diagnostic {
        Diagnostic::error("syntax.type", message, self.range())
    }

    fn gap(&mut self) {
        self.line_break = false;

        while let [token, rest @ ..] = self.tokens {
            if token.kind() != Kind::Trivia {
                break;
            }

            self.line_break |= token.text().contains(['\n', '\r']);
            self.tokens = rest;
        }
    }

    fn bump(&mut self) {
        self.end = self.range().end;
        self.tokens = &self.tokens[1..];
        self.gap();
    }

    fn annotation(&mut self, depth: usize) -> Result<TypeAnnotation, Diagnostic> {
        if self.at() == "{" {
            return self.object(depth);
        }

        if is_identifier(self.at()) {
            let named = TypeAnnotation::Named(self.at().into(), self.range());
            self.bump();

            return Ok(named);
        }

        let mut values = vec![];

        loop {
            if !self.at().starts_with(['\'', '"']) {
                let expected = if values.is_empty() {
                    "Expected a type name, quoted string or object type"
                } else {
                    "Expected quoted string union member"
                };

                return Err(self.error(expected));
            }

            let value =
                crate::literal::string_value(self.at()).map_err(|message| self.error(&message))?;
            values.push(value);
            self.bump();

            if self.at() != "|" {
                return Ok(TypeAnnotation::StringUnion(values));
            }

            self.bump();
        }
    }

    fn object(&mut self, depth: usize) -> Result<TypeAnnotation, Diagnostic> {
        if depth >= 64 {
            return Err(self.error("Maximum object type nesting exceeded"));
        }

        self.bump();
        let mut properties = vec![];
        let mut names = BTreeSet::new();

        while self.at() != "}" {
            if !is_identifier(self.at()) {
                return Err(self.error("Expected an object property name"));
            }

            let name = self.at().to_owned();

            if !names.insert(name.clone()) {
                return Err(self.error(&format!("Duplicate property: {name}")));
            }

            self.bump();

            if self.at() != ":" {
                return Err(self.error("Expected : after property name"));
            }

            self.bump();
            properties.push((name, self.annotation(depth + 1)?));

            if self.at() == "," {
                self.bump();
            } else if self.at() != "}" && !self.line_break {
                return Err(self.error("Expected a comma, line break or closing brace"));
            }
        }

        self.bump();
        Ok(TypeAnnotation::Object(properties))
    }
}
