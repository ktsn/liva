use super::{Field, Function, Parameter, Signature, Type};

pub const TIMEOUT: Function = Function {
    name: "timeout",
    signatures: &[Signature {
        parameters: &[Parameter {
            optional: false,
            name: "duration",
            value_type: Type::Number,
        }],
        return_type: Type::Record(&[Field {
            name: "elapsed",
            value_type: Type::Event,
        }]),
    }],
};
