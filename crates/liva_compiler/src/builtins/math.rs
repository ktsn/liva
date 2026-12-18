use super::{Function, Parameter, Signature, SymbolKind, Type};

const fn number(name: &'static str) -> Parameter {
    Parameter {
        name,
        optional: false,
        value_type: Type::Number,
    }
}

const VALUE: &[Parameter] = &[number("value")];
const PAIR: &[Parameter] = &[number("a"), number("b")];
const ANGLE: &[Parameter] = &[number("angle")];

macro_rules! numeric {
    ($name:literal, $($parameters:expr),+) => {
        (
            $name,
            SymbolKind::Function(&Function {
                name: $name,
                signatures: &[$(Signature {
                    parameters: $parameters,
                    return_type: Type::Number,
                }),+],
            }),
        )
    };
}

pub const MEMBERS: &[(&str, SymbolKind)] = &[
    ("pi", SymbolKind::Value(Type::Number)),
    numeric!("random", &[], &[number("min"), number("max")]),
    numeric!("abs", VALUE),
    numeric!("min", PAIR),
    numeric!("max", PAIR),
    numeric!("clamp", &[number("value"), number("min"), number("max")]),
    numeric!("floor", VALUE),
    numeric!("ceil", VALUE),
    numeric!("round", VALUE),
    numeric!("sqrt", VALUE),
    numeric!("hypot", &[number("x"), number("y")]),
    numeric!("sin", ANGLE),
    numeric!("cos", ANGLE),
    numeric!("tan", ANGLE),
    numeric!("atan2", &[number("y"), number("x")]),
];
