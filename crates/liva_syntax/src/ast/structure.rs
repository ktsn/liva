use super::{AstNode, HasHeader, HasItems, HasValue, expression};
use crate::{Kind, SyntaxNode};

macro_rules! node {
    ($name:ident, $test:expr) => {
        #[derive(Debug, Clone)]
        pub struct $name(SyntaxNode);

        impl AstNode for $name {
            fn cast(node: SyntaxNode) -> Option<Self> {
                ($test)(&node).then_some(Self(node))
            }
            fn syntax(&self) -> &SyntaxNode {
                &self.0
            }
        }
    };
}

fn block_depth(node: &SyntaxNode) -> usize {
    node.ancestors()
        .skip(1)
        .filter(|node| node.kind() == Kind::Block)
        .count()
}

fn keyword(node: &SyntaxNode, word: &str) -> bool {
    node.kind() == Kind::Block
        && node
            .children()
            .find(|node| node.kind() == Kind::Header)
            .is_some_and(|header| {
                // A list is a target header even when its first member spells a keyword.
                !header
                    .children_with_tokens()
                    .filter_map(|item| item.into_token())
                    .filter(|token| token.kind() != Kind::Trivia)
                    .nth(1)
                    .is_some_and(|token| token.text() == ",")
                    && header.semantic_text().split_whitespace().next() == Some(word)
            })
}

node!(Document, |n: &SyntaxNode| n.kind() == Kind::Document);
node!(Block, |n: &SyntaxNode| n.kind() == Kind::Block);
// Top-level blocks retain the Motion view even when their header is incomplete.
node!(Motion, |n: &SyntaxNode| n.kind() == Kind::Block
    && n.parent().is_some_and(|p| p.kind() == Kind::Document));
node!(Layer, |n: &SyntaxNode| block_depth(n) == 1
    && keyword(n, "layer"));
node!(State, |n: &SyntaxNode| keyword(n, "state")
    && (block_depth(n) == 1
        || n.parent()
            .is_some_and(|parent| Layer::cast(parent).is_some())));
// A bare `on { ... }` remains a named target; an event header has a parsed condition.
node!(OnBlock, |n: &SyntaxNode| keyword(n, "on")
    && n.child::<Header>().is_some_and(|header| header
        .child::<Condition>()
        .is_some()));
node!(Transition, |n: &SyntaxNode| {
    if !(keyword(n, "transition") || keyword(n, "enter") || keyword(n, "leave")) {
        return false;
    }

    block_depth(n) == 1
        || n.parent().is_some_and(|parent| {
            Layer::cast(parent.clone()).is_some() || OnBlock::cast(parent.clone()).is_some()
            // Keep bare transition, enter and leave blocks available as state targets.
            || (State::cast(parent).is_some() && keyword(n, "transition") &&
                n.child::<Header>().is_some_and(|header| header.semantic_text().contains("->")))
        })
});
node!(Target, |n: &SyntaxNode| n.kind() == Kind::Block
    && PropertyBlock::cast(n.clone()).is_none()
    && State::cast(n.clone()).is_none()
    && OnBlock::cast(n.clone()).is_none()
    && Transition::cast(n.clone()).is_none()
    && n.parent().is_some_and(|parent| State::cast(
        parent.clone()
    )
    .is_some()
        || Layer::cast(parent.clone()).is_some()
        || Transition::cast(parent).is_some()));
node!(PropertyBlock, |n: &SyntaxNode| n.kind() == Kind::Block
    && n.children_with_tokens().any(|element| element
        .as_token()
        .is_some_and(|token| token.text() == "~>")));
node!(Keyframe, |n: &SyntaxNode| n.kind() == Kind::Declaration
    && n.parent()
        .is_some_and(
            |parent| PropertyBlock::cast(parent).is_some()
        )
    && n.child::<Header>()
        .is_some_and(|h| h.semantic_text().ends_with('%')));
node!(Property, |n: &SyntaxNode| n.kind() == Kind::Declaration);
// Reserved declarations retain their typed view even when their value is malformed.
node!(LayoutDeclaration, |n: &SyntaxNode| n.kind()
    == Kind::Declaration
    && n.child::<Header>()
        .is_some_and(|header| header.semantic_text() == "$layout"));
