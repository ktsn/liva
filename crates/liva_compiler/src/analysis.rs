//! Editor-facing type information, using the compiler's motion scope and checker.
mod completion;
use crate::{
    Compiler, expression,
    scope::{Symbol, SymbolKind},
};
pub use completion::{Completion, CompletionEdit, completions};
use liva_syntax::ast::expression::{Expr, ExprView};
use liva_syntax::ast::{AstNode, HasHeader, HasItems};
use liva_syntax::{Range, parse};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct Hover {
    /// Derived from symbol metadata, for theme-controlled root-target highlighting.
    pub builtin_target: bool,
    pub range: Range,
    pub label: String,
}

/// Format a compiler type with the notation shared by hovers and diagnostics.
pub fn type_name(value: &expression::Type) -> String {
    value.to_string()
}

fn symbol_detail(name: &str, kind: &SymbolKind) -> Option<String> {
    match kind {
        SymbolKind::Value(value_type) => Some(type_name(value_type)),
        SymbolKind::Pending => None,
        SymbolKind::Namespace(_) => Some("namespace".into()),
        SymbolKind::Function(function) => Some(function_detail(name, function)),
    }
}

fn function_detail(name: &str, function: &crate::builtins::Function) -> String {
    function
        .signatures
        .iter()
        .map(|signature| {
            format!(
                "{}({}): {}",
                name,
                signature
                    .parameters
                    .iter()
                    .map(|parameter| format!(
                        "{}{}: {}",
                        parameter.name,
                        if parameter.optional { "?" } else { "" },
                        type_name(&parameter.value_type),
                    ))
                    .collect::<Vec<_>>()
                    .join(", "),
                type_name(&signature.return_type),
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn symbol_label(name: &str, kind: &SymbolKind) -> Option<String> {
    symbol_detail(name, kind).map(|detail| match kind {
        SymbolKind::Function(_) => detail,
        _ => format!("{name}: {detail}"),
    })
}

/// Build lexical environments once in parent-first CST order. A guard or
/// event header runs before its body exists and sees only enclosing names.
fn nested_scopes(
    compiler: &mut Compiler,
    motion: &liva_syntax::ast::Motion,
    scope: &expression::Scope,
) -> Vec<(Range, expression::Scope)> {
    let mut scopes = vec![(motion.range(), scope.clone())];
    for block in motion
        .syntax()
        .descendants()
        .skip(1)
        .filter_map(liva_syntax::ast::Block::cast)
    {
        if block.bindings().next().is_none() {
            continue;
        }

        let mut range = block.range();
        // Adjacent siblings share a boundary. Only cursor lookups may use
        // the end of a scope, for completions in unfinished blocks.
        let (_, parent) = scopes
            .iter()
            .rev()
            .find(|(outer, _)| (outer.start..outer.end).contains(&range.start))
            .unwrap();
        let bindings = compiler.let_bindings(&block);
        let nested = compiler.resolve_scope(parent.child("analysis"), &block, &bindings, vec![]);

        // A prefix decorator belongs to the body, unlike the activation guard.
        for decorator in block.decorators() {
            scopes.push((decorator.range(), nested.clone()));
        }

        if let Some(header) = block.header_node() {
            // A block with bindings has an opening brace after its header.
            // A cursor immediately before that brace still completes the header.
            range.start = header.range().end + 1;
        }

        scopes.push((range, nested));
    }
    scopes
}

fn scope_at(scopes: &[(Range, expression::Scope)], offset: usize) -> &expression::Scope {
    &scopes
        .iter()
        .rev()
        .find(|(range, _)| range.start <= offset && offset <= range.end)
        .unwrap()
        .1
}

pub fn hovers(source: &str) -> Vec<Hover> {
    let parsed = parse(source);
    let mut compiler = Compiler {
        diagnostics: parsed
            .diagnostics
            .into_iter()
            .map(|mut diagnostic| {
                if diagnostic.code == "syntax.expression" {
                    diagnostic.code = "semantic.expression".into();
                }
                diagnostic
            })
            .collect(),
        mappings: BTreeMap::new(),
        sources: BTreeMap::new(),
    };
    let mut result = vec![];

    for motion in parsed.root.motions() {
        if motion.name().is_none() {
            continue;
        }

        let parameters = compiler.parameters(&motion);
        let bindings = compiler.let_bindings(&motion);
        let scope = compiler.motion_scope(&motion, &parameters, &bindings);

        for parameter in motion.parameters() {
            if let Some(header) = parameter.header_node() {
                scan(&header.text(), header.range().start, &scope, &mut result);
            }
        }

        let scopes = nested_scopes(&mut compiler, &motion, &scope);
        for binding in motion
            .syntax()
            .descendants()
            .filter_map(liva_syntax::ast::LetBinding::cast)
        {
            let scope = scope_at(&scopes, binding.range().start);
            if let Some(header) = binding.header_node() {
                scan(&header.text(), header.range().start, scope, &mut result);
            }
        }

        expression_hovers(&motion, &scopes, 0, &mut result);

        for declaration in motion
            .syntax()
            .descendants()
            .filter_map(liva_syntax::ast::LayoutDeclaration::cast)
        {
            if let Some(header) = declaration.header_node() {
                result.push(Hover {
                    builtin_target: false,
                    range: liva_syntax::ast::significant_range(&header),
                    label: "$layout: fixed physical position/scale axes; none disables correction. Timing follows the ordinary cascade. Edit selection in source.".into(),
                });
            }
        }

        for target in motion
            .syntax()
            .descendants()
            .filter_map(liva_syntax::ast::Target::cast)
        {
            if let Some(header) = target.header_node() {
                scan(
                    header.text().split('@').next().unwrap_or_default(),
                    header.range().start,
                    &scope,
                    &mut result,
                );
            }
        }

        for decorator in motion
            .syntax()
            .descendants()
            .filter_map(liva_syntax::ast::Decorator::cast)
        {
            let value = liva_syntax::parse_expression(&decorator.expression_text());
            let mut local = vec![];

            expression_hovers(
                &value.root,
                &scopes,
                decorator.range().start + 1,
                &mut local,
            );

            for mut hover in local {
                hover.range.start += decorator.range().start + 1;
                hover.range.end += decorator.range().start + 1;
                result.push(hover);
            }
        }
    }

    result
}

// Preserve byte offsets while excluding comments and quoted text.
fn words(text: &str) -> Vec<(&str, usize)> {
    let mut result = vec![];
    let mut i = 0;

    while i < text.len() {
        let rest = &text[i..];
        let c = rest.chars().next().unwrap();

        if rest.starts_with("//") {
            i += rest.find('\n').unwrap_or(rest.len());
        } else if rest.starts_with("/*") {
            i += rest.find("*/").map_or(rest.len(), |end| end + 2);
        } else if matches!(c, '\'' | '"') {
            i += 1;

            while i < text.len() {
                let next = text[i..].chars().next().unwrap();
                i += next.len_utf8();

                if next == '\\' && i < text.len() {
                    i += text[i..].chars().next().unwrap().len_utf8();
                } else if next == c {
                    break;
                }
            }
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            i += 1;

            while i < text.len()
                && (text.as_bytes()[i].is_ascii_alphanumeric()
                    || matches!(text.as_bytes()[i], b'_' | b'-'))
            {
                i += 1;
            }

            result.push((&text[start..i], start));
        } else {
            i += c.len_utf8();
        }
    }

    result
}

fn scan(text: &str, base: usize, scope: &expression::Scope, result: &mut Vec<Hover>) {
    for (word, start) in words(text) {
        let previous_end = start + word.len();
        let label = scope
            .get(word)
            .and_then(|symbol| symbol_label(word, &symbol.kind));

        if let Some(label) = label {
            result.push(Hover {
                builtin_target: scope.get(word).is_some_and(Symbol::is_builtin_target),
                range: Range {
                    start: base + start,
                    end: base + previous_end,
                },
                label,
            });
        }
    }
}

fn expression_hovers(
    node: &impl AstNode,
    scopes: &[(Range, expression::Scope)],
    base: usize,
    result: &mut Vec<Hover>,
) {
    for expr in node.syntax().descendants().filter_map(Expr::cast) {
        if !matches!(expr.view(), ExprView::Reference | ExprView::Call) {
            continue;
        }

        let scope = scope_at(scopes, base + expr.range().start);
        let mut names = expr.names().chain(expr.function_path());
        let Some(first) = names.next() else {
            continue;
        };
        let mut path = first.text();
        let Some(symbol) = scope.get(&path) else {
            continue;
        };
        let mut kind = symbol.kind.clone();
        let Some(label) = symbol_label(&path, &kind) else {
            continue;
        };

        result.push(Hover {
            builtin_target: symbol.is_builtin_target(),
            range: first.range(),
            label,
        });

        for name in names {
            let Some(member) = scope.member_type(&first.text(), &kind, &name.text()) else {
                break;
            };
            kind = member;

            path.push('.');
            path.push_str(&name.text());
            if let Some(label) = symbol_label(&path, &kind) {
                result.push(Hover {
                    builtin_target: false,
                    range: name.range(),
                    label,
                });
            }
        }
    }
}
