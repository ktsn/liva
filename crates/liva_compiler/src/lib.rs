mod address;
pub mod analysis;
pub mod builtins;
mod controller_bindings;
mod diagnostic_source;
pub mod edits;
pub mod expression;
pub mod ir;
mod layout;
pub mod scope;
mod target;

use controller_bindings::{ControllerBindings, ControllerScope};
use diagnostic_source::{header_range, name_range, significant_range};
use expression::ExprExt;
use ir::*;
use liva_syntax::ast::expression::{Expr, from_container};
use liva_syntax::ast::{self as syn, AstNode, HasHeader, HasItems, HasValue};
use liva_syntax::{Diagnostic, Kind, Range, parse};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use target::{TargetId, TargetOrigin};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Compilation {
    pub schema_version: u32,
    pub definitions: Vec<Definition>,
    pub diagnostics: Vec<Diagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mappings: Option<BTreeMap<String, Mapping>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mapping {
    /// Names in the enclosing lexical scopes of a layer, state or transition.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub locals: Vec<String>,
    pub range: Range,
    pub kind: String,
}

struct Handler {
    event: expression::Expression,
    scope: expression::Scope,
    bindings: Vec<LetBinding>,
    transitions: Vec<usize>,
    occurrences: Vec<Occurrence>,
}

struct BindingView {
    name: String,
    initializer: Expr,
}

enum KeyframeTrack {
    Style,
    Transition,
}

struct Compiler {
    diagnostics: Vec<Diagnostic>,
    mappings: BTreeMap<String, Mapping>,
    sources: BTreeMap<String, liva_syntax::SyntaxNode>,
}

const EXPECTED_PARAMETER_TYPE: &str =
    "Expected primitive type number, boolean or string, quoted string choices, or an object type";

impl Compiler {
    fn parameters(&mut self, node: &syn::Motion) -> Vec<MotionParameter> {
        let mut parameters = vec![];

        for parameter in node.parameters() {
            let name = parameter.header().unwrap_or_default();

            if !expression::identifier(&name) || matches!(name.as_str(), "true" | "false") {
                self.error(
                    "semantic.parameter",
                    "Invalid parameter identifier",
                    &parameter,
                );
            }

            let reference = match parameter.type_reference() {
                Some(reference) if !reference.semantic_text().is_empty() => reference,
                reference => {
                    let end = reference.map_or_else(
                        || name_range(&parameter).end,
                        |reference| reference.range().end,
                    );
                    self.error_range(
                        "semantic.type",
                        EXPECTED_PARAMETER_TYPE,
                        Range { start: end, end },
                    );

                    continue;
                }
            };

            let annotation = match reference.annotation() {
                Ok(annotation) => annotation,
                // The syntax parser has already reported the ranged annotation error.
                Err(_) => continue,
            };

            if let Some(value_type) = self.parameter_type(annotation) {
                parameters.push(MotionParameter { name, value_type });
            }
        }

        parameters
    }

    fn parameter_type(&mut self, annotation: syn::TypeAnnotation) -> Option<ParameterType> {
        match annotation {
            syn::TypeAnnotation::Named(name, range) => {
                let primitive = match name.as_str() {
                    "number" => PrimitiveType::Number,
                    "boolean" => PrimitiveType::Boolean,
                    "string" => PrimitiveType::String,
                    _ => {
                        self.error_range("semantic.type", EXPECTED_PARAMETER_TYPE, range);

                        return None;
                    }
                };

                Some(ParameterType::Primitive(primitive))
            }
            syn::TypeAnnotation::StringUnion(values) => {
                let values = values
                    .into_iter()
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();

                Some(ParameterType::StringUnion { values })
            }
            syn::TypeAnnotation::Object(entries) => {
                let mut properties = Vec::with_capacity(entries.len());

                for (name, annotation) in entries {
                    let value_type = self.parameter_type(annotation)?;
                    properties.push(MotionParameter { name, value_type });
                }

                Some(ParameterType::ObjectType { properties })
            }
        }
    }

    fn let_bindings(&mut self, node: &impl HasItems) -> Vec<BindingView> {
        let mut bindings = vec![];

        for binding in node.bindings() {
            let name = binding.header().unwrap_or_default();

            if !expression::identifier(&name) || matches!(name.as_str(), "true" | "false") {
                self.error("semantic.binding", "Invalid let identifier", &binding);
            }

            let Some(value) = binding.value_node() else {
                continue;
            };
            let result = self.expression_view(&value);

            match result {
                Some(initializer) => bindings.push(BindingView { name, initializer }),
                None => continue,
            }
        }

        bindings
    }

    fn decorator_expression(
        &mut self,
        node: &impl AstNode,
        scope: &expression::Scope,
        expected: expression::Type,
    ) -> Option<expression::Expression> {
        let mut decorators = node.decorators();
        let decorator = decorators.next()?;

        for duplicate in decorators {
            self.error(
                "semantic.decorator",
                "A declaration accepts one timing or easing decorator",
                &duplicate,
            );
        }

        if expected == expression::Type::Easing
            && liva_syntax::ast::Keyframe::cast(node.syntax().clone())
                .and_then(|frame| frame.header())
                .and_then(|header| header.trim_end_matches('%').parse::<f64>().ok())
                == Some(100.0)
        {
            let mut diagnostic = Diagnostic::error(
                "semantic.final-frame-easing",
                "The final 100% keyframe has no outgoing interval; remove its easing decorator",
                decorator.range(),
            );
            diagnostic.severity = "warning".into();
            self.diagnostics.push(diagnostic);
        }

        let text = decorator.expression_text();
        let base = decorator.expression_range().start;

        let result = expression::parse_with_diagnostics(&text).and_then(|parsed| {
            if parsed.check(scope)? != expected {
                return Err(parsed.error(format!("Decorator requires {}", expected)));
            }

            parsed.lower(Some(scope), base)
        });

        match result {
            Ok(value) => Some(value),
            Err(mut error) => {
                error.range.start += base;
                error.range.end += base;
                self.expression_error(error);
                None
            }
        }
    }

    fn css_value(&mut self, node: &impl HasValue, scope: &expression::Scope) -> CssValue {
        match self.css_template(node, scope) {
            Some(parts) => CssValue::Template { parts },
            None => CssValue::Literal {
                value: node.value_text().unwrap_or_default(),
            },
        }
    }

    fn css_template(
        &mut self,
        node: &impl HasValue,
        scope: &expression::Scope,
    ) -> Option<Vec<expression::TemplatePart>> {
        let value = node.value_text().unwrap_or_default();
        if !value.contains("${") {
            return None;
        }
        let syntax = node.value_node().unwrap();
        let mut parts = vec![];
        let mut text = String::new();

        for element in syntax.syntax().children_with_tokens() {
            if element.kind() == Kind::Decorator {
                continue;
            }
            if let Some(interpolation) = element
                .as_node()
                .filter(|n| n.kind() == Kind::Interpolation)
            {
                if !text.is_empty() {
                    parts.push(expression::TemplatePart::Text(std::mem::take(&mut text)));
                }
                let expr = self.expression_view(interpolation)?;
                match expr.check(scope).and_then(|value_type| {
                    if value_type.is_scalar() {
                        expr.to_output(scope)
                    } else {
                        Err(expr.error("CSS templates require scalar values"))
                    }
                }) {
                    Ok(output) => parts.push(expression::TemplatePart::Expression(output)),
                    Err(error) => {
                        self.expression_error(error);
                        return None;
                    }
                }
            } else if let Some(token) = element.as_token() {
                if token.kind() == Kind::Trivia
                    && (token.text().starts_with("/*") || token.text().starts_with("//"))
                {
                    text.push(' ');
                } else {
                    text.push_str(token.text());
                }
            } else {
                text.push_str(&element.to_string());
            }
        }
        if !text.is_empty() {
            parts.push(expression::TemplatePart::Text(text));
        }
        if let Some(expression::TemplatePart::Text(text)) = parts.first_mut() {
            *text = text.trim_start().into();
        }
        if let Some(expression::TemplatePart::Text(text)) = parts.last_mut() {
            *text = text.trim_end().into();
        }
        parts.retain(
            |part| !matches!(part, expression::TemplatePart::Text(text) if text.is_empty()),
        );
        Some(parts)
    }

    fn expression_view(&self, node: &impl AstNode) -> Option<Expr> {
        let range = node.range();
        if self.diagnostics.iter().any(|diagnostic| {
            diagnostic.code == "semantic.expression"
                && diagnostic.range.start >= range.start
                && diagnostic.range.end <= range.end
        }) {
            return None;
        }
        from_container(node)
    }

    fn animation_declarations(&mut self, node: &impl HasItems, path: &str) {
        for binding in node.bindings() {
            self.error(
                "semantic.structure",
                "Let declarations are not allowed in target or property blocks",
                &binding,
            );
        }

        for declaration in node.properties() {
            let name = declaration.header().unwrap_or_default();
            if name.ends_with('%') && address::has_property(path) {
                continue;
            }
            self.error(
                "semantic.declaration",
                format!("Unexpected declaration: {name}"),
                &declaration,
            );
        }
    }

    fn error(&mut self, code: &str, message: impl Into<String>, node: &impl AstNode) {
        let range = if code == "semantic.structure" {
            if node.syntax().kind() == Kind::Let {
                significant_range(node)
            } else {
                header_range(node)
            }
        } else {
            name_range(node)
        };
        self.error_range(code, message, range);
    }

    fn error_range(&mut self, code: &str, message: impl Into<String>, range: Range) {
        self.diagnostics
            .push(Diagnostic::error(code, message, range));
    }

    fn source_header(&self, path: &str) -> Range {
        if let Some(name) = address::target_header(path)
            && let Some(target) = syn::Target::cast(self.sources[path].clone())
            && let Some((_, range)) = target
                .references()
                .into_iter()
                .find(|(reference, _)| reference == name)
        {
            return range;
        }
        header_range(&self.sources[path])
    }

    fn expression_error(&mut self, error: expression::TypeError) {
        self.diagnostics.push(Diagnostic::error(
            "semantic.expression",
            error.message,
            error.range,
        ));
    }

    fn mapping(&mut self, path: &str, node: &impl AstNode, kind: &str) {
        self.sources.insert(path.into(), node.syntax().clone());
        let mut range = node.range();

        if matches!(kind, "value" | "layout-value")
            && let Some(decorator) = node.children::<syn::Decorator>().next()
        {
            range.end = decorator.range().start;
        }

        self.mappings.insert(
            path.into(),
            Mapping {
                locals: vec![],
                range,
                kind: if kind == "implicitTarget" {
                    "block"
                } else {
                    kind
                }
                .into(),
            },
        );

        if matches!(kind, "block" | "layout")
            && let Some(decorator) = node.decorators().next()
        {
            let field = if syn::Keyframe::cast(node.syntax().clone()).is_some() {
                "easing"
            } else {
                "timing"
            };
            self.mapping(
                &address::decorator(path, field),
                &decorator,
                if kind == "layout" { "layout" } else { "block" },
            );
            self.mappings.insert(
                address::child(path, field),
                Mapping {
                    locals: vec![],
                    range: decorator.expression_range(),
                    kind: if kind == "layout" {
                        "layout-value"
                    } else {
                        "value"
                    }
                    .into(),
                },
            );
        }
    }

    fn unique(&mut self, seen: &mut BTreeMap<String, Range>, name: &str, node: &impl AstNode) {
        if let Some(previous) = seen.get(name) {
            let mut diagnostic = Diagnostic::error(
                "semantic.duplicate",
                format!("Duplicate declaration: {name}"),
                name_range(node),
            );
            diagnostic.related.push(previous.clone());
            self.diagnostics.push(diagnostic);
        } else {
            seen.insert(name.into(), name_range(node));
        }
    }

    fn declarations(
        &mut self,
        node: &impl HasItems,
        allowed: Option<&[&str]>,
        path: &str,
    ) -> BTreeMap<String, syn::Property> {
        let mut seen = BTreeMap::new();
        let mut declarations = BTreeMap::new();

        if !address::is_motion(path) {
            for binding in node.bindings() {
                self.error(
                    "semantic.structure",
                    "Let declarations are not allowed in target or property blocks",
                    &binding,
                );
            }
        }

        for declaration in node.properties() {
            let name = declaration.header().unwrap_or_default();
            self.unique(&mut seen, &name, &declaration);

            if allowed.is_some_and(|a| !a.contains(&name.as_str())) {
                self.error(
                    "semantic.declaration",
                    format!("Unknown declaration: {name}"),
                    &declaration,
                );
            }

            if let Some(value) = declaration.value_node() {
                self.mapping(&address::child(path, &name), &value, "value");
                if value.semantic_text().is_empty() {
                    self.error("semantic.value", "Value must not be empty", &value);
                }
            }

            declarations.insert(name, declaration);
        }

        declarations
    }

    fn transition(
        &mut self,
        node: &syn::Transition,
        path: &str,
        scope: &expression::Scope,
    ) -> Transition {
        let (local, let_bindings) = self.lower_scope(node, path, scope, None);
        let scope = &local;
        let layout_timing = matches!(
            node.selector(),
            Some(syn::TransitionSelector::Directional { .. })
        );
        let endpoint = if matches!(node.selector(), Some(syn::TransitionSelector::Enter)) {
            0.0
        } else {
            1.0
        };
        let timing_expression = self.decorator_expression(node, scope, expression::Type::Timing);
        let targets = self.compile_targets(node, path, scope, |compiler, target, path, _, seen| {
            compiler.transition_properties(target, path, scope, seen, endpoint, layout_timing)
        });

        Transition {
            let_bindings: scope.with_samples(let_bindings),
            timing: None,
            targets,
            timing_expression,
        }
    }

    fn transition_properties(
        &mut self,
        target: &syn::Block,
        target_path: &str,
        scope: &expression::Scope,
        property_names: &mut BTreeMap<String, Range>,
        endpoint: f64,
        layout_timing: bool,
    ) -> Vec<PropertyTransition> {
        let mut properties = vec![];

        for item in syn::animation_properties(target) {
            let property = match item {
                syn::AnimationProperty::Keyframes(property) => property,
                syn::AnimationProperty::Shorthand(property) => {
                    if property.is_attachment() {
                        self.error(
                            "semantic.controller",
                            "Controller attachments belong to layer/state styles",
                            &property,
                        );
                        continue;
                    }

                    let offset = endpoint;
                    let name = property.header().unwrap_or_default();

                    if name == "$layout" {
                        self.error("semantic.layout", "Transitions may override $layout timing with an empty track; select axes in layers or states", &property);
                        continue;
                    }

                    self.unique(property_names, &name, &property);
                    let property_path = address::property(target_path, &name);
                    self.mapping(&property_path, &property, "block");
                    if !liva_syntax::is_property(&name) {
                        self.error("semantic.declaration", "Expected a CSS property", &property);
                        continue;
                    }
                    let value = property.value_text().unwrap_or_default();
                    let value_node = property.value_node().unwrap();
                    if value.is_empty() {
                        self.error("semantic.value", "Value must not be empty", &value_node);
                    }
                    let frame_path = address::frame(&property_path, offset);
                    self.mapping(&frame_path, &property, "block");
                    self.mapping(&address::child(&frame_path, "value"), &value_node, "value");
                    properties.push(PropertyTransition {
                        timing_expression: self.decorator_expression(
                            &property,
                            scope,
                            expression::Type::Timing,
                        ),
                        name,
                        timing: None,
                        keyframes: Some(vec![Frame {
                            easing_expression: None,
                            offset,
                            value: self.css_value(&property, scope),
                            easing: None,
                        }]),
                    });
                    continue;
                }
            };
            let name = property.header().unwrap_or_default();

            if name == "$layout" && !layout_timing {
                self.error("semantic.layout", "$layout timing overrides belong to directional layer transitions; enter/leave own CSS tracks", &property);
                continue;
            }

            self.unique(property_names, &name, &property);
            let property_path = address::property(target_path, &name);
            self.mapping(&property_path, &property, "block");
            self.animation_declarations(&property, &property_path);
            let timing_expression =
                self.decorator_expression(&property, scope, expression::Type::Timing);

            for block in property.blocks() {
                self.error(
                    "semantic.structure",
                    "Property tracks contain inline keyframes",
                    &block,
                );
            }

            let frames = if name == "$layout" {
                for frame in property.keyframes() {
                    self.error(
                        "semantic.layout",
                        "$layout selection cannot use keyframes",
                        &frame,
                    );
                }

                vec![]
            } else {
                self.lower_keyframes(&property, &property_path, scope, KeyframeTrack::Transition)
            };

            properties.push(PropertyTransition {
                timing_expression,
                name,
                timing: None,
                keyframes: if frames.is_empty() {
                    None
                } else {
                    Some(frames)
                },
            });
        }

        properties
    }

    /// Lowers explicit CSS frames in source order for diagnostics and mappings, then sorts
    /// the output by normalized offset. The track kind selects the empty-value diagnostic.
    /// The caller handles track admission and endpoint requirements.
    fn lower_keyframes(
        &mut self,
        track: &syn::PropertyBlock,
        track_path: &str,
        scope: &expression::Scope,
        kind: KeyframeTrack,
    ) -> Vec<Frame> {
        let mut frames = vec![];
        let mut offsets = BTreeMap::new();

        for frame in track.keyframes() {
            let invalid_attachment = self.reject_frame_attachment(&frame);
            let Some(offset) = self.keyframe_offset(&frame, &mut offsets) else {
                continue;
            };

            // The keyframe AST requires a header, and the parser emits a value node
            // for every declaration, even when its value is missing.
            let header = frame.header_node().unwrap();
            let value_node = frame.value_node().unwrap();
            let frame_path = address::frame(track_path, offset);
            self.mapping(&frame_path, &frame, "block");
            self.mapping(&address::child(&frame_path, "offset"), &header, "value");
            self.mapping(&address::child(&frame_path, "value"), &value_node, "value");

            if frame.value_text().unwrap_or_default().is_empty() {
                match kind {
                    KeyframeTrack::Style => {
                        self.error("semantic.value", "Value must not be empty", &frame);
                    }
                    KeyframeTrack::Transition => {
                        self.error("semantic.frame", "Frame requires a value", &value_node);
                    }
                }
            }

            let easing_expression =
                self.decorator_expression(&frame, scope, expression::Type::Easing);

            // Invalid attachments omit IR while preserving their other diagnostics.
            if invalid_attachment {
                continue;
            }

            frames.push(Frame {
                offset,
                value: self.css_value(&frame, scope),
                easing_expression,
                easing: None,
            });
        }

        frames.sort_by(|a, b| a.offset.total_cmp(&b.offset));
        frames
    }

    /// Returns the offset in 0..=1 and reports invalid or repeated offsets in this track.
    fn keyframe_offset(
        &mut self,
        frame: &syn::Keyframe,
        seen: &mut BTreeMap<String, Range>,
    ) -> Option<f64> {
        let offset = frame
            .header()
            .unwrap_or_default()
            .trim_end_matches('%')
            .parse::<f64>()
            .unwrap_or(f64::NAN)
            / 100.0;

        if !offset.is_finite() || !(0.0..=1.0).contains(&offset) {
            self.error(
                "semantic.offset",
                "Frame offset must be between 0% and 100%",
                frame,
            );
            return None;
        }

        // Treat both spellings of zero as duplicates while retaining the value used in mapping paths.
        self.unique(seen, &offset.abs().to_string(), frame);
        Some(offset)
    }

    fn reject_frame_attachment(&mut self, frame: &syn::Keyframe) -> bool {
        // Keyframe is a specialized view of the same Declaration node as Property.
        let property =
            syn::Property::cast(frame.syntax().clone()).expect("keyframe is a declaration");

        if !property.is_attachment() {
            return false;
        }

        self.error(
            "semantic.controller",
            "Controller attachments belong to layer/state styles",
            frame,
        );

        true
    }

    fn layout_declaration(
        &mut self,
        declaration: &syn::LayoutDeclaration,
        path: &str,
        scope: &expression::Scope,
    ) -> Option<LayoutDeclaration> {
        let property_path = address::property(path, "$layout");
        self.mapping(&property_path, declaration, "layout");

        if let Some(value) = declaration.value_node() {
            self.mapping(
                &address::child(&property_path, "value"),
                &value,
                "layout-value",
            );
        }

        let timing_expression =
            self.decorator_expression(declaration, scope, expression::Type::Timing);

        if declaration.is_attachment() {
            self.error(
                "semantic.layout",
                "$layout does not accept controller attachments",
                declaration,
            );
            return None;
        }

        let selection = declaration.selection().unwrap_or_default();
        let axes = match layout::parse_selection(&selection) {
            Ok(axes) => axes,
            Err(message) => {
                self.error("semantic.layout", message, declaration);
                return None;
            }
        };

        Some(LayoutDeclaration {
            kind: LayoutKind::Layout,
            name: LayoutName::Layout,
            axes,
            timing_expression,
        })
    }

    fn style_properties(
        &mut self,
        target: &syn::Block,
        path: &str,
        scope: &expression::Scope,
        seen: &mut BTreeMap<String, Range>,
        target_name: &str,
        controllers: &mut ControllerScope<'_>,
    ) -> Vec<Declaration> {
        let mut properties = vec![];
        for item in syn::animation_properties(target) {
            match item {
                syn::AnimationProperty::Shorthand(property) => {
                    let name = property.header().unwrap_or_default();
                    self.unique(seen, &name, &property);

                    if let Some(layout) = syn::LayoutDeclaration::cast(property.syntax().clone()) {
                        if let Some(declaration) = self.layout_declaration(&layout, path, scope) {
                            properties.push(Declaration::Layout(declaration));
                        }

                        continue;
                    }

                    if !liva_syntax::is_property(&name) {
                        self.error("semantic.declaration", "Expected a CSS property", &property);
                        continue;
                    }

                    let property_path = address::property(path, &name);
                    self.mapping(&property_path, &property, "block");
                    if let Some(value) = property.value_node() {
                        self.mapping(&address::child(&property_path, "value"), &value, "value");
                        if property.value_text().unwrap_or_default().is_empty() {
                            self.error("semantic.value", "Value must not be empty", &value);
                        }
                    }

                    let binding = property
                        .attachment()
                        .and_then(|expression| {
                            match expression.check(scope).and_then(|value_type| {
                                if matches!(value_type, expression::Type::Controller(_)) {
                                    expression.to_output(scope)
                                } else {
                                    Err(expression.error(":= requires a property controller"))
                                }
                            }) {
                                Ok(output) => Some(output),
                                Err(error) => {
                                    self.expression_error(error);
                                    None
                                }
                            }
                        })
                        .and_then(|binding| {
                            match controllers.bind(binding, target_name, &name, property.range()) {
                                Ok(binding) => Some(binding),
                                Err(diagnostic) => {
                                    self.diagnostics.push(diagnostic);
                                    None
                                }
                            }
                        });

                    let value = if property.is_attachment() {
                        binding.map(|expression| PropertyValue::Binding { expression })
                    } else {
                        Some(self.css_value(&property, scope).into())
                    };
                    let timing_expression =
                        self.decorator_expression(&property, scope, expression::Type::Timing);

                    // Invalid attachments omit IR, but must not suppress independent diagnostics.
                    let Some(value) = value else { continue };

                    properties.push(Declaration::Css(Property {
                        name,
                        value,
                        timing_expression,
                    }));
                }
                syn::AnimationProperty::Keyframes(track) => {
                    let name = track.header().unwrap_or_default();
                    self.unique(seen, &name, &track);

                    if name == "$layout" {
                        self.error("semantic.layout", "$layout selection cannot use keyframes; select axes in layers or states", &track);
                        continue;
                    }

                    let timing_expression =
                        self.decorator_expression(&track, scope, expression::Type::Timing);
                    let track_path = address::property(path, &name);
                    self.mapping(&track_path, &track, "block");
                    for block in track.blocks() {
                        self.error(
                            "semantic.structure",
                            "Property tracks contain inline keyframes",
                            &block,
                        );
                    }

                    for binding in track.bindings() {
                        self.error(
                            "semantic.structure",
                            "Let declarations are not allowed in target or property blocks",
                            &binding,
                        );
                    }

                    self.animation_declarations(&track, &track_path);

                    let frames =
                        self.lower_keyframes(&track, &track_path, scope, KeyframeTrack::Style);

                    if !frames.iter().any(|frame| frame.offset == 1.0) {
                        self.error("semantic.endpoint", "A style keyframe track requires a 100% destination; use a transition track for implicit destinations", &track);
                        continue;
                    }

                    properties.push(Declaration::Css(Property {
                        name,
                        value: PropertyValue::Keyframes { frames },
                        timing_expression,
                    }));
                }
            }
        }

        properties
    }

    fn motion_scope(
        &mut self,
        node: &syn::Motion,
        parameters: &[MotionParameter],
        bindings: &[BindingView],
    ) -> expression::Scope {
        use expression::{SymbolKind, Type};
        let mut scope = expression::Scope::motion();
        let mut declarations = vec![];

        for parameter in node.parameters() {
            let name = parameter.header().unwrap_or_default();
            let kind = match parameters.iter().find(|item| item.name == name) {
                Some(metadata) => SymbolKind::Value(metadata.value_type.expression_type()),
                // Invalid declarations still hide parent symbols while editing.
                None => SymbolKind::Pending,
            };
            declarations.push((name, kind, name_range(&parameter)));
        }

        let mut targets = BTreeMap::new();

        // Collect playback addresses before resolving any bindings. An alias or
        // handler can precede its property, including declarations in other layers.
        for layer in node.layers() {
            for block in std::iter::once(layer.syntax().clone())
                .chain(layer.states().map(|state| state.syntax().clone()))
                .filter_map(syn::Block::cast)
            {
                scope.register_properties(target::ROOT_TARGET, &block);

                for target in block.children::<syn::Target>() {
                    for (name, range) in target.references() {
                        scope.register_properties(&name, &target);
                        targets.entry(name).or_insert((target.clone(), range));
                    }
                }
            }
        }

        for (name, (target, range)) in targets {
            if !expression::identifier(&name) || matches!(name.as_str(), "true" | "false") {
                self.error(
                    "semantic.variable",
                    "Target variables require expression identifiers",
                    &target,
                );
            }

            // Root target blocks configure the built-in without declaring a variable.
            if !scope.is_reserved(&name) {
                declarations.push((name, SymbolKind::Value(Type::Target), range));
            }
        }

        self.resolve_scope(scope, node, bindings, declarations)
    }

    fn map_bindings(&mut self, node: &impl HasItems, path: &str) {
        for binding in node.bindings() {
            if let (Some(name), Some(value)) = (binding.header(), binding.value_node()) {
                self.mapping(
                    &address::child(path, &format!("let/{name}/value")),
                    &value,
                    "value",
                );
            }
        }
    }

    fn lower_scope(
        &mut self,
        node: &impl HasItems,
        path: &str,
        parent: &expression::Scope,
        mut controllers: Option<&mut ControllerBindings>,
    ) -> (expression::Scope, Vec<LetBinding>) {
        let bindings = self.let_bindings(node);
        let scope = self.resolve_scope(parent.child(path), node, &bindings, vec![]);

        if !bindings.is_empty() || syn::OnBlock::cast(node.syntax().clone()).is_none() {
            self.mapping(path, node, "block");
            self.mappings.get_mut(path).unwrap().locals = scope.local_names();
            self.map_bindings(node, path);
        }

        let output = bindings
            .into_iter()
            .map(|binding| {
                let name = scope.output_name(&binding.name);
                let initializer = binding
                    .initializer
                    .to_output(&scope)
                    .expect("syntax-checked initializer");
                let output = LetBinding { name, initializer };
                let ty = scope
                    .local(&binding.name)
                    .and_then(scope::Symbol::value_type);

                if let Some(controllers) = controllers.as_mut() {
                    controllers.register(&output, ty, binding.initializer.range());
                } else if matches!(ty, Some(expression::Type::Controller(_)))
                    && matches!(
                        output.initializer.kind,
                        expression::ExpressionKind::Call { .. }
                    )
                {
                    self.error(
                        "semantic.controller",
                        "Controller is not bound to a property",
                        &binding.initializer,
                    );
                }

                output
            })
            .collect();

        (scope, output)
    }

    fn resolve_scope(
        &mut self,
        mut scope: expression::Scope,
        node: &impl HasItems,
        bindings: &[BindingView],
        mut declarations: Vec<(String, expression::SymbolKind, Range)>,
    ) -> expression::Scope {
        use expression::SymbolKind;
        declarations.extend(node.bindings().map(|binding| {
            (
                binding.header().unwrap_or_default(),
                SymbolKind::Pending,
                name_range(&binding),
            )
        }));
        declarations.sort_by_key(|(_, _, range)| range.start);

        for (name, kind, range) in declarations {
            if let Err(error) = scope.declare(name, kind, range.clone()) {
                let mut diagnostic = Diagnostic::error(
                    if error.previous.is_some() {
                        "semantic.duplicate"
                    } else {
                        "semantic.variable"
                    },
                    error.message,
                    range,
                );
                diagnostic.related.extend(error.previous);
                self.diagnostics.push(diagnostic);
            }
        }

        let mut by_name = BTreeMap::new();

        for binding in bindings {
            by_name
                .entry(binding.name.clone())
                .or_insert(&binding.initializer);
        }

        controller_bindings::infer_vector_holds(node, &by_name, &mut scope);

        for binding in bindings {
            if !matches!(
                scope.local(&binding.name).map(|symbol| &symbol.kind),
                Some(SymbolKind::Pending)
            ) {
                continue;
            }

            if let Err(error) =
                infer_let_type(&binding.name, &by_name, &mut scope, &mut BTreeSet::new())
                && !self.diagnostics.iter().any(|diagnostic| {
                    diagnostic.code == "semantic.expression"
                        && diagnostic.range == error.range
                        && diagnostic.message == error.message
                })
            {
                self.expression_error(error);
            }
        }

        scope
    }

    fn style_targets(
        &mut self,
        node: &impl AstNode,
        path: &str,
        scope: &expression::Scope,
        controllers: &mut ControllerScope<'_>,
    ) -> Vec<Target<Declaration>> {
        self.compile_targets(node, path, scope, |compiler, target, path, name, seen| {
            compiler.style_properties(target, path, scope, seen, name, controllers)
        })
    }

    fn compile_targets<P: target::TimedProperty>(
        &mut self,
        node: &impl AstNode,
        path: &str,
        scope: &expression::Scope,
        mut compile_properties: impl FnMut(
            &mut Self,
            &syn::Block,
            &str,
            &str,
            &mut BTreeMap<String, Range>,
        ) -> Vec<P>,
    ) -> Vec<Target<P>> {
        let mut declarations = vec![];

        if syn::animation_properties(node).next().is_some() {
            declarations.push((
                TargetId::Root,
                TargetOrigin::Implicit,
                syn::Block::cast(node.syntax().clone()).unwrap(),
            ));
        }

        let mut counts = BTreeMap::<String, usize>::new();
        for target in node.children::<syn::Target>() {
            let mut group = BTreeMap::new();
            for (name, range) in target.references() {
                if let Some(previous) = group.insert(name.clone(), range.clone()) {
                    let mut diagnostic = Diagnostic::error(
                        "semantic.duplicate",
                        format!("Duplicate target in group: {name}"),
                        range,
                    );
                    diagnostic.related.push(previous);
                    self.diagnostics.push(diagnostic);
                    continue;
                }
                *counts.entry(name.clone()).or_default() += 1;
                declarations.push((
                    TargetId::from_name(name),
                    TargetOrigin::Explicit,
                    syn::Block::cast(target.syntax().clone()).unwrap(),
                ));
            }
        }

        let mut targets: Vec<Target<P>> = vec![];
        let mut property_names = BTreeMap::<String, BTreeMap<String, Range>>::new();

        for (id, origin, source) in declarations {
            let name = id.name();

            let target_path = address::target(path, name);
            self.mapping(&target_path, &source, origin.mapping_kind());

            let timing = match origin {
                TargetOrigin::Implicit => None,
                TargetOrigin::Explicit => {
                    for binding in source.bindings() {
                        self.error(
                            "semantic.structure",
                            "Let declarations are not allowed in target or property blocks",
                            &binding,
                        );
                    }

                    self.decorator_expression(&source, scope, expression::Type::Timing)
                }
            };

            let seen = property_names.entry(name.into()).or_default();
            let mut properties = compile_properties(self, &source, &target_path, name, seen);
            let merged = counts.get(name).is_some_and(|count| *count > 1);
            if merged {
                for property in &mut properties {
                    if property.inherit_timing(timing.as_ref())
                        && let Some(decorator) = source.decorators().next()
                    {
                        self.mappings.insert(
                            address::child(
                                &address::property(&target_path, property.name()),
                                "blockTiming",
                            ),
                            Mapping {
                                locals: vec![],
                                range: decorator.expression_range(),
                                kind: "value".into(),
                            },
                        );
                    }
                }
                self.mappings
                    .remove(&address::child(&target_path, "timing"));
                self.mappings
                    .remove(&address::decorator(&target_path, "timing"));
            }
            let timing = if merged { None } else { timing };
            let timing_properties = if timing.is_some() {
                Some(
                    syn::animation_properties(&source)
                        .map(|property| match property {
                            syn::AnimationProperty::Shorthand(property) => {
                                property.header().unwrap_or_default()
                            }
                            syn::AnimationProperty::Keyframes(property) => {
                                property.header().unwrap_or_default()
                            }
                        })
                        .collect(),
                )
            } else {
                None
            };

            if let Some(target) = targets.iter_mut().find(|target| target.name == name) {
                target.properties.extend(properties);
                target.timing_expression = timing;
                target.timing_properties = timing_properties;
            } else {
                targets.push(Target {
                    name: name.into(),
                    timing_expression: timing,
                    timing_properties,
                    properties,
                });
            }
        }

        targets
    }

    fn event_name(&mut self, event: &syn::Event) -> String {
        let name = event.header().unwrap_or_default();

        if !liva_syntax::is_name(&name) {
            self.error("semantic.event", "Expected an event name", event);
        }

        name
    }

    fn event_condition(
        &mut self,
        event: &syn::Event,
        scope: &expression::Scope,
    ) -> Option<expression::Expression> {
        let parsed = self.expression_view(&event.condition()?)?;

        match parsed.check(scope).and_then(|ty| {
            if ty == expression::Type::Boolean {
                parsed.to_output(scope)
            } else {
                Err(parsed.error("Event condition must be Boolean"))
            }
        }) {
            Ok(when) => Some(when),
            Err(error) => {
                self.expression_error(error);
                None
            }
        }
    }

    fn definition(&mut self, node: &syn::Motion) -> Definition {
        let name = node.name().unwrap_or_default();
        self.mapping(&name, node, "block");
        self.declarations(node, Some(&[]), &name);
        self.map_bindings(node, &name);
        let bindings = self.let_bindings(node);
        let parameters = self.parameters(node);
        let scope = self.motion_scope(node, &parameters, &bindings);
        let mut controllers = ControllerBindings::default();

        for binding in bindings {
            let value_type = scope.get(&binding.name).and_then(scope::Symbol::value_type);
            let range = binding.initializer.range();
            let initializer = binding
                .initializer
                .to_output(&scope)
                .expect("syntax-checked initializer");

            controllers.declare(
                LetBinding {
                    name: binding.name,
                    initializer,
                },
                value_type,
                range,
            );
        }

        let mut definition = Definition {
            name: name.clone(),
            let_bindings: vec![],
            parameters,
            events: vec![],
            enter: None,
            leave: None,
            layers: vec![],
        };

        let mut events = BTreeMap::new();

        for event in node.events() {
            let name = self.event_name(&event);
            self.unique(&mut events, &name, &event);

            if let Some(when) = self.event_condition(&event, &scope) {
                definition.events.push(Event { name, when });
            }
        }

        let mut layers = BTreeMap::new();
        let mut transitions = BTreeMap::new();

        for item in node.items() {
            match item {
                syn::MotionItem::Layer(layer) => {
                    let layer_name = layer.name().unwrap();
                    self.unique(&mut layers, &layer_name, &layer);
                    let layer_path = address::layer(&name, &layer_name);

                    let parent = &scope;
                    let (scope, mut let_bindings) = self.lower_scope(&layer, &layer_path, parent, Some(&mut controllers));
                    let layer_index = definition.layers.len();
                    let targets = self.style_targets(
                        &layer,
                        &layer_path,
                        &scope,
                        &mut controllers.scope(layer_index, 0, &mut let_bindings),
                    );

                    let condition = layer.condition();
                    let when = condition.and_then(|condition| {
                        let parsed = self.expression_view(&condition)?;

                        match parsed.check(parent).and_then(|value_type| {
                            if value_type == expression::Type::Boolean {
                                parsed.to_output(parent)
                            } else {
                                Err(parsed.error("Layer condition must be Boolean"))
                            }
                        }) {
                            Ok(expr) => Some(expr),
                            Err(error) => {
                                self.expression_error(error);
                                None
                            }
                        }
                    });

                    let mut layer_states = vec![];
                    let mut state_names = BTreeMap::new();
                    let mut state_scopes = BTreeMap::new();
                    let mut initial_states = vec![];

                    for state in layer.states() {
                        let state_name = state.name().unwrap_or_default();
                        self.unique(&mut state_names, &state_name, &state);
                        let state_path = address::state(&layer_path, &state_name);

                        if state.condition().is_some() {
                            self.error(
                                "semantic.layer-state",
                                "Layer states use guarded transitions, not state when conditions",
                                &state,
                            );
                        }

                        if state.is_initial() {
                            initial_states.push(state_name.clone());
                        }

                        let (scope, mut let_bindings) = self.lower_scope(&state, &state_path, &scope, Some(&mut controllers));
                        let timing_expression = self.decorator_expression(&state, &scope, expression::Type::Timing);
                        let targets = self.style_targets(
                            &state,
                            &state_path,
                            &scope,
                            &mut controllers.scope(layer_index, layer_states.len() + 1, &mut let_bindings),
                        );

                        state_scopes.insert(state.range().start, scope);
                        layer_states.push(State {
                            let_bindings,
                            timing_expression,
                            name: state_name,
                            targets,
                        });
                    }

                    if !layer_states.is_empty() {
                        if layer.condition().is_some() {
                            self.error(
                                "semantic.layer-condition",
                                "Stateful layers are always active; remove when",
                                &layer,
                            );
                        }

                        if initial_states.len() != 1 {
                            self.error(
                                "semantic.initial-state",
                                "Stateful layers require exactly one state marked initial",
                                &layer,
                            );
                        }
                    }

                    let enclosing_scope = |state: Option<syn::State>| {
                        state.and_then(|state| state_scopes.get(&state.range().start)).unwrap_or(&scope)
                    };

                    // Check each header even when its block contains no transitions.
                    // Reuse the result so several transitions do not duplicate diagnostics.
                    let mut events: BTreeMap<_, _> = layer.event_blocks().enumerate().filter_map(|(index, block)| {
                        let event = block.event_expression()?;
                        let scope = enclosing_scope(block.enclosing_state());
                        match event.check(scope).and_then(|ty| match ty {
                            expression::Type::Finished => {
                                // State-local and layer-level transitions share the same IR.
                                // Bind before lowering removes their enclosing block.
                                let mut path = vec![
                                    expression::Name { text: "#finished".into() },
                                    expression::Name { text: layer_name.clone() },
                                ];
                                if let Some(text) = block.enclosing_state().and_then(|state| state.name()) {
                                    path.push(expression::Name { text });
                                }

                                Ok(expression::Expression {
                                    kind: expression::ExpressionKind::Reference { path },
                                })
                            }
                            expression::Type::Event => event.to_output(scope),
                            _ => Err(event.error("on requires an event-typed expression")),
                        }) {
                            Ok(event) => {
                                let path = format!("{layer_path}/on/{index}");
                                let (scope, bindings) = self.lower_scope(&block, &path, scope, None);

                                let mut occurrences = vec![];

                                for notification in block.children::<syn::Event>() {
                                    occurrences.push(Occurrence {
                                        event: event.clone(),
                                        state: block.enclosing_state().and_then(|state| state.name()),
                                        let_bindings: vec![],
                                        name: self.event_name(&notification),
                                        when: self.event_condition(&notification, &scope),
                                    });
                                }

                                Some((block.range().start, Handler {
                                    event,
                                    scope,
                                    bindings,
                                    transitions: vec![],
                                    occurrences,
                                }))
                            }

                            Err(error) => {
                                self.expression_error(error);

                                None
                            }
                        }
                    }).collect();
                    let mut guarded = vec![];

                    for transition in layer.transitions() {
                        let handler = transition.event_block().and_then(|block| events.get_mut(&block.range().start));
                        let event = handler.as_ref().map(|handler| handler.event.clone());
                        let scope = handler.as_ref().map_or_else(
                            || enclosing_scope(transition.enclosing_state()),
                            |handler| &handler.scope,
                        );

                        let Some(syn::TransitionSelector::Directional { from, to }) =
                            transition.selector()
                        else {
                            self.error(
                                "semantic.layer-transition",
                                "Layer transitions require source and destination states",
                                &transition,
                            );
                            continue;
                        };

                        for (state_name, range) in transition.state_references() {
                            if !state_names.contains_key(&state_name) {
                                self.error_range(
                                    "semantic.reference",
                                    format!("Unknown layer state: {state_name}"),
                                    range,
                                );
                            }
                        }

                        let when = if let Some(condition) = transition.condition() {
                            let Some(parsed) = self.expression_view(&condition) else {
                                continue;
                            };

                            match parsed.check(scope).and_then(|ty| {
                                if ty == expression::Type::Boolean {
                                    parsed.to_output(scope)
                                } else {
                                    Err(parsed.error("Transition guard must be Boolean"))
                                }
                            }) {
                                Ok(when) => when,

                                Err(error) => {
                                    self.expression_error(error);

                                    continue;
                                }
                            }
                        } else if event.is_some() {
                            expression::Expression {
                                kind: expression::ExpressionKind::Boolean { value: true },
                            }
                        } else {
                            self.error(
                                "semantic.layer-transition",
                                "Layer transitions require a Boolean when guard",
                                &transition,
                            );

                            continue;
                        };

                        let path = address::transition(&layer_path, guarded.len());
                        let animation = self.transition(&transition, &path, scope);

                        for target in &animation.targets {
                            for property in &target.properties {
                                let declared = targets
                                    .iter()
                                    .chain(layer_states.iter().flat_map(|state| &state.targets))
                                    .any(|styles| {
                                        styles.name == target.name
                                            && styles
                                                .properties
                                                .iter()
                                                .any(|style| style.name() == property.name)
                                    });

                                if !declared {
                                    self.error(
                                        "semantic.reference",
                                        format!(
                                            "Unknown layer animation property: {}.{}",
                                            target.name, property.name
                                        ),
                                        &transition,
                                    );
                                }
                            }
                        }

                        if let Some(handler) = handler {
                            handler.transitions.push(guarded.len());
                        }

                        guarded.push(GuardedTransition {
                            let_bindings: vec![],
                            event,
                            from: match from.as_slice() {
                                [name] => TransitionSource::Single(name.clone()),
                                _ => TransitionSource::Shared(from),
                            },
                            to,
                            when,
                            transition: animation,
                        });
                    }

                    // A guard can add inline samples to its enclosing state or handler.
                    // Finish both after all guards. State scopes are ordered by source offset.
                    for (state, local) in layer_states.iter_mut().zip(state_scopes.into_values()) {
                        state.let_bindings = local.with_samples(std::mem::take(&mut state.let_bindings));
                    }

                    let mut occurrences = vec![];

                    for handler in events.into_values() {
                        let bindings = handler.scope.with_samples(handler.bindings);

                        for mut occurrence in handler.occurrences {
                            occurrence.let_bindings = bindings.clone();
                            occurrences.push(occurrence);
                        }

                        for index in handler.transitions {
                            guarded[index].let_bindings = bindings.clone();
                        }
                    }

                    definition.layers.push(Layer {
                        timing_expression: self.decorator_expression(&layer, &scope, expression::Type::Timing),
                        occurrences,
                        let_bindings: scope.with_samples(let_bindings),
                        transitions: guarded,
                        states: layer_states,
                        initial_state: initial_states.into_iter().next(),
                        when,
                        name: layer_name,
                        targets,
                    });
                }
                syn::MotionItem::State(state) => {
                    self.error("semantic.state-scope", "Declare states inside a stateful layer, or use an ordinary layer for unconditional styles", &state);
                }
                syn::MotionItem::Transition(transition) => match transition.selector() {
                    Some(
                        selector
                        @ (syn::TransitionSelector::Enter | syn::TransitionSelector::Leave),
                    ) => {
                        let phase = if matches!(selector, syn::TransitionSelector::Enter) {
                            "enter"
                        } else {
                            "leave"
                        };

                        self.unique(&mut transitions, phase, &transition);
                        let value =
                            self.transition(&transition, &address::child(&name, phase), &scope);

                        if phase == "enter" {
                            definition.enter = Some(value);
                        } else {
                            definition.leave = Some(value);
                        }
                    }
                    Some(syn::TransitionSelector::General | syn::TransitionSelector::Directional { .. }) => {
                        self.error("semantic.transition-scope", "Declare guarded transitions inside a stateful layer", &transition);
                    }
                    None => self.error(
                        "semantic.structure",
                        "Expected layer or lifecycle transition; lifecycle blocks use enter { ... } or leave { ... }",
                        &transition,
                    ),
                },
                syn::MotionItem::Invalid(block) => {
                    self.error("semantic.structure", "Expected layer or lifecycle transition", &block)
                }
            }
        }

        let (bindings, diagnostics) = controllers.finish(&mut definition.layers);
        definition.let_bindings = scope.with_samples(bindings);
        self.diagnostics.extend(diagnostics);

        self.validate(&definition, node);
        definition
    }

    fn validate(&mut self, def: &Definition, node: &syn::Motion) {
        if def.layers.is_empty() {
            self.error_range(
                "semantic.layers",
                "Definition needs at least one layer",
                header_range(node),
            );
        }

        for (phase, lifecycle) in [("enter", &def.enter), ("leave", &def.leave)] {
            if let Some(animation) = lifecycle {
                let path = address::child(&def.name, phase);

                for target in &animation.targets {
                    let target_path = address::target(&path, &target.name);

                    if TargetId::from_name(target.name.clone()) != TargetId::Root
                        && !def
                            .layers
                            .iter()
                            .flat_map(|layer| {
                                layer
                                    .targets
                                    .iter()
                                    .chain(layer.states.iter().flat_map(|state| &state.targets))
                            })
                            .any(|item| item.name == target.name)
                    {
                        self.error_range(
                            "semantic.reference",
                            format!("Unknown lifecycle target: {}", target.name),
                            self.source_header(&target_path),
                        );
                    }
                    for property in &target.properties {
                        let property_path = address::property(&target_path, &property.name);
                        if property.timing_expression.is_none()
                            && target.timing_expression.is_none()
                            && animation.timing_expression.is_none()
                        {
                            self.error_range(
                                "semantic.timing-missing",
                                "Lifecycle property requires timing",
                                self.source_header(&property_path),
                            );
                        }
                    }
                }
            }
        }
    }
}

fn infer_let_type(
    name: &str,
    bindings: &BTreeMap<String, &Expr>,
    scope: &mut expression::Scope,
    visiting: &mut BTreeSet<String>,
) -> Result<(), expression::TypeError> {
    if scope
        .local(name)
        .and_then(scope::Symbol::value_type)
        .is_some()
    {
        return Ok(());
    }

    visiting.insert(name.into());
    let binding = bindings[name];
    let result = (|| {
        for (dependency, range) in binding.dependencies() {
            if !bindings.contains_key(&dependency)
                || !matches!(
                    scope.local(&dependency).map(|symbol| &symbol.kind),
                    Some(expression::SymbolKind::Pending)
                )
            {
                continue;
            }
            if visiting.contains(&dependency) {
                return Err(expression::TypeError {
                    message: format!("Cyclic let binding dependency: {dependency}"),
                    range,
                });
            }

            infer_let_type(&dependency, bindings, scope, visiting)?;
        }

        let value_type = binding.check(scope)?;

        let origin = match value_type {
            expression::Type::Target | expression::Type::Event => binding.playback_origin(scope),
            _ => None,
        };

        scope.resolve(name, value_type, origin);

        Ok(())
    })();
    visiting.remove(name);

    result
}

pub fn compile(source: &str, development: bool) -> Compilation {
    let parsed = parse(source);
    let mut compiler = Compiler {
        diagnostics: parsed
            .diagnostics
            .into_iter()
            .map(|mut diagnostic| {
                match diagnostic.code.as_str() {
                    "syntax.expression" => diagnostic.code = "semantic.expression".into(),
                    "syntax.event" => diagnostic.code = "semantic.event".into(),
                    _ => {}
                }
                diagnostic
            })
            .collect(),
        mappings: BTreeMap::new(),
        sources: BTreeMap::new(),
    };
    let mut definitions = vec![];
    let mut seen = BTreeMap::new();
    let mut duplicates = BTreeSet::new();
    compiler.declarations(&parsed.root, Some(&[]), "");

    for node in parsed.root.motions() {
        let name = node.name().unwrap_or_default();
        if seen.contains_key(&name) {
            duplicates.insert(name.clone());
        }
        compiler.unique(&mut seen, &name, &node);
        let before = compiler.diagnostics.len();
        let definition = compiler.definition(&node);
        let range = node.range();
        let syntax_error = compiler.diagnostics[..before].iter().any(|d| {
            d.severity == "error" && d.range.start >= range.start && d.range.start <= range.end
        });
        let semantic_error = compiler.diagnostics[before..]
            .iter()
            .any(|d| d.severity == "error");

        if !syntax_error && !semantic_error {
            definitions.push(definition);
        }
    }

    definitions.retain(|d| !duplicates.contains(&d.name));
    Compilation {
        schema_version: 3,
        definitions,
        diagnostics: compiler.diagnostics,
        mappings: development.then_some(compiler.mappings),
    }
}
