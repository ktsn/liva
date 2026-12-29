use crate::address::{self, Scope};
use crate::{Compilation, Mapping, compile};
use liva_syntax::ast::{AstNode, HasHeader, HasValue};
use liva_syntax::semantic_text;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Edit {
    Easing {
        path: String,
        value: Option<String>,
    },
    Timing {
        path: String,
        value: Option<String>,
    },
    Set {
        path: String,
        value: String,
    },
    RemoveFrame {
        path: String,
    },
    AddFrame {
        path: String,
        offset: f64,
        value: String,
        easing: Option<String>,
    },
}

#[derive(Debug, Serialize)]
pub struct EditResult {
    pub source: String,
    pub compilation: Compilation,
}

fn mapping<'a>(compiled: &'a Compilation, path: &str, kind: &str) -> Result<&'a Mapping, String> {
    compiled
        .mappings
        .as_ref()
        .and_then(|m| m.get(path))
        .filter(|m| m.kind == kind)
        .ok_or_else(|| format!("Unknown editable {kind}: {path}"))
}

impl EditResult {
    fn checked(source: String) -> Result<Self, String> {
        let compilation = compile(&source, true);
        if let Some(error) = compilation
            .diagnostics
            .iter()
            .find(|d| d.severity == "error")
        {
            return Err(error.message.clone());
        }
        Ok(Self {
            source,
            compilation,
        })
    }

    fn matches_value(&self, path: &str, value: &str) -> Result<bool, String> {
        let field = mapping(&self.compilation, path, "value")?;
        Ok(semantic_text(&self.source[field.range.start..field.range.end]) == semantic_text(value))
    }
}

fn preserve_comments(text: &str) -> Result<(), String> {
    if liva_syntax::contains_comments(text) {
        return Err(
            "This field contains comments; edit it in source to preserve comment placement".into(),
        );
    }
    Ok(())
}

fn insert(source: &str, parent: &Mapping, body: &str) -> Result<String, String> {
    let end = parent
        .range
        .end
        .checked_sub(1)
        .ok_or("Incomplete parent block")?;
    if source.get(end..parent.range.end) != Some("}") {
        return Err("Incomplete parent block".into());
    }
    let line_start = source[..end].rfind('\n').map_or(0, |i| i + 1);
    let prefix = &source[line_start..end];
    let mut result = source.to_string();

    if prefix.chars().all(|c| c == ' ' || c == '\t') {
        let newline = if source.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let unit = if prefix.contains('\t') { "\t" } else { "  " };
        // Continuation lines may belong to quoted CSS values; preserve them verbatim.
        let inserted = format!("{prefix}{unit}{body}{newline}");
        result.insert_str(line_start, &inserted);
    } else {
        // Existing compact blocks stay compact. A newline terminates declarations
        // before the inserted block without rewriting existing separators.
        let newline = if source.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        result.insert_str(end, &format!("{newline}{body}{newline}"));
    }

    Ok(result)
}

fn set(
    source: &str,
    compiled: &Compilation,
    path: &str,
    value: &str,
) -> Result<EditResult, String> {
    preserve_comments(value)?;
    let mut result = source.to_string();

    if let Ok(field) = mapping(compiled, path, "value") {
        let old = &source[field.range.start..field.range.end];
        preserve_comments(old)?;
        let leading = old.len() - old.trim_start().len();
        let trailing = old.len() - old.trim_end().len();
        result.replace_range(
            field.range.start + leading..field.range.end - trailing,
            value.trim(),
        );
    } else {
        let frame_path = address::easing_parent(path).ok_or("Unknown editable field")?;
        let field = mapping(compiled, &address::child(frame_path, "value"), "value")?;
        preserve_comments(&source[field.range.start..field.range.end])?;
        preserve_comments(value)?;
        result.insert_str(field.range.end, &format!(" @{}", value.trim()));
    }

    let updated = EditResult::checked(result)?;
    let updated_path = address::after_set(path, value)?;
    if !updated.matches_value(&updated_path, value)? {
        return Err(
            "A field edit must contain exactly one value, not additional declarations".into(),
        );
    }
    Ok(updated)
}