node!(Event, |n: &SyntaxNode| n.kind() == Kind::Event);
node!(LetBinding, |n: &SyntaxNode| n.kind() == Kind::Let);
node!(Parameter, |n: &SyntaxNode| n.kind() == Kind::Parameter);
node!(Parameters, |n: &SyntaxNode| n.kind() == Kind::Parameters);
node!(TypeReference, |n: &SyntaxNode| n.kind()
    == Kind::TypeReference);
node!(Header, |n: &SyntaxNode| n.kind() == Kind::Header);
node!(Value, |n: &SyntaxNode| n.kind() == Kind::Value);
node!(Condition, |n: &SyntaxNode| n.kind() == Kind::Condition);
node!(Decorator, |n: &SyntaxNode| n.kind() == Kind::Decorator);
node!(Interpolation, |n: &SyntaxNode| n.kind()
    == Kind::Interpolation);

macro_rules! implement {
    ($trait:ident: $($name:ident),+ $(,)?) => { $(impl $trait for $name {})+ };
}
implement!(HasHeader: Block, Motion, Layer, State, Transition, Target, PropertyBlock, Keyframe, Property, LayoutDeclaration, LetBinding, Parameter, Event, OnBlock);
implement!(HasValue: Property, LayoutDeclaration, LetBinding, Keyframe);
implement!(HasItems: Document, Block, Motion, Layer, State, Transition, Target, PropertyBlock, OnBlock);

impl Document {
    pub fn motions(&self) -> impl Iterator<Item = Motion> {
        self.children()
    }
}

impl Motion {
    pub fn name(&self) -> Option<String> {
        let header = self.header_node()?;
        let mut before = String::new();
        let mut after = String::new();
        let mut parameter_lists = 0;

        for element in header.syntax().children_with_tokens() {
            match element {
                rowan::NodeOrToken::Node(node) if node.kind() == Kind::Parameters => {
                    parameter_lists += 1;
                }
                rowan::NodeOrToken::Token(token) => {
                    let spelling = if token.kind() == Kind::Trivia
                        && (token.text().starts_with("/*") || token.text().starts_with("//"))
                    {
                        " "
                    } else {
                        token.text()
                    };
                    if parameter_lists == 0 {
                        before.push_str(spelling);
                    } else {
                        after.push_str(spelling);
                    }
                }
                _ => return None,
            }
        }

        let text = before.trim();
        let words: Vec<_> = text.split_whitespace().collect();
        match words.as_slice() {
            ["motion", name]
                if crate::is_name(name) && parameter_lists <= 1 && after.trim().is_empty() =>
            {
                Some((*name).into())
            }
            _ => None,
        }
    }

    pub fn parameters(&self) -> impl Iterator<Item = Parameter> {
        self.header_node()
            .and_then(|header| header.child::<Parameters>())
            .into_iter()
            .flat_map(|list| list.children::<Parameter>().collect::<Vec<_>>())
    }

    pub fn layers(&self) -> impl Iterator<Item = Layer> {
        self.children()
    }

    pub fn states(&self) -> impl Iterator<Item = State> {
        self.children()
    }

    /// All animation blocks, including enter and leave declarations.
    pub fn transitions(&self) -> impl Iterator<Item = Transition> {
        self.children()
    }

    pub fn enters(&self) -> impl Iterator<Item = Transition> {
        self.transitions()
            .filter(|transition| keyword(transition.syntax(), "enter"))
    }

    pub fn leaves(&self) -> impl Iterator<Item = Transition> {
        self.transitions()
            .filter(|transition| keyword(transition.syntax(), "leave"))
    }

    pub fn events(&self) -> impl Iterator<Item = Event> {
        self.children()
    }
}

impl Event {
    pub fn name(&self) -> Option<String> {
        self.header().filter(|name| crate::is_name(name))
    }

    pub fn condition(&self) -> Option<Condition> {
        self.child()
    }
}

impl Layer {
    /// Enumerate declarations in source order, including those inside states.
    fn declarations(&self) -> impl Iterator<Item = SyntaxNode> {
        self.syntax().children().flat_map(|node| {
            if State::cast(node.clone()).is_some() {
                node.children().collect()
            } else {
                vec![node]
            }
        })
    }

    pub fn transitions(&self) -> impl Iterator<Item = Transition> {
        self.declarations().flat_map(|node| {
            if let Some(event) = OnBlock::cast(node.clone()) {
                event.transitions().collect::<Vec<_>>()
            } else {
                Transition::cast(node).into_iter().collect()
            }
        })
    }

