use liva_syntax::{
    ast::{
        AstNode, HasHeader, HasItems, HasValue, Motion, MotionItem, Property, PropertyBlock, State,
        Target, Transition, TransitionSelector, expression::Expr,
    },
    parse,
};

#[test]
fn structural_views_expose_parameters_bindings_states_and_transition_tracks() {
    let source = r#"motion demo( /* 😀 */ progress: number,
 enabled: boolean, label: string) {
  let doubled = progress * 2
  state idle { body { opacity: ${doubled} } }
  state active when progress > 0 { body { opacity: 1 } }
  transition idle -> active {
    body {
      opacity ~> {
        @tween(duration: 100)
        0%: 0 @ linear
        100%: 1
      }
    }
  }
}"#;
    let parsed = parse(source);
    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    let motion = parsed.root.motions().next().unwrap();
    let parameter = motion.parameters().next().unwrap();
    let binding = motion.bindings().next().unwrap();

    assert_eq!(motion.name().as_deref(), Some("demo"));
    assert_eq!(
        motion
            .parameters()
            .map(|parameter| (
                parameter.header().unwrap(),
                parameter.type_reference().unwrap().semantic_text()
            ))
            .collect::<Vec<_>>(),
        [
            ("progress".into(), "number".into()),
            ("enabled".into(), "boolean".into()),
            ("label".into(), "string".into()),
        ]
    );
    assert_eq!(parameter.header().as_deref(), Some("progress"));
    assert_eq!(parameter.type_reference().unwrap().text().trim(), "number");
    assert_eq!(binding.header().as_deref(), Some("doubled"));
    assert_eq!(
        binding.initializer().unwrap().operator().as_deref(),
        Some("*")
    );

    let states: Vec<_> = motion.states().collect();
    assert_eq!(states.len(), 2);
    assert_eq!(states[0].name().as_deref(), Some("idle"));
    assert!(states[0].condition().is_none());
    let condition = states[1].condition().unwrap().expression().unwrap();
    assert_eq!(condition.operator().as_deref(), Some(">"));

    let target = states[0].targets().next().unwrap();
    let property = target.properties().next().unwrap();
    let interpolation = property
        .value_node()
        .unwrap()
        .interpolations()
        .next()
        .unwrap();
    assert_eq!(target.header().as_deref(), Some("body"));
    assert_eq!(property.header().as_deref(), Some("opacity"));
    assert_eq!(interpolation.expression().unwrap().text(), "doubled");

    let transition = motion.transitions().next().unwrap();
    assert_eq!(
        transition.selector(),
        Some(TransitionSelector::Directional {
            from: vec!["idle".into()],
            to: "active".into()
        })
    );
    let track = transition
        .targets()
        .next()
        .unwrap()
        .property_blocks()
        .next()
        .unwrap();
    let frame = track.keyframes().next().unwrap();
    assert_eq!(track.header().as_deref(), Some("opacity"));
    assert_eq!(frame.header().as_deref(), Some("0%"));
    assert_eq!(frame.value_text().as_deref(), Some("0"));
    assert!(frame.text().contains("@ linear"));
    assert_eq!(
        track
            .properties()
            .map(|property| property.header().unwrap())
            .collect::<Vec<_>>(),
        ["0%", "100%"]
    );

    assert_range(source, &motion);
    assert_range(source, &parameter);
    assert_range(source, &binding);
    assert_range(source, &condition);
    assert_range(source, &target);
    assert_range(source, &property);
    assert_range(source, &interpolation);
    assert_range(source, &transition);
    assert_range(source, &track);
    assert_range(source, &frame);
}

fn assert_range(source: &str, node: &impl AstNode) {
    let range = node.range();
    assert_eq!(&source[range.start..range.end], node.text());
    assert_eq!(
        node.syntax().ancestors().last().unwrap().text().to_string(),
        source
    );
}

