//! Lexical symbols shared by expression checking and editor analysis.
use crate::ir::LetBinding;
use crate::{
    builtins,
    expression::{Name, Type},
};
use liva_syntax::{
    Range,
    ast::{self as syn, AstNode, HasHeader},
};
use std::cell::RefCell;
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
    Namespace(&'static [(&'static str, SymbolKind)]),
    Pending,
}

impl SymbolKind {
    /// A namespace can expose functions and constants. Record members are always values.
    pub fn member(&self, name: &str) -> Option<Self> {
        match self {
            Self::Namespace(members) => members
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, kind)| kind.clone()),
            Self::Value(ty) => ty.member(name).cloned().map(Self::Value),
            _ => None,
        }
    }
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
    properties: Arc<BTreeMap<String, BTreeSet<String>>>,
    owner: Option<String>,
    samples: RefCell<BTreeMap<usize, LetBinding>>,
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
            owner: None,
            properties: Arc::default(),
            samples: RefCell::default(),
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
            owner: None,
            properties: Arc::default(),
            samples: RefCell::default(),
        }
    }

    pub(crate) fn register_properties(&mut self, target: &str, block: &impl AstNode) {
        let properties = Arc::make_mut(&mut self.properties)
            .entry(target.into())
            .or_default();

        properties.extend(
            syn::animation_properties(block)
                .filter_map(|item| match item {
                    syn::AnimationProperty::Shorthand(value) if !value.is_attachment() => {
                        value.header()
                    }
                    syn::AnimationProperty::Keyframes(track) => track.header(),
                    _ => None,
                })
                .filter(|name| liva_syntax::is_identifier(name)),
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
    pub(crate) fn member_type(
        &self,
        root: &str,
        parent: &SymbolKind,
        member: &str,
    ) -> Option<SymbolKind> {
        match parent {
            SymbolKind::Value(Type::Target) => self
                .target_properties(root)?
                .contains(member)
                .then_some(SymbolKind::Value(ANIMATION_PROPERTY)),
            _ => parent.member(member),
        }
    }

    pub(crate) fn child(&self, owner: &str) -> Self {
        Self {
            symbols: BTreeMap::new(),
            parent: Some(Box::new(self.clone())),
            samples: RefCell::default(),
            properties: self.properties.clone(),
            owner: Some(owner.into()),
        }
    }

    /// Source edits can move a declaration without changing its lexical owner.
    /// Keep the owner in the runtime key so preview reuses only the same binding.
    pub(crate) fn qualify(&self, name: &str) -> String {
        match &self.owner {
            Some(owner) => format!("#{owner}:{name}"),
            None => name.into(),
        }
    }

    /// A grouped target lowers the same syntax once per target. Key the binding
    /// by the original byte offset so those reads share one draw.
    pub(crate) fn sample(
        &self,
        offset: usize,
        initializer: crate::expression::Expression,
    ) -> String {
        self.samples
            .borrow_mut()
            .entry(offset)
            .or_insert_with(|| LetBinding {
                name: format!("#{offset}:random"),
                initializer,
            })
            .name
            .clone()
    }

    /// Seal a scope after lowering all of its declarations and expressions.
    pub(crate) fn with_samples(&self, mut bindings: Vec<LetBinding>) -> Vec<LetBinding> {
        bindings.extend(self.samples.take().into_values());
        bindings
    }

    pub(crate) fn output_name(&self, name: &str) -> String {
        if self.owner.is_some() && self.local(name).is_none() {
            return self.parent.as_ref().unwrap().output_name(name);
        }

        if self.get(name).is_some_and(|symbol| {
            symbol.declaration.is_none() && symbol.value_type() == Some(&Type::Finished)
        }) {
            return "#finished".into();
        }

        self.qualify(name)
    }

    /// Authored names visible at this edit destination, before IR qualification.
    pub(crate) fn local_names(&self) -> Vec<String> {
        let mut names = vec![];
        let mut scope = self;

        while scope.owner.is_some() {
            names.extend(scope.symbols.keys().cloned());
            scope = scope.parent.as_ref().unwrap();
        }

        names
    }

    pub fn get(&self, name: &str) -> Option<&Symbol> {
        self.symbols
            .get(name)
            .or_else(|| self.parent.as_ref().and_then(|parent| parent.get(name)))
    }

    /// Resolve the lexical root before looking up a namespace member. A local
    /// declaration shadows the entire namespace, including its functions.
    pub fn lookup(&self, name: &str) -> Option<SymbolKind> {
        let mut path = name.split('.');
        let name = path.next()?;
        let root = self.get(name)?;

        path.try_fold(root.kind.clone(), |kind, member| {
            self.member_type(name, &kind, member)
        })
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