    pub fn event_blocks(&self) -> impl Iterator<Item = OnBlock> {
        self.declarations().filter_map(OnBlock::cast)
    }

    pub fn states(&self) -> impl Iterator<Item = State> {
        self.children()
    }

    pub fn name(&self) -> Option<String> {
        self.header()?.split_whitespace().nth(1).map(str::to_owned)
    }

    pub fn condition(&self) -> Option<Condition> {
        self.header_node()?.child()
    }

    pub fn targets(&self) -> impl Iterator<Item = Target> {
        self.children()
    }
}

impl State {
    pub fn is_initial(&self) -> bool {
        self.header()
            .is_some_and(|header| header.split_whitespace().nth(2) == Some("initial"))
    }

    pub fn name(&self) -> Option<String> {
        self.header()?.split_whitespace().nth(1).map(str::to_owned)
    }

    pub fn condition(&self) -> Option<Condition> {
        self.header_node()?.child()
    }

    pub fn targets(&self) -> impl Iterator<Item = Target> {
        self.children()
    }
}

impl OnBlock {
    pub fn enclosing_state(&self) -> Option<State> {
        State::cast(self.syntax().parent()?)
    }

    pub fn event_expression(&self) -> Option<expression::Expr> {
        self.header_node()?.child::<Condition>()?.expression()
    }

    pub fn transitions(&self) -> impl Iterator<Item = Transition> {
        self.children()
    }
}

impl Property {
    pub fn is_attachment(&self) -> bool {
        self.syntax()
            .children_with_tokens()
            .any(|element| element.as_token().is_some_and(|token| token.text() == ":="))
    }

    pub fn attachment(&self) -> Option<expression::Expr> {
        self.is_attachment()
            .then(|| self.value_node()?.expression())
            .flatten()
    }
}

impl Transition {
    pub fn enclosing_state(&self) -> Option<State> {
        State::cast(self.syntax().parent()?).or_else(|| self.event_block()?.enclosing_state())
    }

    pub fn event_block(&self) -> Option<OnBlock> {
        OnBlock::cast(self.syntax().parent()?)
    }

    pub fn condition(&self) -> Option<Condition> {
        self.header_node()?.child()
    }

    pub fn targets(&self) -> impl Iterator<Item = Target> {
        self.children()
    }
}

#[derive(Debug, Clone)]
pub enum AnimationProperty {
    Shorthand(Property),
    Keyframes(PropertyBlock),
}

/// Animation declarations directly contained by a target or implicit-self scope.
pub fn animation_properties(node: &impl AstNode) -> impl Iterator<Item = AnimationProperty> {
    node.syntax().children().filter_map(|node| {
        Property::cast(node.clone())
            .map(AnimationProperty::Shorthand)
            .or_else(|| PropertyBlock::cast(node).map(AnimationProperty::Keyframes))
    })
}