#[test]
fn casts_distinguish_structural_roles_without_discarding_invalid_items() {
    let parsed = parse(
        "motion demo { state idle { state { opacity: 1 } } unknown {} transition broken {} }",
    );
    let motion = parsed.root.motions().next().unwrap();
    let target = motion.states().next().unwrap().targets().next().unwrap();

    assert!(Target::cast(target.syntax().clone()).is_some());
    assert!(State::cast(target.syntax().clone()).is_none());
    assert!(Motion::cast(target.syntax().clone()).is_none());
    assert!(Property::cast(target.syntax().clone()).is_none());
    assert!(Expr::cast(target.syntax().clone()).is_none());
    assert!(Transition::cast(motion.syntax().clone()).is_none());

    let items: Vec<_> = motion.items().collect();
    assert!(matches!(&items[0], MotionItem::State(_)));
    assert!(
        matches!(&items[1], MotionItem::Invalid(block) if block.header().as_deref() == Some("unknown"))
    );
    assert!(
        matches!(&items[2], MotionItem::Transition(transition) if transition.selector().is_none())
    );
}

#[test]
fn motion_accessors_expose_lifecycle_tracks_and_event_expressions() {
    let source = r#"// 日本語
motion panel(enabled: boolean) {
  event shown when enabled
  state idle { body { opacity: 1 } }
  enter { body { opacity ~> { @tween(duration: 100); 0%: 0 } } }
  transition { @tween(duration: 200) }
  leave { body { opacity ~> { @tween(duration: 150); 100%: 0 } } }
  event hidden when !enabled
}
motion other { state idle {} }
"#;
    let parsed = parse(source);
    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);
    let mut motions = parsed.root.motions();
    let motion = motions.next().unwrap();

    for (animations, selector, offset) in [
        (
            motion.enters().collect::<Vec<_>>(),
            TransitionSelector::Enter,
            "0%",
        ),
        (
            motion.leaves().collect::<Vec<_>>(),
            TransitionSelector::Leave,
            "100%",
        ),
    ] {
        assert_eq!(animations.len(), 1);
        let animation = &animations[0];
        assert_eq!(animation.selector(), Some(selector));
        let target = animation.targets().next().unwrap();
        let property = target.property_blocks().next().unwrap();
        let frame = property.keyframes().next().unwrap();

        assert_eq!(target.header().as_deref(), Some("body"));
        assert_eq!(property.header().as_deref(), Some("opacity"));
        assert_eq!(frame.header().as_deref(), Some(offset));
        assert_range(source, animation);
        assert_range(source, &frame);
    }

    let events = motion.events().collect::<Vec<_>>();
    assert_eq!(events.len(), 2);

    for (event, name, expression) in [
        (&events[0], "shown", "enabled"),
        (&events[1], "hidden", "!enabled"),
    ] {
        let condition = event.condition().unwrap();
        let expression_node = condition.expression().unwrap();

        assert_eq!(event.name().as_deref(), Some(name));
        assert_eq!(expression_node.semantic_text(), expression);
        assert_range(source, event);
        assert_range(source, &condition);
        assert_range(source, &expression_node);
    }

    assert_eq!(motion.transitions().count(), 3);
    let other = motions.next().unwrap();
    assert_eq!(other.enters().count(), 0);
    assert_eq!(other.leaves().count(), 0);
    assert_eq!(other.events().count(), 0);
}

#[test]
fn lifecycle_accessors_retain_duplicate_and_malformed_declarations() {
    let source = "motion panel {
  enter invalid extra {}
  enter {}
  leave invalid extra {}
  leave {}
  event missing
  event when true
  event valid when true
  state idle {}
}";
    let parsed = parse(source);
    assert!(!parsed.diagnostics.is_empty());
    assert_eq!(parsed.root.text(), source);
    let motion = parsed.root.motions().next().unwrap();

    for animations in [
        motion.enters().collect::<Vec<_>>(),
        motion.leaves().collect::<Vec<_>>(),
    ] {
        assert_eq!(animations.len(), 2);
        assert!(animations[0].selector().is_none());
        assert!(animations[1].selector().is_some());

        for animation in animations {
            assert_range(source, &animation);
        }
    }

    let events = motion.events().collect::<Vec<_>>();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0].name().as_deref(), Some("missing"));
    assert!(events[0].condition().is_none());
    assert!(events[1].name().is_none());
    assert!(events[1].condition().unwrap().expression().is_some());
    assert_eq!(events[2].name().as_deref(), Some("valid"));

    for event in events {
        assert_range(source, &event);
    }

    assert_eq!(motion.states().count(), 1);
}

