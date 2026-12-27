//! Static lifecycle ownership over Vue elements in template preorder.
//! Element indices refer to the caller's Vue nodes, so transformations can
//! retain authored expressions, keys, modifiers and source maps.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Template {
    elements: Vec<Element>,
    motions: Vec<Motion>,
}

#[derive(Deserialize)]
struct Element {
    parent: Option<usize>,
    previous: Option<usize>,
    tag: String,
    native: bool,
    component: bool,
    // An empty argument denotes a directive without a static name.
    motion: Option<String>,
    target: Option<String>,
    conditional: bool,
    alternative: bool,
    repeated: bool,
    shown: bool,
    keyed: bool,
}

#[derive(Deserialize)]
struct Motion {
    name: String,
    enter: Option<Vec<String>>,
    leave: Option<Vec<String>>,
}

impl Motion {
    fn lifecycle(&self) -> bool {
        self.enter.is_some() || self.leave.is_some()
    }

    fn target(&self, name: &str) -> Option<Target> {
        let contains = |phase: &Option<Vec<String>>| {
            phase
                .as_ref()
                .is_some_and(|targets| targets.iter().any(|target| target == name))
        };
        let enter = contains(&self.enter);
        let leave = contains(&self.leave);

        (enter || leave).then(|| Target {
            motion: self.name.clone(),
            target: name.into(),
            enter,
            leave,
        })
    }
}

#[derive(Default, Serialize)]
pub struct Plan {
    roots: Vec<usize>,
    boundaries: Vec<Boundary>,
    associations: Vec<Association>,
}

#[derive(Serialize)]
struct Association {
    target: usize,
    root: usize,
    #[serde(rename = "self")]
    self_target: bool,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
struct Entry {
    boundary: usize,
    member: usize,
}

#[derive(Serialize)]
struct Boundary {
    members: Vec<usize>,
    operation: &'static str,
    targets: Vec<Target>,
}

#[derive(Clone, Serialize, PartialEq)]
struct Target {
    motion: String,
    target: String,
    enter: bool,
    leave: bool,
}

#[derive(Debug, Serialize)]
pub struct Diagnostic {
    element: usize,
    message: &'static str,
}

/// Validate ownership in source order and return the first blocking diagnostic.
/// The Vue adapter supplies earlier element indices for parents and siblings.
pub fn analyze(template: Template) -> Result<Plan, Diagnostic> {
    let Template { elements, motions } = template;
    let mut plan = Plan::default();
    let mut chains = vec![None; elements.len()];
    let mut members = vec![Vec::new(); elements.len()];
    let mut owners = vec![None; elements.len()];
    let mut definitions = vec![None; elements.len()];
    let has_lifecycle = motions.iter().any(Motion::lifecycle);

    for (id, node) in elements.iter().enumerate() {
        if node.conditional {
            chains[id] = Some(id);
        } else if node.alternative {
            chains[id] = node.previous.and_then(|previous| chains[previous]);
        }

        if let Some(owner) = chains[id] {
            members[owner].push(id);
        }

        if let Some(name) = &node.motion {
            if name.is_empty() && has_lifecycle {
                return Err(Diagnostic {
                    element: id,
                    message: "Liva presence requires a static Motion directive argument.",
                });
            }

            definitions[id] = motions.iter().find(|motion| motion.name == *name);
            if definitions[id].is_some() {
                plan.roots.push(id);
            }
        }
    }

    let ancestors = |id| std::iter::successors(Some(id), |&index: &usize| elements[index].parent);
    for (target, node) in elements.iter().enumerate() {
        let self_target = definitions[target].and_then(|motion| motion.target("self"));
        if node.target.is_none() && self_target.is_none() {
            continue;
        }

        let Some(root) = ancestors(target).find(|&index| elements[index].motion.is_some()) else {
            return Err(Diagnostic {
                element: target,
                message: "Place v-liva-target on a Motion root or inside it in the same template.",
            });
        };
        let Some(motion) = definitions[root] else {
            continue;
        };
        if node.target.as_deref() == Some("") && motion.lifecycle() {
            return Err(Diagnostic {
                element: target,
                message: "Liva presence requires a static target directive argument.",
            });
        }

        let named = node.target.as_deref().and_then(|name| motion.target(name));
        let targets: Vec<_> = self_target.iter().chain(named.iter()).collect();
        if targets.is_empty() {
            continue;
        }
        if !node.native || !elements[root].native {
            return Err(Diagnostic {
                element: target,
                message: "Liva lifecycle targets and Motion roots must be native elements in the same SFC.",
            });
        }

        let mut path: Vec<_> = ancestors(target).collect();
        path.reverse();
        let mut operations = Vec::new();
        for (position, &id) in path.iter().enumerate() {
            let element = &elements[id];
            let operation = if element.repeated {
                "for"
            } else if chains[id].is_some() {
                "if"
            } else if element.shown {
                "show"
            } else {
                continue;
            };
            operations.push((position, operation));
        }
        if operations.is_empty() && targets.iter().any(|item| item.enter) {
            operations.push((path.len() - 1, "mount"));
        }

        let mut entries = Vec::new();
        for (position, operation) in operations {
            let id = path[position];
            validate(&elements, &path, position)?;

            let owner = chains[id].unwrap_or(id);
            let boundary = *owners[owner].get_or_insert_with(|| {
                plan.boundaries.push(Boundary {
                    members: if chains[id].is_some() {
                        std::mem::take(&mut members[owner])
                    } else {
                        vec![owner]
                    },
                    operation,
                    targets: Vec::new(),
                });
                plan.boundaries.len() - 1
            });

            let selected = &mut plan.boundaries[boundary].targets;
            for item in &targets {
                if !selected.contains(item) {
                    selected.push((*item).clone());
                }
            }

            entries.push(Entry {
                boundary,
                member: id,
            });
        }

        plan.associations.push(Association {
            target,
            root,
            self_target: self_target.is_some(),
            entries,
        });
    }

    Ok(plan)
}

fn validate(elements: &[Element], path: &[usize], position: usize) -> Result<(), Diagnostic> {
    let id = path[position];
    let node = &elements[id];
    let fail = |message| {
        Err(Diagnostic {
            element: id,
            message,
        })
    };

    if !node.native {
        return fail(
            "Liva presence requires a native structural element. Move v-if/v-for/v-show onto a native element.",
        );
    }
    if path[position..]
        .iter()
        .any(|&index| elements[index].component)
    {
        return fail(
            "Liva cannot delay removal across a child component. Keep the structural operation and targets in native elements in this SFC.",
        );
    }
    if [
        node.repeated,
        node.conditional || node.alternative,
        node.shown,
    ]
    .into_iter()
    .filter(|active| *active)
    .count()
        > 1
    {
        return fail(
            "Separate combined v-if/v-for/v-show operations onto nested native elements for Liva presence.",
        );
    }
    if node.repeated && !node.keyed {
        return fail("Liva leave/enter animations in v-for require an explicit :key.");
    }

    for &ancestor in path[..position].iter().rev() {
        let parent = &elements[ancestor];
        if matches!(
            parent.tag.as_str(),
            "Transition" | "transition" | "TransitionGroup" | "transition-group"
        ) {
            return Err(Diagnostic {
                element: ancestor,
                message: "Vue Transition conflicts with Liva lifecycle ownership. Remove the Vue Transition and define enter/leave animations in Liva.",
            });
        }
        if parent.native {
            break;
        }
    }

    Ok(())
}
