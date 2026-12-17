use crate::expression::{Expression, ExpressionKind, Name, Type};
use crate::ir::LetBinding;
use liva_syntax::{Diagnostic, Range};
use std::collections::BTreeMap;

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
    next_id: usize,
    origins: BTreeMap<String, Origin>,
    unmatched: BTreeMap<usize, Range>,
    addresses: BTreeMap<usize, AttachmentAddress>,
}

impl ControllerBindings {
    /// Keeps a lowered let and its inferred controller identity. The range identifies
    /// its initializer when an unmatched originating call must be diagnosed.
    pub(crate) fn declare(&mut self, binding: LetBinding, value_type: Option<&Type>, range: Range) {
        self.register(&binding, value_type, range);
        self.bindings.push(binding);
    }

    pub(crate) fn register(
        &mut self,
        binding: &LetBinding,
        value_type: Option<&Type>,
        range: Range,
    ) {
        if matches!(value_type, Some(Type::Controller(_)))
            && !self.origins.contains_key(&binding.name)
        {
            let origin = match &binding.initializer.kind {
                ExpressionKind::Call { .. } => {
                    let id = self.next_id;
                    self.next_id += 1;
                    self.unmatched.insert(id, range);
                    Origin::Declaration(id)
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
    }

    /// Layer indices start at zero. State zero means common layer styles; one and
    /// above identify the layer's states in declaration order.
    pub(crate) fn scope<'a>(
        &'a mut self,
        layer: usize,
        state: usize,
        locals: &'a mut Vec<LetBinding>,
    ) -> ControllerScope<'a> {
        ControllerScope {
            bindings: self,
            locals,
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
    locals: &'a mut Vec<LetBinding>,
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
                let origin = self.bindings.next_id;
                self.bindings.next_id += 1;
                // An inline link that reads locals must be evaluated with the style
                // that owns it. Motion-only calls keep their existing lifetime.
                let bindings = if reads_local(&expression) {
                    &mut *self.locals
                } else {
                    &mut self.bindings.bindings
                };

                bindings.push(LetBinding {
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
        if self
            .bindings
            .addresses
            .get(&origin)
            .is_some_and(|previous| previous != &address)
        {
            return Err(Diagnostic::error(
                "semantic.controller",
                "A controller may attach to exactly one target/property address",
                range,
            ));
        }

        self.bindings.addresses.insert(origin, address);
        self.bindings.unmatched.remove(&origin);

        Ok(expression)
    }
}

fn reads_local(expression: &Expression) -> bool {
    match &expression.kind {
        ExpressionKind::Reference { path } => path[0].text.starts_with('#'),
        ExpressionKind::Call { arguments, .. } => arguments
            .iter()
            .any(|argument| reads_local(&argument.value)),
        ExpressionKind::Binary { left, right, .. } => reads_local(left) || reads_local(right),
        ExpressionKind::Unary { operand, .. } => reads_local(operand),
        ExpressionKind::Number { .. }
        | ExpressionKind::Boolean { .. }
        | ExpressionKind::String { .. } => false,
    }
}