fn typed_destination(
    compiled: &Compilation,
    destination: &address::Destination<'_>,
) -> Result<String, String> {
    let definition = compiled
        .definitions
        .iter()
        .find(|item| item.name == destination.motion)
        .ok_or("Unknown motion")?;

    let (path, layers) = match destination.scope {
        Scope::Lifecycle(phase) => (
            address::child(destination.motion, phase),
            definition.layers.as_slice(),
        ),
        Scope::Layer { name, index } => {
            let layer = definition
                .layers
                .iter()
                .find(|item| item.name == name)
                .ok_or("Unknown layer")?;
            let index = address::transition_index(index)?;
            layer
                .transitions
                .get(index)
                .ok_or("Unknown transition declaration identity")?;

            (
                address::transition(&address::layer(destination.motion, name), index),
                std::slice::from_ref(layer),
            )
        }
    };

    let declared = layers
        .iter()
        .flat_map(|layer| {
            layer
                .targets
                .iter()
                .chain(layer.states.iter().flat_map(|state| &state.targets))
        })
        .any(|target| {
            target.name == destination.target
                && target.properties.iter().any(|property| {
                    property
                        .css()
                        .is_some_and(|property| property.name == destination.property)
                })
        });

    if !declared {
        return Err("Cannot add an undeclared CSS property".into());
    }

    Ok(path)
}

fn ensure_typed_property(
    source: &str,
    compiled: &Compilation,
    path: &str,
) -> Result<String, String> {
    if mapping(compiled, path, "block").is_ok() {
        return Ok(source.into());
    }

    let destination = address::destination(path)?;
    let transition_path = typed_destination(compiled, &destination)?;
    let target_path = destination.target_path;
    let property_name = destination.property;

    let property = format!("{property_name} ~> {{}}");

    if let Ok(target) = mapping(compiled, target_path, "block") {
        return insert(source, target, &property);
    }

    let target = match crate::target::TargetId::from_name(destination.target.into()) {
        crate::target::TargetId::Root => property,
        crate::target::TargetId::Named(name) => format!("{name} {{ {property} }}"),
    };

    if mapping(compiled, &transition_path, "block").is_err() {
        let (name, phase) = address::lifecycle_parts(&transition_path)?;

        return insert(
            source,
            mapping(compiled, name, "block")?,
            &format!("{phase} {{ {target} }}"),
        );
    }

    let transition = mapping(compiled, &transition_path, "block")?;

    if source[transition.range.start..transition.range.end]
        .trim_end()
        .ends_with('}')
    {
        insert(source, transition, &target)
    } else {
        let mut result = source.to_string();
        result.insert_str(transition.range.end, &format!(" {{ {target} }}"));
        Ok(result)
    }
}

fn property_syntax(source: &str, field: &Mapping) -> Result<liva_syntax::SyntaxNode, String> {
    liva_syntax::parse(source)
        .root
        .syntax()
        .descendants()
        .find(|node| node.range() == field.range)
        .ok_or_else(|| "Unknown property declaration".into())
}

fn structural_decorator(source: &str, offset: usize, expression: &str) -> String {
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let line_start = source[..offset].rfind('\n').map_or(0, |index| index + 1);
    let preceding = &source[line_start..offset];
    let indentation: String = preceding
        .chars()
        .take_while(|character| matches!(character, ' ' | '\t'))
        .collect();

    let leading = if preceding.trim().is_empty() {
        String::new()
    } else {
        format!("{newline}{indentation}")
    };

    format!("{leading}@{}{newline}{indentation}", expression.trim())
}

fn edit_typed_timing(
    source: &str,
    compiled: &Compilation,
    path: &str,
    value: Option<&str>,
) -> Result<EditResult, String> {
    if !address::is_track(path) {
        return Err("Timing overrides belong to a property".into());
    }

    let prepared = if value.is_some() {
        ensure_typed_property(source, compiled, path)?
    } else {
        source.into()
    };
    let current = compile(&prepared, true);
    let field = mapping(&current, path, "block")?;
    let node = property_syntax(&prepared, field)?;

    if liva_syntax::ast::Property::cast(node.clone())
        .is_some_and(|property| property.is_attachment())
    {
        return Err("Controller attachments are source-owned expressions".into());
    }
    let mut result = prepared.clone();

    let decorator = node.decorators().next();

    match (decorator, value) {
        (Some(decorator), Some(value)) => {
            preserve_comments(&decorator.text())?;
            preserve_comments(value)?;
            let range = decorator.expression_range();
            result.replace_range(range.start..range.end, value.trim());
        }
        (Some(decorator), None) => {
            preserve_comments(&decorator.text())?;
            let range = decorator.range();
            result.replace_range(range.start..range.end, "");
        }
        (None, Some(value)) => {
            preserve_comments(value)?;
            if let Some(property) = liva_syntax::ast::Property::cast(node.clone()) {
                let boundary = property
                    .value_node()
                    .ok_or("Missing property value")?
                    .range();
                let end = boundary.end
                    - (prepared[boundary.start..boundary.end].len()
                        - prepared[boundary.start..boundary.end].trim_end().len());
                result.insert_str(end, &format!(" @{}", value.trim()));
            } else {
                result.insert_str(
                    field.range.start,
                    &structural_decorator(&prepared, field.range.start, value),
                );
            }
        }
        (None, None) => return Err("This property has no local timing override".into()),
    }

    let updated = EditResult::checked(result)?;

    if let Some(value) = value
        && !updated.matches_value(&address::child(path, "timing"), value)?
    {
        return Err("A timing edit must contain one expression".into());
    }

    Ok(updated)
}

