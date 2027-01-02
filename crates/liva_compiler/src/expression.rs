use liva_syntax::ast::AstNode;
use liva_syntax::{
    Range,
    ast::expression::{Expr, ExprView, Name as AstName},
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum TemplatePart {
    Text(String),
    Expression(Expression),
}

/// Compile-time value types. String members contain decoded values, owned for
/// source inference or borrowed from immutable built-in metadata. Use assignability
/// for compatibility; representation equality does not normalize string sets.
#[derive(Debug, Clone, PartialEq)]
pub enum Type {
    Number,
    Boolean,
    String,
    StringLiteral(Cow<'static, str>),
    StringUnion(Cow<'static, [Cow<'static, str>]>),
    Timing,
    Easing,
    Target,
    Event,
    /// Implicitly quantified in a built-in result, shared across its fields.
    Parameter,
    /// One call's substitution, shared by aliases until a use fixes the type.
    Variable(Arc<OnceLock<Type>>),
    Controller(Cow<'static, [crate::builtins::Field]>),
    Record(&'static [crate::builtins::Field]),
    // Aliases can embed the same inferred record in several enclosing objects.
    Object(Arc<[(String, Type)]>),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(transparent)]
pub struct Name {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NamedEntry {
    pub name: Name,
    pub value: Expression,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExpressionKind {
    Object {
        properties: Vec<NamedEntry>,
    },
    Call {
        function: Name,
        arguments: Vec<NamedEntry>,
    },
    Number {
        value: f64,
    },
    Boolean {
        value: bool,
    },
    String {
        value: String,
    },
    Reference {
        path: Vec<Name>,
    },
    Unary {
        operator: String,
        operand: Box<Expression>,
    },
    Binary {
        operator: String,
        left: Box<Expression>,
        right: Box<Expression>,
    },
}

/// Serializable runtime IR, lowered from syntax views after validation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Expression {
    #[serde(flatten)]
    pub kind: ExpressionKind,
}

#[derive(Debug)]
pub(crate) struct TypeError {
    pub message: String,
    pub range: Range,
}

pub use crate::scope::{Scope, SymbolKind};
pub use liva_syntax::is_identifier as identifier;

/// Primitive categories govern scalar operations without widening inferred types.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrimitiveCategory {
    Number,
    Boolean,
    String,
}

impl Type {
    fn instantiate(&self) -> Self {
        match self {
            Self::Parameter => Self::Variable(Arc::default()),
            Self::Controller(fields) if fields.iter().any(|f| f.value_type == Self::Parameter) => {
                let variable = Self::Variable(Arc::default());
                let mut fields = fields.to_vec();
                for field in &mut fields {
                    if field.value_type == Self::Parameter {
                        field.value_type = variable.clone();
                    }
                }
                Self::Controller(fields.into())
            }
            _ => self.clone(),
        }
    }

    fn resolved(&self) -> &Self {
        match self {
            Self::Variable(cell) => cell.get().unwrap_or(self),
            _ => self,
        }
    }

    /// Constraints here are ground types, so substitutions cannot form cycles.
    fn unify(&self, expected: &Self) -> bool {
        match self {
            Self::Variable(cell) => cell.get_or_init(|| expected.clone()) == expected,
            _ => self == expected,
        }
    }

    /// Fixed controllers such as link choose their snapshot from arguments.
    /// Only a quantified snapshot receives constraints from its attachment.
    pub(crate) fn constrain_snapshot(&self, expected: Option<&Self>) -> bool {
        if let Self::Controller(fields) = self
            && let Some(field) = fields.iter().find(|field| field.name == "value")
            && let variable @ Self::Variable(cell) = &field.value_type
        {
            if let Some(snapshot) = expected {
                return variable.unify(snapshot);
            }

            // Attachments are collected at the originating call before any reads.
            // Recover unbound calls as scalars without replacing an alias's shape.
            cell.get_or_init(|| Self::Number);
        }

        true
    }

    /// Members in declaration order for expression checking and editor queries.
    pub(crate) fn members(&self) -> impl Iterator<Item = (&str, &Type)> {
        let (builtin, inferred): (&[_], &[_]) = match self {
            Self::Record(fields) => (fields, &[]),
            Self::Controller(fields) => (fields.as_ref(), &[]),
            Self::Object(fields) => (&[], fields),
            _ => (&[], &[]),
        };

        builtin
            .iter()
            .map(|field| (field.name, field.value_type.resolved()))
            .chain(inferred.iter().map(|(name, ty)| (name.as_str(), ty)))
    }

    pub(crate) fn member(&self, name: &str) -> Option<&Type> {
        self.members()
            .find_map(|(key, ty)| (key == name).then_some(ty))
    }

    /// The primitive category of a scalar value; records and opaque built-ins have none.
    pub fn primitive_category(&self) -> Option<PrimitiveCategory> {
        match self {
            Self::Number => Some(PrimitiveCategory::Number),
            Self::Boolean => Some(PrimitiveCategory::Boolean),
            Self::String | Self::StringLiteral(_) | Self::StringUnion(_) => {
                Some(PrimitiveCategory::String)
            }
            _ => None,
        }
    }

    pub fn is_scalar(&self) -> bool {
        self.primitive_category().is_some()
    }

    /// Known finite decoded string members in stored order, including duplicates.
    /// Broad strings and non-string types yield no members. Values are borrowed.
    pub fn string_literals(&self) -> impl Iterator<Item = &str> {
        let values: &[Cow<'static, str>] = match self {
            Self::StringLiteral(value) => std::slice::from_ref(value),
            Self::StringUnion(values) => values.as_ref(),
            _ => &[],
        };

        values.iter().map(|value| value.as_ref())
    }

    /// Whether every value represented by this source type is permitted by `destination`.
    /// String sets compare decoded values, ignoring duplicates and order. Object
    /// literals must supply exactly the declared record fields, in any order.
    pub fn is_assignable_to(&self, destination: &Self) -> bool {
        match (self, destination) {
            (Self::StringLiteral(_) | Self::StringUnion(_), Self::String) => true,
            (Self::StringLiteral(source), Self::StringLiteral(target)) => source == target,
            (Self::StringLiteral(source), Self::StringUnion(target)) => target.contains(source),
            (Self::StringUnion(source), Self::StringLiteral(target)) => {
                source.iter().all(|member| member == target)
            }
            (Self::StringUnion(source), Self::StringUnion(target)) => {
                source.iter().all(|member| target.contains(member))
            }
            (Self::Object(fields), Self::Record(expected)) => {
                fields.len() == expected.len()
                    && expected.iter().all(|field| {
                        self.member(field.name)
                            .is_some_and(|ty| ty.is_assignable_to(&field.value_type))
                    })
            }
            _ => self == destination,
        }
    }
}

impl fmt::Display for Type {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Repeated aliases can expand exponentially. Bound the whole diagnostic or
        // hover by field count without truncating the inferred types themselves.
        self.format_type(formatter, &mut 256)
    }
}

impl Type {
    fn format_type(
        &self,
        formatter: &mut fmt::Formatter<'_>,
        fields_left: &mut usize,
    ) -> fmt::Result {
        match self {
            Self::Number => formatter.write_str("number"),
            Self::Boolean => formatter.write_str("boolean"),
            Self::String => formatter.write_str("string"),
            Self::StringLiteral(value) => {
                // JSON quoting escapes control characters and quotes while preserving Unicode.
                formatter.write_str(&serde_json::to_string(value).map_err(|_| fmt::Error)?)
            }
            Self::StringUnion(values) => {
                let members: BTreeSet<_> = values.iter().collect();

                for (index, member) in members.into_iter().enumerate() {
                    if index > 0 {
                        formatter.write_str(" | ")?;
                    }

                    formatter.write_str(&serde_json::to_string(member).map_err(|_| fmt::Error)?)?;
                }

                Ok(())
            }
            Self::Timing => formatter.write_str("timing"),
            Self::Easing => formatter.write_str("easing"),
            Self::Target => formatter.write_str("target"),
            Self::Event => formatter.write_str("event"),
            Self::Parameter | Self::Variable(_) => formatter.write_str("T"),
            Self::Controller(_) => formatter.write_str("controller"),
            Self::Record(_) | Self::Object(_) => {
                formatter.write_str("{ ")?;

                for (index, (name, ty)) in self.members().enumerate() {
                    if index > 0 {
                        formatter.write_str(", ")?;
                    }

                    if *fields_left == 0 {
                        formatter.write_str("…")?;
                        break;
                    }

                    *fields_left -= 1;
                    write!(formatter, "{name}: ")?;
                    ty.format_type(formatter, fields_left)?;
                }

                formatter.write_str(" }")
            }
        }
    }
}

fn name_error(name: &AstName, message: impl Into<String>) -> TypeError {
    TypeError {
        message: message.into(),
        range: name.range(),
    }
}

/// Preserve static playback addresses independently of the expression type.
/// Share nested records so repeated aliases cannot expand them exponentially.
#[derive(Debug, Clone)]
pub(crate) enum PlaybackOrigin {
    Path(Vec<Name>),
    Members(Arc<BTreeMap<String, PlaybackOrigin>>),
}

pub(crate) trait ExprExt {
    fn error(&self, message: impl Into<String>) -> TypeError;
    fn check(&self, scope: &Scope) -> Result<Type, TypeError>;
    fn dependencies(&self) -> BTreeMap<String, Range>;
    fn playback_origin(&self, scope: &Scope) -> Option<PlaybackOrigin>;
    fn to_output(&self, scope: &Scope) -> Result<Expression, TypeError> {
        self.lower(Some(scope))
    }

    fn lower(&self, scope: Option<&Scope>) -> Result<Expression, TypeError>;
}

fn operand(expr: &Expr, index: usize) -> Result<Expr, TypeError> {
    expr.operands()
        .nth(index)
        .ok_or_else(|| expr.error("Expected expression"))
}

fn output_entries(expr: &Expr, scope: Option<&Scope>) -> Result<Vec<NamedEntry>, TypeError> {
    expr.named_entries()
        .map(|entry| {
            Ok(NamedEntry {
                name: Name {
                    text: entry
                        .name()
                        .ok_or_else(|| expr.error("Expected entry name"))?
                        .text(),
                },
                value: entry
                    .value()
                    .ok_or_else(|| expr.error("Expected entry value"))?
                    .lower(scope)?,
            })
        })
        .collect()
}

impl ExprExt for Expr {
    fn error(&self, message: impl Into<String>) -> TypeError {
        TypeError {
            message: message.into(),
            range: self.range(),
        }
    }

    fn dependencies(&self) -> BTreeMap<String, Range> {
        let mut result = BTreeMap::new();
        for node in self.syntax().descendants().filter_map(Expr::cast) {
            let name = match node.view() {
                ExprView::Reference => node.names().next(),
                ExprView::Call => node.function(),
                _ => None,
            };

            if let Some(name) = name {
                result.entry(name.text()).or_insert_with(|| name.range());
            }
        }
        result
    }

    /// Resolve static target and completion aliases through the declaring scope.
    /// Reactive events keep their runtime identities and are not substituted.
    fn playback_origin(&self, scope: &Scope) -> Option<PlaybackOrigin> {
        if matches!(self.view(), ExprView::Parenthesized) {
            return self.operands().next()?.playback_origin(scope);
        }

        if matches!(self.view(), ExprView::Object) {
            let members: BTreeMap<_, _> = self
                .named_entries()
                .filter_map(|entry| {
                    Some((entry.name()?.text(), entry.value()?.playback_origin(scope)?))
                })
                .collect();

            return (!members.is_empty()).then(|| PlaybackOrigin::Members(Arc::new(members)));
        }

        if !matches!(self.view(), ExprView::Reference) {
            return None;
        }

        let mut names = self.names();
        let root = names.next()?.text();
        let symbol = scope.get(&root)?;
        if root == "finished" && symbol.declaration.is_none() {
            return Some(PlaybackOrigin::Path(vec![Name {
                text: "#finished".into(),
            }]));
        }

        let mut origin = symbol.origin.clone().or_else(|| {
            (symbol.value_type() == Some(&Type::Target))
                .then(|| PlaybackOrigin::Path(vec![Name { text: root }]))
        })?;

        for member in names {
            origin = match origin {
                PlaybackOrigin::Members(fields) => fields.get(&member.text())?.clone(),
                PlaybackOrigin::Path(mut path) => {
                    path.push(Name {
                        text: member.text(),
                    });
                    PlaybackOrigin::Path(path)
                }
            };
        }

        Some(origin)
    }

    fn check(&self, scope: &Scope) -> Result<Type, TypeError> {
        match self.view() {
            ExprView::Number => {
                if self.text().parse::<f64>().is_ok_and(f64::is_finite) {
                    Ok(Type::Number)
                } else {
                    Err(self.error("Non-finite expression number"))
                }
            }
            ExprView::Boolean => Ok(Type::Boolean),
            ExprView::String => Ok(Type::StringLiteral(
                self.string_value()
                    .map_err(|message| self.error(message))?
                    .into(),
            )),
            ExprView::Parenthesized => operand(self, 0)?.check(scope),
            ExprView::Reference => {
                let path: Vec<_> = self.names().collect();
                let first = path
                    .first()
                    .ok_or_else(|| self.error("Expected variable name"))?;
                let symbol = scope.get(&first.text()).ok_or_else(|| {
                    name_error(first, format!("Unknown variable: {}", first.text()))
                })?;
                let mut kind = symbol.kind.clone();
                let mut current = first;

                for member in path.iter().skip(1) {
                    kind = scope
                        .member_type(&first.text(), &kind, &member.text())
                        .ok_or_else(|| {
                            if matches!(kind, SymbolKind::Value(Type::Target)) {
                                return name_error(
                                    member,
                                    format!(
                                        "Unknown animation property: {}.{}",
                                        first.text(),
                                        member.text()
                                    ),
                                );
                            }

                            name_error(
                                member,
                                format!(
                                    "Unknown variable member: {}",
                                    path.iter().map(AstName::text).collect::<Vec<_>>().join(".")
                                ),
                            )
                        })?;
                    current = member;
                }

                match kind {
                    SymbolKind::Value(crate::scope::ANIMATION_PROPERTY) => {
                        Err(self.error("Expected an animation property event"))
                    }
                    SymbolKind::Value(value_type) => Ok(value_type),
                    SymbolKind::Namespace(_) => {
                        Err(name_error(current, "Namespace cannot be used as a value"))
                    }
                    SymbolKind::Function(_) => {
                        Err(name_error(current, "Functions cannot be used as values"))
                    }
                    SymbolKind::Pending => Err(name_error(
                        current,
                        format!("Unresolved variable: {}", current.text()),
                    )),
                }
            }
            ExprView::Object => {
                let mut fields = vec![];
                let mut seen = BTreeSet::new();

                for entry in self.named_entries() {
                    let name = entry
                        .name()
                        .ok_or_else(|| self.error("Expected property name"))?;

                    if !seen.insert(name.text()) {
                        return Err(name_error(
                            &name,
                            format!("Duplicate property: {}", name.text()),
                        ));
                    }

                    let value = entry
                        .value()
                        .ok_or_else(|| self.error("Expected property value"))?;
                    let ty = value.check(scope)?;

                    // Controller ownership is tracked by the binding that declares the call.
                    if matches!(ty, Type::Controller(_)) {
                        return Err(value.error("Controllers cannot be stored in object literals"));
                    }

                    fields.push((name.text(), ty));
                }

                Ok(Type::Object(fields.into()))
            }
            ExprView::Call => {
                let function = self.function_name();
                let name = self
                    .function_path()
                    .last()
                    .ok_or_else(|| self.error("Expected function name"))?;
                let kind = scope
                    .lookup(&function)
                    .ok_or_else(|| name_error(&name, format!("Unknown function: {function}")))?;

                let SymbolKind::Function(metadata) = kind else {
                    return Err(name_error(
                        &name,
                        format!("Value is not callable: {function}"),
                    ));
                };

                let mut seen = BTreeSet::new();
                let arguments: Vec<_> = self.named_entries().collect();

                for argument in &arguments {
                    let name = argument
                        .name()
                        .ok_or_else(|| self.error("Expected argument name"))?;

                    if !seen.insert(name.text()) {
                        return Err(name_error(
                            &name,
                            format!("Duplicate argument: {}", name.text()),
                        ));
                    }
                }

                let mut candidates: Vec<_> = metadata.signatures.iter().collect();

                for argument in &arguments {
                    let name = argument
                        .name()
                        .ok_or_else(|| self.error("Expected argument name"))?;
                    let value = argument
                        .value()
                        .ok_or_else(|| self.error("Expected argument value"))?;
                    let actual = value.check(scope)?;

                    let parameters: Vec<_> = metadata
                        .signatures
                        .iter()
                        .flat_map(|signature| signature.parameters)
                        .filter(|parameter| parameter.name == name.text())
                        .collect();

                    if parameters.is_empty() {
                        return Err(name_error(
                            &name,
                            format!("Unknown argument for {}: {}", function, name.text()),
                        ));
                    }

                    if !parameters
                        .iter()
                        .any(|parameter| actual.is_assignable_to(&parameter.value_type))
                    {
                        return Err(value.error(format!(
                            "Invalid argument type for {}.{}: expected {}, got {}",
                            function,
                            name.text(),
                            parameters[0].value_type,
                            actual
                        )));
                    }

                    candidates.retain(|signature| {
                        signature.parameters.iter().any(|parameter| {
                            parameter.name == name.text()
                                && actual.is_assignable_to(&parameter.value_type)
                        })
                    });
                }

                if let Some(signature) = candidates.iter().find(|signature| {
                    signature
                        .parameters
                        .iter()
                        .all(|parameter| parameter.optional || seen.contains(parameter.name))
                }) {
                    return Ok(signature.return_type.instantiate());
                }

                if let Some(signature) = candidates.first() {
                    let missing = signature
                        .parameters
                        .iter()
                        .filter(|parameter| !parameter.optional && !seen.contains(parameter.name))
                        .map(|parameter| parameter.name)
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(
                        self.error(format!("Missing argument for {}: {}", function, missing))
                    );
                }

                Err(self.error(format!(
                    "Incompatible argument groups for {}: {}",
                    function,
                    seen.into_iter().collect::<Vec<_>>().join(", ")
                )))
            }
            ExprView::Unary => {
                let value = operand(self, 0)?;
                let expected = if self.operator().as_deref() == Some("!") {
                    Type::Boolean
                } else {
                    Type::Number
                };
                if !value.check(scope)?.unify(&expected) {
                    return Err(value.error("Invalid unary operand type"));
                }
                Ok(expected)
            }
            ExprView::Binary => {
                let left = operand(self, 0)?;
                let right = operand(self, 1)?;
                let operator = self.operator().unwrap_or_default();
                let a = left.check(scope)?;
                let b = right.check(scope)?;
                if matches!(operator.as_str(), "+" | "-" | "*" | "/" | "%") {
                    if !a.unify(&Type::Number) {
                        return Err(left.error("Incompatible expression operands"));
                    }
                    if !b.unify(&Type::Number) {
                        return Err(right.error("Incompatible expression operands"));
                    }
                    return Ok(Type::Number);
                }
                let expected = match operator.as_str() {
                    "&&" | "||" => Some(PrimitiveCategory::Boolean),
                    _ => a.primitive_category(),
                };
                if !a.is_scalar() || a.primitive_category() != expected {
                    return Err(left.error("Incompatible expression operands"));
                }
                if a.primitive_category() != b.primitive_category() {
                    return Err(right.error("Incompatible expression operands"));
                }
                Ok(Type::Boolean)
            }
        }
    }

    fn lower(&self, scope: Option<&Scope>) -> Result<Expression, TypeError> {
        let kind = match self.view() {
            ExprView::Number => ExpressionKind::Number {
                value: self
                    .text()
                    .parse()
                    .map_err(|_| self.error("Expected number"))?,
            },
            ExprView::Boolean => ExpressionKind::Boolean {
                value: self.text() == "true",
            },
            ExprView::String => ExpressionKind::String {
                value: self.string_value().map_err(|message| self.error(message))?,
            },
            ExprView::Reference => {
                // Only completion events need a canonical address. Keep ordinary
                // target references lexical for controllers and other builtins.
                if let Some(PlaybackOrigin::Path(path)) =
                    scope.and_then(|s| self.playback_origin(s))
                    && (path.len() == 3 || path[0].text == "#finished")
                {
                    ExpressionKind::Reference { path }
                } else {
                    ExpressionKind::Reference {
                        path: self
                            .names()
                            .enumerate()
                            .map(|(index, name)| Name {
                                text: if let Some(scope) = scope.filter(|_| index == 0) {
                                    scope.output_name(&name.text())
                                } else {
                                    name.text()
                                },
                            })
                            .collect(),
                    }
                }
            }
            ExprView::Parenthesized => return operand(self, 0)?.lower(scope),
            ExprView::Call => ExpressionKind::Call {
                function: Name {
                    text: self.function_name(),
                },
                arguments: output_entries(self, scope)?,
            },
            ExprView::Object => ExpressionKind::Object {
                properties: output_entries(self, scope)?,
            },
            ExprView::Unary => ExpressionKind::Unary {
                operator: self.operator().unwrap_or_default(),
                operand: Box::new(operand(self, 0)?.lower(scope)?),
            },
            ExprView::Binary => ExpressionKind::Binary {
                operator: self.operator().unwrap_or_default(),
                left: Box::new(operand(self, 0)?.lower(scope)?),
                right: Box::new(operand(self, 1)?.lower(scope)?),
            },
        };
        if let Some(scope) = scope
            && let ExpressionKind::Call { function, .. } = &kind
            && function.text == "math.random"
        {
            let text = scope.sample(self.range().start, Expression { kind });

            return Ok(Expression {
                kind: ExpressionKind::Reference {
                    path: vec![Name { text }],
                },
            });
        }

        Ok(Expression { kind })
    }
}

pub fn parse(text: &str) -> Result<Expression, String> {
    parse_with_diagnostics(text)
        .and_then(|expr| expr.lower(None))
        .map_err(|error| error.message)
}

pub(crate) fn parse_with_diagnostics(text: &str) -> Result<Expr, TypeError> {
    let parsed = liva_syntax::parse_expression(text);
    if let Some(error) = parsed.diagnostics.into_iter().next() {
        return Err(TypeError {
            message: error.message,
            range: error.range,
        });
    }
    liva_syntax::ast::expression::from_container(&parsed.root).ok_or_else(|| TypeError {
        message: "Expected expression".into(),
        range: parsed.root.range(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::builtins::{Function, Parameter, Signature};

    #[test]
    fn generic_results_share_constraints_across_aliases_but_not_calls() {
        use crate::builtins::link::{XYZ, controller};

        static SAMPLE: Function = Function {
            name: "sample",
            signatures: &[Signature {
                parameters: &[Parameter {
                    name: "seed",
                    optional: false,
                    value_type: Type::Number,
                }],
                return_type: Type::Controller(Cow::Borrowed(&controller(
                    Type::Parameter,
                    Type::Parameter,
                ))),
            }],
        };

        let mut scope = Scope::motion();
        scope
            .declare(
                "sample".into(),
                SymbolKind::Function(&SAMPLE),
                Range { start: 0, end: 0 },
            )
            .unwrap();

        let check =
            |source: &str, scope: &Scope| parse_with_diagnostics(source).unwrap().check(scope);
        for (name, source) in [
            ("a", "sample(seed: 1)"),
            ("alias", "a"),
            ("b", "sample(seed: 2)"),
        ] {
            let ty = check(source, &scope).unwrap();
            scope
                .declare(
                    name.into(),
                    SymbolKind::Value(ty),
                    Range { start: 0, end: 0 },
                )
                .unwrap();
        }

        check("alias.velocity + 1", &scope).unwrap();
        let vector = Type::Record(XYZ);
        assert!(
            !check("a", &scope)
                .unwrap()
                .constrain_snapshot(Some(&vector))
        );

        assert!(
            check("b", &scope)
                .unwrap()
                .constrain_snapshot(Some(&vector))
        );
        check("b.value.x + b.velocity.z", &scope).unwrap();
        assert!(check("b.value + 1", &scope).is_err());
    }

    static CHOOSE: Function = Function {
        name: "choose",
        signatures: &[
            Signature {
                parameters: &[
                    Parameter {
                        name: "option",
                        optional: false,
                        value_type: Type::StringUnion(Cow::Borrowed(&[
                            Cow::Borrowed("x"),
                            Cow::Borrowed("y"),
                        ])),
                    },
                    Parameter {
                        name: "amount",
                        optional: false,
                        value_type: Type::Number,
                    },
                ],
                return_type: Type::Number,
            },
            Signature {
                parameters: &[
                    Parameter {
                        name: "option",
                        optional: false,
                        value_type: Type::StringLiteral(Cow::Borrowed("z")),
                    },
                    Parameter {
                        name: "enabled",
                        optional: false,
                        value_type: Type::Boolean,
                    },
                ],
                return_type: Type::Boolean,
            },
        ],
    };

    fn scope_with_options() -> Scope {
        let mut scope = Scope::motion();

        for (name, kind) in [
            ("choose", SymbolKind::Function(&CHOOSE)),
            ("broad", SymbolKind::Value(Type::String)),
            (
                "subset",
                SymbolKind::Value(Type::StringUnion(Cow::Borrowed(&[
                    Cow::Borrowed("y"),
                    Cow::Borrowed("x"),
                    Cow::Borrowed("y"),
                ]))),
            ),
        ] {
            scope
                .declare(name.into(), kind, Range { start: 0, end: 0 })
                .unwrap();
        }

        scope
    }

    #[test]
    fn argument_validation_and_overload_selection_share_assignability() {
        let scope = scope_with_options();

        for (expression, expected) in [
            ("choose(option: ('x'), amount: 1)", Type::Number),
            ("choose(option: subset, amount: 1)", Type::Number),
            ("choose(option: 'z', enabled: true)", Type::Boolean),
        ] {
            let actual = parse_with_diagnostics(expression)
                .unwrap()
                .check(&scope)
                .unwrap();

            assert_eq!(actual, expected, "{expression}");
        }
    }

    #[test]
    fn invalid_argument_diagnostics_use_type_notation_and_expression_range() {
        let scope = scope_with_options();
        let expression = "choose(option: broad, amount: 1)";

        let error = parse_with_diagnostics(expression)
            .unwrap()
            .check(&scope)
            .unwrap_err();

        assert_eq!(&expression[error.range.start..error.range.end], "broad");
        assert_eq!(
            error.message,
            "Invalid argument type for choose.option: expected \"x\" | \"y\", got string"
        );
    }

    #[test]
    fn compatible_arguments_must_belong_to_one_overload() {
        let scope = scope_with_options();
        let expression = "choose(option: 'z', amount: 1)";

        let error = parse_with_diagnostics(expression)
            .unwrap()
            .check(&scope)
            .unwrap_err();

        assert!(
            error
                .message
                .starts_with("Incompatible argument groups for choose:")
        );
    }

    #[test]
    fn finite_unions_compare_as_strings() {
        let scope = scope_with_options();

        for expression in [
            "subset == 'x'",
            "subset != broad",
            "subset <= broad",
            "'z' > subset",
        ] {
            let actual = parse_with_diagnostics(expression)
                .unwrap()
                .check(&scope)
                .unwrap();

            assert_eq!(actual, Type::Boolean, "{expression}");
        }
    }
}
