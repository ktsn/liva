use crate::builtins::link::{HOLD, VECTOR};
use crate::expression::{
    ExprExt, Expression, ExpressionKind, Name, NamedEntry, Scope, SymbolKind, Type,
};
use crate::ir::LetBinding;
use liva_syntax::ast::{AstNode, HasHeader, Motion, Property, expression::Expr};
use liva_syntax::{Diagnostic, Range};
use std::collections::{BTreeMap, BTreeSet};

/// Numeric properties with a scalar or XYZ snapshot in the runtime CSS codec.
/// Inset shorthands combine multiple sides and have neither snapshot shape.
enum HoldShape {
    Scalar,
    Vector,
}

fn hold_shape(property: &str) -> Option<HoldShape> {
    match property {
        "translate" | "scale" => Some(HoldShape::Vector),
        "rotate" | "opacity" | "width" | "height" | "inline-size" | "block-size" | "top"
        | "right" | "bottom" | "left" | "inset-inline-start" | "inset-inline-end"
        | "inset-block-start" | "inset-block-end" => Some(HoldShape::Scalar),
        _ => None,
    }
}

/// A hold has no input from which to infer its snapshot shape. Follow vector
/// attachments through whole-value aliases before ordinary forward inference.
/// Leave invalid calls and cycles to the normal expression diagnostics.
pub(crate) fn infer_vector_holds(
    motion: &Motion,
    bindings: &BTreeMap<String, &Expr>,
    scope: &mut Scope,
) {
    let mut visited = BTreeSet::new();

    for property in motion.syntax().descendants().filter_map(Property::cast) {
        let Some(attachment) = property.attachment() else {
            continue;
        };

        if !matches!(
            property.header().as_deref().and_then(hold_shape),
            Some(HoldShape::Vector)
        ) {
            continue;
        }

        let mut current = attachment.to_output();

        while let Ok(Expression {
            kind: ExpressionKind::Reference { path },
        }) = current
        {
            let [name] = path.as_slice() else { break };
            let Some(binding) = bindings.get(&name.text) else {
                break;
            };

            if !visited.insert(name.text.clone()) {
                break;
            }

            current = binding.to_output();

            if let Ok(Expression {
                kind: ExpressionKind::Call { function, .. },
            }) = &current
                && function.text == HOLD.name
                && matches!(
                    scope.local(&name.text).map(|s| &s.kind),
                    Some(SymbolKind::Pending)
                )
                && binding.check(scope).is_ok()
            {
                scope.resolve(&name.text, Type::Controller(VECTOR));
            }
        }
    }
}

/// A relative controller with constant zero input keeps its entire captured
/// origin, contributes zero velocity and reads the displayed pose while inactive.
/// Reuse the existing binding, observation, release and cleanup path.
fn lower_hold(
    initializer: &mut Expression,
    property: &str,
    range: Range,
) -> Result<(), Diagnostic> {
    let ExpressionKind::Call {
        function,
        arguments,
    } = &mut initializer.kind
    else {
        unreachable!()
    };

    if function.text != HOLD.name {
        return Ok(());
    }

    let Some(shape) = hold_shape(property) else {
        return Err(Diagnostic::error(
            "semantic.controller",
            format!("Unsupported property for hold(): {property}"),
            range,
        ));
    };

    let argument = |name: &str, kind| NamedEntry {
        name: Name { text: name.into() },
        value: Expression { kind },
    };

    // Keep the authored call name. A local named `link` must not become a
    // dependency or shadow the relative-controller implementation.
    arguments.push(argument("input", ExpressionKind::Number { value: 0.0 }));

    // Selecting X gives the relative controller its XYZ snapshot. The zero
    // delta preserves every axis, including Y and Z.
    if matches!(shape, HoldShape::Vector) {
        arguments.push(argument(
            "component",
            ExpressionKind::String { value: "x".into() },
        ));
    }

    Ok(())
}

#[derive(PartialEq)]
struct AttachmentAddress {
    target: String,
    property: String,
}

// Declaration indices identify controller origins; aliases share their validation state.
enum Origin {
    Declaration(usize),
    Alias(String),
}

/// Owns lowered let declarations and their controller associations for one motion.
/// Register declarations before compiling styles, so aliases may refer forward.
/// Each controller must acquire one static target/property address; repeating that
/// address is allowed. Finish reports unmatched definitions at their originating initializer.
#[derive(Default)]
pub(crate) struct ControllerBindings {
    bindings: Vec<LetBinding>,
    origins: BTreeMap<String, Origin>,
    unmatched: BTreeMap<usize, Range>,
    addresses: BTreeMap<usize, AttachmentAddress>,
}