fn prepare_typed_track(mut current: EditResult, path: &str) -> Result<EditResult, String> {
    if mapping(&current.compilation, path, "block").is_err() {
        let source = ensure_typed_property(&current.source, &current.compilation, path)?;
        current = EditResult::checked(source)?;
    }

    let prepared = &current.source;
    let field = mapping(&current.compilation, path, "block")?;
    let node = property_syntax(prepared, field)?;

    if liva_syntax::ast::Property::cast(node.clone())
        .is_some_and(|property| property.is_attachment())
    {
        return Err("Controller attachments are source-owned expressions".into());
    }

    if node.kind() == liva_syntax::Kind::Block {
        return Ok(current);
    }

    if address::in_state(path) {
        return Err(
            "Select an existing transition instead of converting a state declaration to a track"
                .into(),
        );
    }

    preserve_comments(&node.text().to_string())?;
    let property =
        liva_syntax::ast::Property::cast(node).ok_or("Expected a property declaration")?;
    let name = property.header().ok_or("Missing property name")?;
    let value = property.value_text().ok_or("Missing property value")?;
    let timing = property
        .decorators()
        .next()
        .map(|decorator| {
            structural_decorator(prepared, field.range.start, &decorator.expression_text())
        })
        .unwrap_or_default();
    let endpoint = if address::in_enter(path) { 0 } else { 100 };
    let body = format!("{timing}{name} ~> {{ {endpoint}%: {value} }}");
    let mut result = current.source;
    result.replace_range(field.range.start..field.range.end, &body);
    EditResult::checked(result)
}

fn remove_frame(current: EditResult, path: &str) -> Result<EditResult, String> {
    let (track, offset) = address::frame_parts(path)
        .filter(|_| address::whole_frame(path))
        .ok_or("Only whole keyframes can be removed")?;
    let frame = mapping(&current.compilation, path, "block")?;
    let mut source = current.source;
    preserve_comments(&source[frame.range.start..frame.range.end])?;

    // A style track must retain a destination. Its last frame can become an
    // ordinary declaration, whereas directional and lifecycle tracks inherit.
    if offset == "1" && address::destination(track).is_err() {
        let block = mapping(&current.compilation, track, "block")?;
        let property = liva_syntax::ast::PropertyBlock::cast(property_syntax(&source, block)?)
            .ok_or("Expected a keyframe track")?;
        if property.keyframes().count() != 1 {
            return Err("A style keyframe track requires a 100% destination".into());
        }

        preserve_comments(&source[block.range.start..block.range.end])?;
        let name = property.header().ok_or("Missing property name")?;
        let value = mapping(
            &current.compilation,
            &address::child(path, "value"),
            "value",
        )?;
        let text = &source[value.range.start..value.range.end];
        let timing = property
            .decorators()
            .next()
            .map(|decorator| format!(" @{}", decorator.expression_text()))
            .unwrap_or_default();
        let declaration = format!("{name}: {}{timing};", text.trim());
        source.replace_range(block.range.start..block.range.end, &declaration);
    } else {
        source.replace_range(frame.range.start..frame.range.end, "");
    }

    EditResult::checked(source)
}

fn edit_path(edit: &Edit) -> &str {
    match edit {
        Edit::Easing { path, .. }
        | Edit::Timing { path, .. }
        | Edit::Set { path, .. }
        | Edit::RemoveFrame { path }
        | Edit::AddFrame { path, .. } => path,
    }
}

/// Locate the authored block through the property mapping, since a target can
/// now have several blocks. Fall back to the target for insertion operations.
fn grouped_source(
    source: &str,
    compiled: &Compilation,
    path: &str,
) -> Option<liva_syntax::ast::Target> {
    let member = address::member(path)?;
    let target_path = address::target(member.scope, member.name);
    let property_path = address::property_ancestor(path);
    let field = property_path
        .as_ref()
        .and_then(|path| mapping(compiled, path, "block").ok())
        .or_else(|| mapping(compiled, &target_path, "block").ok())?;
    let node = property_syntax(source, field).ok()?;
    node.ancestors()
        .find_map(liva_syntax::ast::Target::cast)
        .filter(|target| target.references().len() > 1)
}

