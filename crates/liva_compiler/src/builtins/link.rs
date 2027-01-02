use super::{Field, Function, Parameter, Signature, Type};
use std::borrow::Cow;

pub const XY: &[Field] = &[
    Field {
        name: "x",
        value_type: Type::Number,
    },
    Field {
        name: "y",
        value_type: Type::Number,
    },
];
pub const XYZ: &[Field] = &[
    Field {
        name: "x",
        value_type: Type::Number,
    },
    Field {
        name: "y",
        value_type: Type::Number,
    },
    Field {
        name: "z",
        value_type: Type::Number,
    },
];
pub(crate) const fn controller(snapshot: Type, velocity: Type) -> [Field; 3] {
    [
        Field {
            name: "value",
            value_type: snapshot,
        },
        Field {
            name: "velocity",
            value_type: velocity,
        },
        Field {
            name: "attached",
            value_type: Type::Boolean,
        },
    ]
}

const SCALAR: &[Field] = &controller(Type::Number, Type::Number);
const VECTOR: &[Field] = &controller(Type::Record(XYZ), Type::Record(XYZ));

pub const LINK: Function = Function {
    name: "link",
    signatures: &[
        Signature {
            parameters: &[
                Parameter {
                    optional: false,
                    name: "input",
                    value_type: Type::Number,
                },
                Parameter {
                    optional: true,
                    name: "sensitivity",
                    value_type: Type::Number,
                },
            ],
            return_type: Type::Controller(Cow::Borrowed(SCALAR)),
        },
        Signature {
            parameters: &[
                Parameter {
                    optional: false,
                    name: "input",
                    value_type: Type::Number,
                },
                Parameter {
                    optional: false,
                    name: "component",
                    value_type: Type::StringUnion(Cow::Borrowed(&[
                        Cow::Borrowed("x"),
                        Cow::Borrowed("y"),
                    ])),
                },
                Parameter {
                    optional: true,
                    name: "sensitivity",
                    value_type: Type::Number,
                },
            ],
            return_type: Type::Controller(Cow::Borrowed(VECTOR)),
        },
        Signature {
            parameters: &[
                Parameter {
                    optional: false,
                    name: "input",
                    value_type: Type::Record(XY),
                },
                Parameter {
                    optional: true,
                    name: "sensitivity",
                    value_type: Type::Number,
                },
            ],
            return_type: Type::Controller(Cow::Borrowed(VECTOR)),
        },
    ],
};

pub const HOLD: Function = Function {
    name: "hold",
    signatures: &[Signature {
        parameters: &[],
        return_type: Type::Controller(Cow::Borrowed(&controller(Type::Parameter, Type::Parameter))),
    }],
};
