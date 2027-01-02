mod drag;
mod interaction;
pub(crate) mod link;
mod math;
mod timeout;
mod timing;

use crate::{expression::Type, scope::SymbolKind, target::ROOT_TARGET};

#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    pub name: &'static str,
    pub value_type: Type,
}

#[derive(Debug)]
pub struct Parameter {
    pub optional: bool,
    pub name: &'static str,
    pub value_type: Type,
}

#[derive(Debug)]
pub struct Function {
    pub name: &'static str,
    pub signatures: &'static [Signature],
}

#[derive(Debug)]
pub struct Signature {
    pub parameters: &'static [Parameter],
    /// `Type::Parameter` is supported as the result itself or as the type of
    /// direct controller fields. These fields share one fresh variable per call.
    pub return_type: Type,
}

pub fn functions() -> impl Iterator<Item = &'static Function> {
    [
        &timeout::TIMEOUT,
        &drag::DRAG,
        &link::LINK,
        &link::HOLD,
        &interaction::INTERACTION,
        &timing::TWEEN,
        &timing::SPRING,
        &timing::CUBIC_BEZIER,
        &timing::STEPS,
    ]
    .into_iter()
}

/// All names in the immutable parent environment; only the root is reserved.
pub fn symbols() -> impl Iterator<Item = (&'static str, SymbolKind, bool)> {
    std::iter::once((ROOT_TARGET, SymbolKind::Value(Type::Target), true))
        .chain(std::iter::once((
            "finished",
            SymbolKind::Value(Type::Event),
            false,
        )))
        .chain(
            [
                "linear",
                "ease",
                "easeIn",
                "easeOut",
                "easeInOut",
                "stepStart",
                "stepEnd",
            ]
            .into_iter()
            .map(|name| (name, SymbolKind::Value(Type::Easing), false)),
        )
        .chain(std::iter::once((
            "instant",
            SymbolKind::Value(Type::Timing),
            false,
        )))
        .chain(std::iter::once((
            "math",
            SymbolKind::Namespace(math::MEMBERS),
            false,
        )))
        .chain(functions().map(|function| (function.name, SymbolKind::Function(function), false)))
}
