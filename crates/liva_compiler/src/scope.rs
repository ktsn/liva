//! Lexical symbols shared by expression checking and editor analysis.
use crate::{
    builtins,
    expression::{Name, Type},
};
use liva_syntax::{
    Range,
    ast::{self as syn, AstNode, HasHeader},
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Properties expose only the completion event and cannot themselves be read.
pub(crate) const ANIMATION_PROPERTY: Type = Type::Record(&[builtins::Field {
    name: "finished",
    value_type: Type::Event,
}]);

#[derive(Debug, Clone)]
pub enum SymbolKind {
    Value(Type),
    Function(&'static builtins::Function),
    Pending,
}

#[derive(Debug, Clone)]
pub struct Symbol {
    pub kind: SymbolKind,
    pub declaration: Option<Range>,
    pub reserved: bool,
    pub(crate) origin: Option<Vec<Name>>,
}

impl Symbol {
    pub fn is_builtin_target(&self) -> bool {
        self.reserved && self.value_type() == Some(&Type::Target)
    }

    /// Borrow the resolved value type; functions and pending bindings have no value type.
    pub fn value_type(&self) -> Option<&Type> {
        match &self.kind {
            SymbolKind::Value(value_type) => Some(value_type),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Scope {
    symbols: BTreeMap<String, Symbol>,
    parent: Option<Box<Scope>>,
    nested: bool,
    properties: Arc<BTreeMap<String, BTreeSet<String>>>,
}

#[derive(Debug)]
pub struct DeclarationError {
    pub message: String,
    pub previous: Option<Range>,
}

impl Scope {
    pub fn motion() -> Self {
        let mut builtins = Self {
            symbols: BTreeMap::new(),
            parent: None,
            nested: false,
            properties: Arc::default(),
        };

        for (name, kind, reserved) in builtins::symbols() {
            let previous = builtins.symbols.insert(
                name.into(),
                Symbol {
                    kind,
                    declaration: None,
                    reserved,
                    origin: None,
                },
            );
            assert!(previous.is_none(), "Duplicate built-in name: {name}");
        }

        Self {
            symbols: BTreeMap::new(),
            parent: Some(Box::new(builtins)),
            nested: false,
            properties: Arc::default(),
        }
    }

    pub(crate) fn register_properties(&mut self, target: &str, block: &impl AstNode) {
        let properties = Arc::make_mut(&mut self.properties)
            .entry(target.into())
            .or_default();

        properties.extend(
            syn::animation_properties(block).filter_map(|item| match item {
                syn::AnimationProperty::Shorthand(value) if !value.is_attachment() => {
                    value.header()
                }
                syn::AnimationProperty::Keyframes(track) => track.header(),
                _ => None,
            }),
        );
    }

    /// Read the declared receiver through the lexical alias, even if a child
    /// scope shadows the original name.
    pub(crate) fn target_properties(&self, name: &str) -> Option<&BTreeSet<String>> {
        let symbol = self.get(name)?;
        if symbol.value_type() != Some(&Type::Target) {
            return None;
        }

        let target = symbol.origin.as_ref().map_or(name, |path| &path[0].text);
        self.properties.get(target)
    }

    /// Traverse the same member types for checking, completion and hover.
    pub(crate) fn member_type<'a>(
        &self,
        root: &str,
        parent: &'a Type,
        member: &str,
    ) -> Option<&'a Type> {
        match parent {
            Type::Target => self
                .target_properties(root)?
                .contains(member)
                .then_some(&ANIMATION_PROPERTY),
            Type::Record(fields) | Type::Controller(fields) => fields
                .iter()
                .find(|field| field.name == member)
                .map(|field| &field.value_type),
            _ => None,
        }
    }

    pub(crate) fn child(&self) -> Self {
        Self {
            symbols: BTreeMap::new(),
            parent: Some(Box::new(self.clone())),
            nested: true,
            properties: self.properties.clone(),
        }
    }

    /// Use the declaration's byte offset to distinguish shadows and siblings in
    /// a single evaluation snapshot. Authored identifiers cannot contain '#'.
    pub(crate) fn output_name(&self, name: &str) -> String {
        if self.nested {
            if let Some(range) = self
                .local(name)
                .and_then(|symbol| symbol.declaration.as_ref())
            {
                return format!("#{}:{name}", range.start);
            }
            return self.parent.as_ref().unwrap().output_name(name);
        }
        name.into()
    }

    pub fn get(&self, name: &str) -> Option<&Symbol> {
        self.symbols
            .get(name)
            .or_else(|| self.parent.as_ref().and_then(|parent| parent.get(name)))
    }

    pub fn local(&self, name: &str) -> Option<&Symbol> {
        self.symbols.get(name)
    }

    pub fn is_reserved(&self, name: &str) -> bool {
        self.get(name).is_some_and(|symbol| symbol.reserved)
    }

    pub fn declare(
        &mut self,
        name: String,
        kind: SymbolKind,
        range: Range,
    ) -> Result<(), DeclarationError> {
        if self.is_reserved(&name) {
            return Err(DeclarationError {
                message: format!("{name} is a reserved built-in target"),
                previous: None,
            });
        }

        if let Some(previous) = self.local(&name) {
            return Err(DeclarationError {
                message: format!("Duplicate variable: {name}"),
                previous: previous.declaration.clone(),
            });
        }

        self.symbols.insert(
            name,
            Symbol {
                kind,
                declaration: Some(range),
                reserved: false,
                origin: None,
            },
        );

        Ok(())
    }

    pub(crate) fn resolve(&mut self, name: &str, value_type: Type, origin: Option<Vec<Name>>) {
        // Inference only resolves pending symbols declared in this local scope.
        let symbol = self
            .symbols
            .get_mut(name)
            .expect("type resolution requires a declared local");
        symbol.kind = SymbolKind::Value(value_type);
        symbol.origin = origin;
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Symbol)> {
        let mut visible = BTreeMap::new();

        if let Some(parent) = &self.parent {
            visible.extend(parent.iter());
        }

        visible.extend(
            self.symbols
                .iter()
                .map(|(name, symbol)| (name.as_str(), symbol)),
        );
        visible.into_iter()
    }
}