fn split_group(source: &str, target: &liva_syntax::ast::Target, selected: &str) -> String {
    let range = target.range();
    let references = target.references();
    let header = target.header_node().unwrap();
    let render = |selected_only: bool| {
        let mut removals = vec![];
        let mut kept = false;
        for token in header
            .syntax()
            .children_with_tokens()
            .filter_map(|item| item.into_token())
        {
            if token.kind() == liva_syntax::Kind::Trivia {
                continue;
            }
            let start = u32::from(token.text_range().start()) as usize;
            let end = u32::from(token.text_range().end()) as usize;
            if token.text() == "," {
                // Keep separators only when a retained member exists on both sides.
                let following = references
                    .iter()
                    .any(|(name, r)| r.start > start && ((name == selected) == selected_only));
                if !(kept && following) {
                    removals.push(start..end);
                }
                kept = false;
            } else if (token.text() == selected) == selected_only {
                kept = true;
            } else {
                removals.push(start..end);
            }
        }
        let mut text = source[range.start..range.end].to_string();
        for removal in removals.into_iter().rev() {
            text.replace_range(removal.start - range.start..removal.end - range.start, "");
        }
        text
    };
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let line_start = source[..range.start]
        .rfind('\n')
        .map_or(0, |index| index + 1);
    let indent: String = source[line_start..range.start]
        .chars()
        .take_while(|c| matches!(c, ' ' | '\t'))
        .collect();
    let mut result = source.to_string();
    result.replace_range(
        range.start..range.end,
        &format!(
            "{}{newline}{newline}{indent}{}",
            render(false),
            render(true)
        ),
    );
    result
}