impl ControllerBindings {
    /// Keeps a lowered let and its inferred controller identity. The range identifies
    /// its initializer when an unmatched originating call must be diagnosed.
    pub(crate) fn declare(&mut self, binding: LetBinding, value_type: Option<&Type>, range: Range) {
        if matches!(value_type, Some(Type::Controller(_)))
            && !self.origins.contains_key(&binding.name)
        {
            let origin = match &binding.initializer.kind {
                ExpressionKind::Call { .. } => {
                    self.unmatched.insert(self.bindings.len(), range);
                    Origin::Declaration(self.bindings.len())
                }
                ExpressionKind::Reference { path } if path.len() == 1 => {
                    Origin::Alias(path[0].text.clone())
                }
                // Successful controller inference admits only calls and whole-value aliases.
                // Parentheses have already been removed by expression lowering.
                _ => unreachable!("controller declaration must be a call or alias"),
            };

            self.origins.insert(binding.name.clone(), origin);
        }

        self.bindings.push(binding);
    }

    /// Layer indices start at zero. State zero means common layer styles; one and
    /// above identify the layer's states in declaration order.
    pub(crate) fn scope(&mut self, layer: usize, state: usize) -> ControllerScope<'_> {
        ControllerScope {
            bindings: self,
            layer,
            state,
        }
    }

    fn origin(&mut self, name: &str) -> usize {
        let mut current = name.to_owned();
        let mut aliases = vec![];

        // The existing let inference rejects cycles and resolves forward references.
        // Cache every traversed alias, so later attachments do not repeat the chain.
        let origin = loop {
            match &self.origins[&current] {
                Origin::Declaration(index) => break *index,
                Origin::Alias(next) => {
                    let next = next.clone();
                    aliases.push(current);
                    current = next;
                }
            }
        };

        for alias in aliases {
            self.origins.insert(alias, Origin::Declaration(origin));
        }

        origin
    }

    /// Returns completed let IR and one diagnostic per unmatched originating call.
    pub(crate) fn finish(self) -> (Vec<LetBinding>, Vec<Diagnostic>) {
        let diagnostics = self
            .unmatched
            .into_values()
            .map(|range| {
                Diagnostic::error(
                    "semantic.controller",
                    "Controller is not bound to a property",
                    range,
                )
            })
            .collect();

        (self.bindings, diagnostics)
    }
}

/// Associates checked style bindings with their motion registry. Scope indices
/// preserve the stable synthetic names of independently owned inline controllers.
pub(crate) struct ControllerScope<'a> {
    bindings: &'a mut ControllerBindings,
    layer: usize,
    state: usize,
}

impl ControllerScope<'_> {
    /// Lowers a type-checked controller call or whole-value alias to a reference,
    /// assigning its originating call's address immediately. A second distinct
    /// address is rejected at the supplied style-declaration range.
    pub(crate) fn bind(
        &mut self,
        expression: Expression,
        target: &str,
        property: &str,
        range: Range,
    ) -> Result<Expression, Diagnostic> {
        let (origin, expression) = match &expression.kind {
            ExpressionKind::Reference { path } if path.len() == 1 => {
                (self.bindings.origin(&path[0].text), expression)
            }
            ExpressionKind::Call { .. } => {
                let name = format!(
                    "$controller_{}_{}_{target}_{property}",
                    self.layer, self.state
                );
                let origin = self.bindings.bindings.len();
                self.bindings.bindings.push(LetBinding {
                    name: name.clone(),
                    initializer: expression,
                });

                (
                    origin,
                    Expression {
                        kind: ExpressionKind::Reference {
                            path: vec![Name { text: name }],
                        },
                    },
                )
            }
            // The caller has checked the expression's controller type before lowering it.
            _ => unreachable!("controller attachment must be a call or alias"),
        };

        let address = AttachmentAddress {
            target: target.into(),
            property: property.into(),
        };

        // Keep validation state at the originating declaration, so aliases share
        // one address without adding compiler bookkeeping to expression IR.
        if let Some(previous) = self.bindings.addresses.get(&origin) {
            // Repeated declarations at this address share the lowered call.
            if previous == &address {
                return Ok(expression);
            }

            return Err(Diagnostic::error(
                "semantic.controller",
                "A controller may attach to exactly one target/property address",
                range,
            ));
        }

        self.bindings.unmatched.remove(&origin);
        lower_hold(
            &mut self.bindings.bindings[origin].initializer,
            property,
            range,
        )?;
        self.bindings.addresses.insert(origin, address);

        Ok(expression)
    }
}