impl Target {
    /// Individual target references and their exact UTF-8 source ranges.
    /// The header remains lossless, including separators and comments.
    pub fn references(&self) -> Vec<(String, crate::Range)> {
        self.header_node()
            .into_iter()
            .flat_map(|header| {
                header
                    .syntax()
                    .children_with_tokens()
                    .filter_map(|element| {
                        let token = element.into_token()?;
                        (token.kind() != Kind::Trivia && crate::is_name(token.text())).then(|| {
                            (
                                token.text().to_string(),
                                crate::Range {
                                    start: u32::from(token.text_range().start()) as usize,
                                    end: u32::from(token.text_range().end()) as usize,
                                },
                            )
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    /// Style/configuration declarations and explicit tracks in source order, including malformed items.
    pub fn animation_properties(&self) -> impl Iterator<Item = AnimationProperty> {
        animation_properties(self)
    }

    pub fn property_blocks(&self) -> impl Iterator<Item = PropertyBlock> {
        self.children()
    }
}

impl PropertyBlock {
    pub fn keyframes(&self) -> impl Iterator<Item = Keyframe> {
        self.children()
    }
}

impl Parameter {
    pub fn type_reference(&self) -> Option<TypeReference> {
        self.child()
    }
}

impl LetBinding {
    pub fn initializer(&self) -> Option<expression::Expr> {
        self.value_node()?.expression()
    }
}

impl Value {
    pub fn expression(&self) -> Option<expression::Expr> {
        self.child()
    }

    pub fn interpolations(&self) -> impl Iterator<Item = Interpolation> {
        self.children()
    }
}

impl Condition {
    pub fn expression(&self) -> Option<expression::Expr> {
        self.child()
    }
}

impl Decorator {
    pub fn expression_text(&self) -> String {
        self.text().strip_prefix('@').unwrap_or_default().to_owned()
    }

    pub fn expression_range(&self) -> crate::Range {
        let mut range = self.range();
        range.start += 1;
        range
    }
}

impl Interpolation {
    pub fn expression(&self) -> Option<expression::Expr> {
        self.child()
    }
}

#[derive(Debug, Clone)]
pub enum MotionItem {
    Layer(Layer),
    State(State),
    Transition(Transition),
    Invalid(Block),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionSelector {
    General,
    Enter,
    Leave,
    Directional { from: Vec<String>, to: String },
}

impl Motion {
    pub fn items(&self) -> impl Iterator<Item = MotionItem> {
        self.blocks().map(|block| {
            if let Some(layer) =
                Layer::cast(block.syntax().clone()).filter(|layer| layer.name().is_some())
            {
                MotionItem::Layer(layer)
            } else if let Some(state) =
                State::cast(block.syntax().clone()).filter(|state| state.name().is_some())
            {
                MotionItem::State(state)
            } else if let Some(transition) = Transition::cast(block.syntax().clone()) {
                MotionItem::Transition(transition)
            } else {
                MotionItem::Invalid(block)
            }
        })
    }
}

impl Transition {
    /// Header tokens exclude the nested guard expression.
    fn selector_tokens(&self) -> Vec<rowan::SyntaxToken<crate::Liva>> {
        self.header_node()
            .into_iter()
            .flat_map(|header| {
                header
                    .syntax()
                    .children_with_tokens()
                    .filter_map(|item| item.into_token())
                    .filter(|token| token.kind() != Kind::Trivia)
            })
            .collect()
    }

    /// Explicit state references and their UTF-8 byte ranges, excluding the wildcard.
    pub fn state_references(&self) -> impl Iterator<Item = (String, crate::Range)> {
        let mut tokens = self.selector_tokens();
        if self.condition().is_some() {
            tokens.pop();
        }

        tokens
            .into_iter()
            .skip(1)
            .filter(|token| crate::is_name(token.text()))
            .map(|token| {
                let range = token.text_range();

                (
                    token.text().into(),
                    crate::Range {
                        start: u32::from(range.start()) as usize,
                        end: u32::from(range.end()) as usize,
                    },
                )
            })
    }

    pub fn selector(&self) -> Option<TransitionSelector> {
        let tokens = self.selector_tokens();
        let mut words: Vec<_> = tokens.iter().map(|token| token.text()).collect();

        if let Some(condition) = self.condition()
            && (words.pop() != Some("when") || condition.semantic_text().is_empty())
        {
            return None;
        }

        match words.as_slice() {
            ["transition"] => Some(TransitionSelector::General),
            ["enter"] => Some(TransitionSelector::Enter),
            ["leave"] => Some(TransitionSelector::Leave),
            ["transition", sources @ .., "->", to] if crate::is_name(to) => {
                let from = match (self.enclosing_state(), sources) {
                    (Some(state), []) => vec![state.name()?],
                    (None, ["*"]) => vec!["*".into()],
                    (None, [first, rest @ ..]) if crate::is_name(first) => {
                        let mut names = vec![(*first).into()];

                        for pair in rest.chunks(2) {
                            let [",", name] = pair else { return None };
                            if !crate::is_name(name) {
                                return None;
                            }

                            names.push((*name).into());
                        }

                        names
                    }
                    _ => return None,
                };

                Some(TransitionSelector::Directional {
                    from,
                    to: (*to).into(),
                })
            }
            _ => None,
        }
    }
}

impl LayoutDeclaration {
    /// Raw fixed keywords before postfix timing, retaining malformed input for diagnostics.
    pub fn selection(&self) -> Option<String> {
        self.value_text()
    }

    /// Controller spelling is exposed for diagnostics; attachments are not valid selections.
    pub fn is_attachment(&self) -> bool {
        self.syntax()
            .children_with_tokens()
            .any(|element| element.as_token().is_some_and(|token| token.text() == ":="))
    }
}