/// Apply edits in order against the mappings from each preceding change.
/// Returns the final source and its development compilation only if every edit succeeds.
pub fn apply_edits(source: &str, edits: &[Edit]) -> Result<EditResult, String> {
    if edits.len() > 100 {
        return Err("At most 100 edits per transaction".into());
    }
    let mut result = EditResult::checked(source.to_owned())?;

    let mut skipped = std::collections::BTreeSet::new();
    for (index, edit) in edits.iter().enumerate() {
        if skipped.contains(&index) {
            continue;
        }
        let current = &result.source;
        let compiled = &result.compilation;
        let path = edit_path(edit);
        if address::is_layout(path) {
            return Err("Layout configuration is inspection-only; edit $layout in source".into());
        }
        let unchanged_field = match edit {
            Edit::Set { value, .. } => Some((path.to_string(), value)),
            Edit::Timing {
                value: Some(value), ..
            } if address::is_track(path) => Some((address::child(path, "timing"), value)),
            Edit::Easing {
                value: Some(value), ..
            } => Some((address::child(path, "easing"), value)),
            _ => None,
        };
        if unchanged_field.is_some_and(|(field_path, value)| {
            !liva_syntax::contains_comments(value)
                && result
                    .matches_value(&field_path, value)
                    .is_ok_and(|matches| matches)
        }) {
            continue;
        }
        if matches!(edit, Edit::Easing { value: None, .. })
            && address::has_frame(path)
            && mapping(compiled, path, "block").is_ok_and(|field| {
                property_syntax(current, field)
                    .is_ok_and(|node| node.kind() == liva_syntax::Kind::Declaration)
            })
            && mapping(compiled, &address::decorator(path, "easing"), "block").is_err()
        {
            continue;
        }
        if let Some(group) = grouped_source(current, compiled, path) {
            let address::Member {
                scope,
                name: selected,
                suffix,
            } = address::member(path).unwrap();
            let suffix = suffix.unwrap_or_default();

            let mut matching = vec![];
            let mut all = true;

            for (name, _) in group.references() {
                if name == selected {
                    continue;
                }

                let target = address::target(scope, &name);
                let sibling_path = address::child(&target, suffix);
                let mut expected = serde_json::to_value(edit).unwrap();
                expected["path"] = sibling_path.into();
                // Preserve order within a property (including frame operations),
                // while allowing independent property edits to retain the group.
                let sibling_target = address::child(&target, "");
                let sibling_property = address::sibling_property(&target, suffix);

                if let Some((other, candidate)) =
                    edits
                        .iter()
                        .enumerate()
                        .skip(index + 1)
                        .find(|(i, candidate)| {
                            !skipped.contains(i)
                                && edit_path(candidate).starts_with(&sibling_target)
                                && sibling_property.as_ref().is_none_or(|property| {
                                    !address::has_property(edit_path(candidate))
                                        || address::within(edit_path(candidate), property)
                                })
                        })
                    && serde_json::to_value(candidate).unwrap() == expected
                    // Distinct property paths can alias the same block decorator.
                    // Do not cross writes through another alias of that field.
                    // Identical member requests are part of this same coalescing group.
                    && !edits[index + 1..other].iter().enumerate().any(|(offset, between)| {
                        !skipped.contains(&(index + 1 + offset))
                            && matches!((edit, between), (Edit::Set { .. }, Edit::Set { .. }))
                            && !matches!((edit, between),
                                (Edit::Set { value, .. }, Edit::Set { path: other_path, value: other_value })
                                if value == other_value && address::member(other_path).and_then(|member| member.suffix) == Some(suffix))
                            && mapping(compiled, path, "value").is_ok_and(|field| {
                                mapping(compiled, edit_path(between), "value").is_ok_and(|other| {
                                    field.range.start < other.range.end
                                        && other.range.start < field.range.end
                                })
                            })
                    })
                    && grouped_source(current, compiled, edit_path(candidate))
                        .is_some_and(|sibling| sibling.range() == group.range())
                    && match edit {
                        // Lowered block defaults may have different mapping paths
                        // when only one member also has another authored block.
                        Edit::Set { .. } => {
                            mapping(compiled, path, "value")
                                .ok()
                                .map(|field| &field.range)
                                == mapping(compiled, edit_path(candidate), "value")
                                    .ok()
                                    .map(|field| &field.range)
                        }
                        Edit::AddFrame { .. } | Edit::Timing { value: Some(_), .. } => {
                            ensure_typed_property(current, compiled, edit_path(candidate)).is_ok()
                        }
                        _ => true,
                    }
                {
                    matching.push(other);
                } else {
                    all = false;
                    break;
                }
            }
            if all {
                skipped.extend(matching);
            } else {
                result = EditResult::checked(split_group(current, &group, selected))?;
            }
        }

        let frame_path = match edit {
            Edit::Set { path, .. } | Edit::Easing { path, .. } | Edit::RemoveFrame { path } => {
                address::frame_parts(path).map(|(track, _)| track)
            }
            _ => None,
        };

        if let Some(path) = frame_path {
            result = prepare_typed_track(result, path)?;
        }

        let current = &result.source;
        let compiled = &result.compilation;
        result = match edit {
            Edit::Easing { path, value } => {
                let frame = mapping(compiled, path, "block")?;
                if !address::has_frame(path)
                    || property_syntax(current, frame)?.kind() != liva_syntax::Kind::Declaration
                {
                    return Err("Segment easing belongs to a keyframe".into());
                }

                if let Some(value) = value {
                    set(current, compiled, &address::child(path, "easing"), value)?
                } else if let Ok(decorator) =
                    mapping(compiled, &address::decorator(path, "easing"), "block")
                {
                    preserve_comments(&current[decorator.range.start..decorator.range.end])?;
                    let mut source = result.source;
                    source.replace_range(decorator.range.start..decorator.range.end, "");
                    EditResult::checked(source)?
                } else {
                    continue;
                }
            }
            Edit::Timing { path, value } => {
                edit_typed_timing(current, compiled, path, value.as_deref())?
            }
            Edit::Set { path, value } => set(current, compiled, path, value)?,
            Edit::RemoveFrame { path } => remove_frame(result, path)?,
            Edit::AddFrame {
                path,
                offset,
                value,
                easing,
            } => {
                preserve_comments(value)?;
                if let Some(easing) = easing {
                    preserve_comments(easing)?;
                }
                if !offset.is_finite() || !(0.0..=1.0).contains(offset) {
                    return Err("Offset must be between 0 and 1".into());
                }
                if !address::is_track(path) {
                    return Err("Frames must belong to a property track".into());
                }
                let body = format!(
                    "{}%: {}{}",
                    offset * 100.0,
                    value,
                    easing.as_ref().map_or(String::new(), |e| format!(" @{e}"))
                );
                let prepared = prepare_typed_track(result, path)?;
                let source = insert(
                    &prepared.source,
                    mapping(&prepared.compilation, path, "block")?,
                    &body,
                )?;
                let updated = EditResult::checked(source)?;
                let normalized = (offset * 100.0) / 100.0;
                let frame_path = address::frame(path, normalized);
                if !updated.matches_value(&address::child(&frame_path, "value"), value)? {
                    return Err("Frame value contains extra declarations".into());
                }
                if let Some(easing) = easing
                    && !updated.matches_value(&address::child(&frame_path, "easing"), easing)?
                {
                    return Err("Frame easing contains extra declarations".into());
                }
                updated
            }
        };
    }

    Ok(result)
}
