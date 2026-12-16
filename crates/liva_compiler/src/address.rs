//! Source mapping keys shared by lowering and source edits. Identifiers are
//! unescaped. Edit probes preserve the existing permissive segment checks,
//! while creation of missing tracks requires an exact destination shape.

pub(super) fn layer(motion: &str, name: &str) -> String {
    format!("{motion}/layer/{name}")
}

pub(super) fn state(layer: &str, name: &str) -> String {
    format!("{layer}/state/{name}")
}

pub(super) fn transition(layer: &str, index: usize) -> String {
    format!("{layer}/transition/{index}")
}

pub(super) fn target(scope: &str, name: &str) -> String {
    format!("{scope}/target/{name}")
}

pub(super) fn property(target: &str, name: &str) -> String {
    format!("{target}/property/{name}")
}

/// Use the normalized f64 directly, including signed zero and all significant digits.
pub(super) fn frame(track: &str, offset: f64) -> String {
    format!("{track}/frame/{offset}")
}

pub(super) fn child(parent: &str, name: &str) -> String {
    format!("{parent}/{name}")
}

pub(super) fn decorator(parent: &str, field: &str) -> String {
    format!("{parent}/{field}/decorator")
}

pub(super) fn is_motion(path: &str) -> bool {
    !path.is_empty() && !path.contains('/')
}

pub(super) fn has_property(path: &str) -> bool {
    path.contains("/property/")
}

pub(super) fn has_frame(path: &str) -> bool {
    path.contains("/frame/")
}

pub(super) fn is_track(path: &str) -> bool {
    has_property(path) && !has_frame(path)
}

pub(super) fn is_layout(path: &str) -> bool {
    path.split('/').any(|segment| segment == "$layout")
}

pub(super) fn in_state(path: &str) -> bool {
    path.contains("/state/")
}

pub(super) fn in_enter(path: &str) -> bool {
    path.contains("/enter/")
}

pub(super) fn target_header(path: &str) -> Option<&str> {
    path.rsplit_once("/target/").map(|(_, name)| name)
}

pub(super) fn frame_parts(path: &str) -> Option<(&str, &str)> {
    path.rsplit_once("/frame/")
}

pub(super) fn whole_frame(path: &str) -> bool {
    frame_parts(path).is_some_and(|(_, tail)| !tail.contains('/'))
}

pub(super) fn easing_parent(path: &str) -> Option<&str> {
    path.strip_suffix("/easing")
}

/// An offset edit changes the key used to verify the recompiled field.
pub(super) fn after_set(path: &str, value: &str) -> Result<String, &'static str> {
    let Some(parent) = path.strip_suffix("/offset") else {
        return Ok(path.into());
    };

    let (track, _) = frame_parts(parent).ok_or("Invalid frame offset path")?;
    let offset = value
        .trim()
        .strip_suffix('%')
        .and_then(|v| v.parse::<f64>().ok())
        .ok_or("Expected a percentage")?
        / 100.0;

    Ok(child(&frame(track, offset), "offset"))
}

pub(super) struct Member<'a> {
    pub scope: &'a str,
    pub name: &'a str,
    pub suffix: Option<&'a str>,
}

pub(super) fn member(path: &str) -> Option<Member<'_>> {
    let (scope, tail) = path.split_once("/target/")?;
    let mut parts = tail.splitn(2, '/');
    let name = parts.next().unwrap();
    let suffix = parts.next();

    Some(Member {
        scope,
        name,
        suffix,
    })
}

pub(super) fn property_ancestor(path: &str) -> Option<String> {
    let (parent, tail) = path.split_once("/property/")?;

    Some(property(parent, tail.split('/').next().unwrap()))
}

pub(super) fn sibling_property(target: &str, suffix: &str) -> Option<String> {
    let tail = suffix.strip_prefix("property/")?;

    Some(property(target, tail.split('/').next().unwrap()))
}

pub(super) fn within(path: &str, parent: &str) -> bool {
    path.strip_prefix(parent)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

pub(super) enum Scope<'a> {
    Lifecycle(&'a str),
    Layer { name: &'a str, index: &'a str },
}

pub(super) struct Destination<'a> {
    pub motion: &'a str,
    pub scope: Scope<'a>,
    pub target: &'a str,
    pub property: &'a str,
    pub target_path: &'a str,
}

/// Keep the index textual until motion and layer resolution so diagnostics
/// for unknown declarations retain their precedence.
pub(super) fn destination(path: &str) -> Result<Destination<'_>, &'static str> {
    let parts: Vec<_> = path.split('/').collect();
    let (motion, scope, target, property) = match parts.as_slice() {
        [
            motion,
            phase @ ("enter" | "leave"),
            "target",
            target,
            "property",
            property,
        ] => (*motion, Scope::Lifecycle(phase), *target, *property),
        [
            motion,
            "layer",
            name,
            "transition",
            index,
            "target",
            target,
            "property",
            property,
        ] => (*motion, Scope::Layer { name, index }, *target, *property),
        _ => return Err("Select an existing layer transition for this property"),
    };

    let (target_path, _) = path.rsplit_once("/property/").unwrap();

    Ok(Destination {
        motion,
        scope,
        target,
        property,
        target_path,
    })
}

pub(super) fn transition_index(index: &str) -> Result<usize, &'static str> {
    index
        .parse()
        .map_err(|_| "Invalid transition declaration identity")
}

pub(super) fn lifecycle_parts(path: &str) -> Result<(&str, &str), &'static str> {
    path.split_once('/').ok_or("Invalid lifecycle path")
}

#[cfg(test)]
mod tests;