#[test]
fn controller_attachments_and_event_blocks_preserve_typed_ranges_and_source_order() {
    let source = "motion demo { let pointer = drag(target: self); layer position { translate := link(input: pointer.offset); state closed initial {} state open {} on pointer.release { transition closed -> open when true } } }";
    let parsed = parse(source);

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);
    let layer = parsed
        .root
        .motions()
        .next()
        .unwrap()
        .layers()
        .next()
        .unwrap();
    let property = layer.properties().next().unwrap();
    let attachment = property.attachment().unwrap();
    let event = layer.event_blocks().next().unwrap();
    let transition = layer.transitions().next().unwrap();

    assert_eq!(attachment.text(), "link(input: pointer.offset)");
    assert_eq!(
        &source[attachment.range().start..attachment.range().end],
        attachment.text()
    );
    assert_eq!(event.event_expression().unwrap().text(), "pointer.release");
    assert_eq!(transition.event_block().unwrap().range(), event.range());
    assert!(transition.condition().is_some());
}

#[test]
fn incomplete_controller_and_event_syntax_recovers_losslessly_at_every_boundary() {
    let complete = "// 😀\nmotion demo { let p = drag(target: self); layer position { width := link(input: p.offset.x); state a initial {} state b {} on p.release { transition a -> b when true } } }";

    for end in (0..=complete.len()).filter(|end| complete.is_char_boundary(*end)) {
        let source = &complete[..end];
        let parsed = parse(source);

        assert_eq!(parsed.root.text(), source);

        for diagnostic in parsed.diagnostics {
            assert!(diagnostic.range.start <= diagnostic.range.end);
            assert!(diagnostic.range.end <= source.len());
        }
    }
}

#[test]
fn event_headers_distinguish_named_targets_from_event_expressions() {
    let source = "motion demo { layer base { on { opacity: 1 } state idle initial { on { opacity: 0 } } on pointer.release { transition idle -> idle } } enter { on { opacity: 0 } } }";
    let parsed = parse(source);

    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
    assert_eq!(parsed.root.text(), source);

    let motion = parsed.root.motions().next().unwrap();
    let layer = motion.layers().next().unwrap();
    let event = layer.event_blocks().next().unwrap();

    assert_eq!(layer.event_blocks().count(), 1);
    assert_eq!(event.event_expression().unwrap().text(), "pointer.release");
    assert_eq!(
        layer.targets().next().unwrap().header().as_deref(),
        Some("on")
    );
    assert_eq!(
        layer
            .states()
            .next()
            .unwrap()
            .targets()
            .next()
            .unwrap()
            .header()
            .as_deref(),
        Some("on")
    );
    assert_eq!(
        motion
            .enters()
            .next()
            .unwrap()
            .targets()
            .next()
            .unwrap()
            .header()
            .as_deref(),
        Some("on")
    );
}

#[test]
fn incomplete_interpolation_keeps_transition_classification_and_child_scope() {
    let source = "motion m { layer b { state s { transition ${ /* -> */ { x {} } } } }";
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);

    let transition = parsed
        .root
        .syntax()
        .descendants()
        .find_map(Transition::cast)
        .unwrap();
    assert_eq!(transition.targets().next().unwrap().header().unwrap(), "x");

    let errors: Vec<_> = parsed
        .diagnostics
        .iter()
        .map(|d| (d.code.as_str(), &source[d.range.start..d.range.end]))
        .collect();
    assert_eq!(errors, [("syntax.name", "transition ${ /* -> */ ")]);
}

#[test]
fn dangling_track_marker_changes_the_enclosing_block_and_earlier_child_diagnostics() {
    let source = "motion m { layer l { state, b { y ~> {} bad header {} x ~> } } }";
    let parsed = parse(source);
    assert_eq!(parsed.root.text(), source);

    let layer = parsed
        .root
        .motions()
        .next()
        .unwrap()
        .layers()
        .next()
        .unwrap();
    let block = layer.blocks().next().unwrap();
    assert!(PropertyBlock::cast(block.syntax().clone()).is_some());
    assert!(layer.targets().next().is_none());

    let errors: Vec<_> = parsed
        .diagnostics
        .iter()
        .map(|d| (d.code.as_str(), &source[d.range.start..d.range.end]))
        .collect();
    assert_eq!(
        errors,
        [
            ("syntax.expected", "}"),
            ("syntax.name", "state, b "),
            ("syntax.name", "y "),
            ("syntax.name", "bad header "),
        ]
    );
    assert!(
        parsed
            .diagnostics
            .iter()
            .skip(1)
            .all(|d| d.message == "Invalid block header or identifier")
    );
}
