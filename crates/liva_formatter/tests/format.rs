use liva_compiler::compile;
use liva_formatter::{Outcome, SkipReason, format};
use liva_syntax::{Kind, ast::AstNode, parse};

fn formatted(source: &str) -> String {
    match format(source) {
        Outcome::Formatted(text) => text,
        skipped => panic!("{source:?}: {skipped:?}"),
    }
}

fn syntax(source: &str, omit_separators: bool) -> Vec<(Kind, String)> {
    let parsed = parse(source);
    assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);

    parsed
        .root
        .syntax()
        .descendants_with_tokens()
        .filter(|element| {
            element.kind() != Kind::Trivia
                || element
                    .as_token()
                    .is_some_and(|t| !t.text().trim().is_empty())
        })
        .filter(|element| {
            !omit_separators
                || !element.as_token().is_some_and(|token| {
                    token.text() == ";"
                        && token.parent().is_some_and(|parent| {
                            matches!(parent.kind(), Kind::Document | Kind::Block)
                        })
                })
        })
        .map(|element| {
            (
                element.kind(),
                element
                    .as_token()
                    .map_or_else(String::new, |t| t.text().to_owned()),
            )
        })
        .collect()
}

fn check(source: &str, expected: &str) {
    let actual = formatted(source);
    assert_eq!(actual, expected);
    assert_eq!(formatted(&actual), actual);
    assert_eq!(syntax(&actual, false), syntax(source, true));

    let before = compile(source, false);
    let after = compile(&actual, false);
    assert_eq!(after.definitions, before.definitions);
    assert_eq!(after.diagnostics.len(), before.diagnostics.len());
    for (a, b) in after.diagnostics.iter().zip(&before.diagnostics) {
        assert_eq!(
            (&a.code, &a.severity, &a.message),
            (&b.code, &b.severity, &b.message)
        );
    }
}

#[test]
fn leaves_no_blank_lines_in_an_empty_document() {
    check(" \t\r\n\r\n", "");
}

#[test]
fn formats_empty_motion_lifecycle_blocks() {
    let source = "motion a{enter{ \n}leave{}layer base{opacity:1;}}";
    let expected = "motion a {
  enter {
  }

  leave {
  }

  layer base {
    opacity: 1
  }
}";

    assert!(compile(source, false).diagnostics.is_empty());

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn preserves_omitted_motion_lifecycle_blocks() {
    for phase in ["enter", "leave"] {
        let source = format!("motion a{{layer base{{}}{phase}{{}}}}");
        assert!(compile(&source, false).diagnostics.is_empty());

        check(
            &source,
            &format!("motion a {{\n  layer base {{\n  }}\n\n  {phase} {{\n  }}\n}}"),
        );
    }
}

#[test]
fn formats_empty_targets_in_motion_lifecycle_blocks() {
    let source =
        "motion a{enter{body{\n}badge{}}leave{body{}}layer base{body{opacity:1;}badge{opacity:1}}}";
    let expected = "motion a {
  enter {
    body {
    }

    badge {
    }
  }

  leave {
    body {
    }
  }

  layer base {
    body {
      opacity: 1
    }

    badge {
      opacity: 1
    }
  }
}";

    assert!(compile(source, false).diagnostics.is_empty());

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn skips_unsupported_motion_lifecycle_contents() {
    for phase in ["enter", "leave"] {
        for body in ["body{}badge{opacity:0}", "opacity:0", "opacity ~> {}"] {
            let source = format!("motion a{{layer base{{}}{phase}{{{body}}}}}");
            assert!(matches!(
                format(&source),
                Outcome::Skipped { source: original, reason: SkipReason::Unsupported(Kind::Block) }
                    if original == source
            ));
        }

        for body in ["\n// keep\n", "body{\n// keep\n}"] {
            let source = format!("motion a{{layer base{{}}{phase}{{{body}}}}}");
            assert!(matches!(
                format(&source),
                Outcome::Skipped { source: original, reason: SkipReason::Comment }
                    if original == source
            ));
        }
    }
}

#[test]
fn expands_adjacent_blocks_without_outer_blank_lines() {
    check(
        "\n\nmotion a{} motion b{layer first { }\n\n\nlayer second{opacity:1; scale :  2  }}\n\n",
        "motion a {\n}\n\nmotion b {\n  layer first {\n  }\n\n  layer second {\n    opacity: 1\n    scale: 2\n  }\n}\n",
    );
}

#[test]
fn separates_a_block_from_each_neighbor_but_not_consecutive_declarations() {
    check(
        "motion a{opacity:1;layer only{}scale:2; color:red;}",
        "motion a {\n  opacity: 1\n\n  layer only {\n  }\n\n  scale: 2\n  color: red\n}",
    );
}

#[test]
fn formats_layout_declarations_in_layer_and_state_targets() {
    let source = "motion a{layer base{icon{$layout :size  position;opacity:1;}\nstate idle initial{icon{$layout:none;}}}}";
    let expected = "motion a {
  layer base {
    icon {
      $layout: size  position
      opacity: 1
    }

    state idle initial {
      icon {
        $layout: none
      }
    }
  }
}";

    for newline in ["\n", "\r\n", "\r"] {
        let input = source.replace('\n', newline);
        assert!(compile(&input, false).diagnostics.is_empty());

        check(&input, &expected.replace('\n', newline));
    }
}

#[test]
fn formats_layout_declarations_directly_in_layers() {
    let source = "motion a{layer base{\n// 軸\n$layout :position  size;opacity:1;state idle initial{}}layer other{$layout:none}}";
    let expected = "motion a {
  layer base {
    // 軸
    $layout: position  size
    opacity: 1

    state idle initial {
    }
  }

  layer other {
    $layout: none
  }
}";

    assert!(compile(source, false).diagnostics.is_empty());

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn formats_layout_declarations_directly_in_layer_states() {
    let source = "motion a{layer base{state idle initial{\n$layout :position  size;opacity:1;}state active{$layout:none;}scale:1;}}";
    let expected = "motion a {
  layer base {
    state idle initial {
      $layout: position  size
      opacity: 1
    }

    state active {
      $layout: none
    }

    scale: 1
  }
}";

    assert!(compile(source, false).diagnostics.is_empty());

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    check(
        "motion a{layer b{state idle{$layout: size}}}",
        "motion a {\n  layer b {\n    state idle {\n      $layout: size\n    }\n  }\n}",
    );
}

#[test]
fn keeps_standalone_block_comments_with_declarations() {
    let source = "motion a{layer b{\n\t/* 色  */ \t\ncolor:red;state off initial{\n// first\n /* a // b */  \n\t// last\ntranslate:1px  2px}state on{}transition off -> on when true{\n/**/\ntranslate:0}}}";
    let expected = "motion a {
  layer b {
    /* 色  */ \t\n    color: red

    state off initial {
      // first
      /* a // b */  \n      // last
      translate: 1px  2px
    }

    state on {
    }

    transition off -> on when true {
      /**/
      translate: 0
    }
  }
}";

    for newline in ["\n", "\r\n", "\r"] {
        let input = source.replace('\n', newline);
        assert!(compile(&input, false).diagnostics.is_empty());
        check(&input, &expected.replace('\n', newline));
    }
}

#[test]
fn keeps_each_comment_group_with_its_layer_declaration() {
    let source = "motion a{layer b{\n// 色\n\t// second  \ncolor:red;\n// size\nscale:2;state idle initial{}\n// x\n// y\ntranslate:1px  2px}layer c{\n// alpha\nopacity:1}}\n";
    let expected = "motion a {
  layer b {
    // 色\n    // second  \n    color: red
    // size
    scale: 2

    state idle initial {
    }

    // x
    // y
    translate: 1px  2px
  }

  layer c {
    // alpha
    opacity: 1
  }
}
";

    assert!(compile(source, false).diagnostics.is_empty());

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{\n// alpha\nopacity:${missing}\n// size\nscale:2}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    // alpha\n    opacity: ${missing}\n    // size\n    scale: 2\n  }\n}",
    );
}

#[test]
fn indents_standalone_line_comments_with_their_layer_declaration() {
    let source = "motion a{layer base{state idle initial{}\n\t// 位置  ; }  \n//\n  // x and y\t\n translate:1px  2px;state on{}}}";
    let expected = "motion a {
  layer base {
    state idle initial {
    }

    // 位置  ; }  \n    //\n    // x and y\t\n    translate: 1px  2px

    state on {
    }
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    check(
        "motion a{layer b{opacity:1;\n// size\nscale:2;}}",
        "motion a {\n  layer b {\n    opacity: 1\n    // size\n    scale: 2\n  }\n}",
    );

    check(
        "motion a{layer b{\n// size\n\t// factor\nscale:2;opacity:1;}}\n",
        "motion a {\n  layer b {\n    // size\n    // factor\n    scale: 2\n    opacity: 1\n  }\n}\n",
    );
}

#[test]
fn keeps_comment_groups_with_their_general_transition_declarations() {
    let source = "motion a{layer b{transition{\n// 色\n\t// second  \ncolor:red;\n// value\n--value:fn(a;b)}scale:2}}";
    let expected = "motion a {
  layer b {
    transition {
      // 色\n      // second  \n      color: red
      // value
      --value: fn(a;b)
    }

    scale: 2
  }
}";

    assert!(
        compile(source, false)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "semantic.layer-transition")
    );

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn keeps_comment_groups_with_their_directional_transition_declarations() {
    let source = "motion a{layer b{state off initial{color:blue;translate:0}state on{}transition off -> on when true{\n// 色\n\t// second  \ncolor:red;\n// position\ntranslate:1px  2px;}scale:2}}\n";
    let expected = "motion a {
  layer b {
    state off initial {
      color: blue
      translate: 0
    }

    state on {
    }

    transition off -> on when true {
      // 色\n      // second  \n      color: red
      // position
      translate: 1px  2px
    }

    scale: 2
  }
}
";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{transition off -> on when true{\n// note\nopacity:1}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    transition off -> on when true {\n      // note\n      opacity: 1\n    }\n  }\n}",
    );
}

#[test]
fn keeps_comment_groups_with_their_layer_states() {
    let source = "motion a{layer b{scale:2;\n// 色\n\t// second  \nstate off initial{color:red;}\n// next\nstate on{}}}\n";
    let expected = "motion a {
  layer b {
    scale: 2

    // 色\n    // second  \n    state off initial {
      color: red
    }

    // next
    state on {
    }
  }
}
";

    for newline in ["\n", "\r\n", "\r"] {
        let input = source.replace('\n', newline);
        assert!(compile(&input, false).diagnostics.is_empty());
        check(&input, &expected.replace('\n', newline));
    }

    let unresolved = "motion a{layer b{\n// note\nstate on{opacity:${missing}}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    // note\n    state on {\n      opacity: ${missing}\n    }\n  }\n}",
    );
}

#[test]
fn keeps_comment_groups_with_their_state_declarations() {
    let source = "motion a{layer b{state off initial{\n// 色\n\t// second  \ncolor:red;\n// position\ntranslate:1px  2px}state on{\n// note\nopacity:1}scale:2}}\n";
    let expected = "motion a {
  layer b {
    state off initial {
      // 色\n      // second  \n      color: red
      // position
      translate: 1px  2px
    }

    state on {
      // note
      opacity: 1
    }

    scale: 2
  }
}
";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{state on{\n// note\nopacity:${missing}}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    state on {\n      // note\n      opacity: ${missing}\n    }\n  }\n}",
    );
}

#[test]
fn formats_layer_targets_without_indenting_following_siblings() {
    check(
        "motion a{layer b{icon{opacity:1}}}",
        "motion a {\n  layer b {\n    icon {\n      opacity: 1\n    }\n  }\n}",
    );

    let source = "motion a{layer base{scale:1;icon{opacity:1}label, badge{opacity:.5;translate:1px  2px;}\n// base\ncolor:red;}}";
    let expected = "motion a {
  layer base {
    scale: 1

    icon {
      opacity: 1
    }

    label, badge {
      opacity: .5
      translate: 1px  2px
    }

    // base
    color: red
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{icon{opacity:${missing}}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    icon {\n      opacity: ${missing}\n    }\n  }\n}",
    );
}

#[test]
fn formats_named_targets_in_layer_states() {
    let source = "motion a{layer b{state off initial{scale:1;icon{opacity:0}label, badge{opacity:.5;translate:1px  2px;}\n// base\ncolor:red;}state on{}}}";
    let expected = "motion a {
  layer b {
    state off initial {
      scale: 1

      icon {
        opacity: 0
      }

      label, badge {
        opacity: .5
        translate: 1px  2px
      }

      // base
      color: red
    }

    state on {
    }
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{state off initial{icon{opacity:${missing}}}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  layer b {\n    state off initial {\n      icon {\n        opacity: ${missing}\n      }\n    }\n  }\n}",
    );
}

#[test]
fn formats_layer_states_without_indenting_following_siblings() {
    let source = "motion a{layer base{state off initial{\n\n}state on{ opacity:.75;translate:1px  2px;}transition off -> on when true;transition on -> off when false;state other{}scale:1;}layer next{color:red}}";
    let expected = "motion a {
  layer base {
    state off initial {
    }

    state on {
      opacity: .75
      translate: 1px  2px
    }

    transition off -> on when true
    transition on -> off when false

    state other {
    }

    scale: 1
  }

  layer next {
    color: red
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    check(source, expected);
    check(
        "motion a{layer b{state idle initial{opacity:0;}}}\r\n",
        "motion a {\r\n  layer b {\r\n    state idle initial {\r\n      opacity: 0\r\n    }\r\n  }\r\n}\r\n",
    );
}

#[test]
fn formats_conditional_layer_states_without_changing_the_guard_or_diagnostics() {
    let source = "motion a(x: number){layer base{state off initial{}state on when x  >  0{opacity:.75;translate:1px  2px;}scale:1;}}";
    let expected = "motion a(x: number) {
  layer base {
    state off initial {
    }

    state on when x  >  0 {
      opacity: .75
      translate: 1px  2px
    }

    scale: 1
  }
}";

    assert!(
        compile(source, false)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "semantic.layer-state")
    );

    check(source, expected);
}

#[test]
fn formats_general_layer_transitions_without_changing_diagnostics() {
    let source = "motion a{layer base{opacity:0;transition{}transition{--value:fn(a;b);translate:1px  2px;}\n// keep\nscale:1;}}";
    let expected = "motion a {
  layer base {
    opacity: 0

    transition {
    }

    transition {
      --value: fn(a;b)
      translate: 1px  2px
    }

    // keep
    scale: 1
  }
}";

    assert!(
        compile(source, false)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "semantic.layer-transition")
    );

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn formats_unguarded_directional_layer_blocks_without_changing_diagnostics() {
    let source = "motion a{layer base{state off initial{}state on{}state other{}transition off, other -> on{--value:fn(a;b);opacity:.75;}transition * -> off{}\n// keep\nscale:1;}}";
    let expected = "motion a {
  layer base {
    state off initial {
    }

    state on {
    }

    state other {
    }

    transition off, other -> on {
      --value: fn(a;b)
      opacity: .75
    }

    transition * -> off {
    }

    // keep
    scale: 1
  }
}";

    assert!(
        compile(source, false)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "semantic.layer-transition")
    );

    check(source, expected);
}

#[test]
fn formats_targets_in_guarded_directional_transitions() {
    let source = "motion a(x: number){layer base{state off initial{icon{opacity:0;scale:1}label{opacity:0}opacity:0}state on{}\ntransition off -> on when x  >  0{icon{opacity:.75;scale:${x  +  1}  2;}label{}opacity:1;}transition on -> off when false;}}";
    let expected = "motion a(x: number) {
  layer base {
    state off initial {
      icon {
        opacity: 0
        scale: 1
      }

      label {
        opacity: 0
      }

      opacity: 0
    }

    state on {
    }

    transition off -> on when x  >  0 {
      icon {
        opacity: .75
        scale: ${x  +  1}  2
      }

      label {
      }

      opacity: 1
    }

    transition on -> off when false
  }
}";

    for newline in ["\n", "\r\n", "\r"] {
        let source = source.replace('\n', newline);
        let compiled = compile(&source, false);
        assert!(
            compiled.diagnostics.is_empty(),
            "{:?}",
            compiled.diagnostics
        );
        assert_eq!(compiled.definitions.len(), 1);

        check(&source, &expected.replace('\n', newline));
    }
}

#[test]
fn formats_guarded_layer_transition_blocks_between_siblings() {
    let source = "motion a(x: number){layer base{state off initial{opacity:0;scale:1}state on{}transition off -> on when x  >  0{ opacity:.75;scale:${x  +  1}  2;}transition on -> off when x < 0{ }transition * -> off when false;scale:1;}layer next{color:red}}";
    let expected = "motion a(x: number) {
  layer base {
    state off initial {
      opacity: 0
      scale: 1
    }

    state on {
    }

    transition off -> on when x  >  0 {
      opacity: .75
      scale: ${x  +  1}  2
    }

    transition on -> off when x < 0 {
    }

    transition * -> off when false

    scale: 1
  }

  layer next {
    color: red
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    check(source, expected);
}

#[test]
fn formats_empty_tracks_without_indenting_following_siblings() {
    let source = "motion a{layer base{state off initial{opacity:0;scale:1}state on{translate:0;rotate:0}transition off -> on when true{translate:1px  2px;opacity~>{}scale  ~>  {\n\n}rotate:0deg;}transition on -> off when false{opacity ~> {}}color:red;}layer next{scale:2;}}";
    let expected = "motion a {
  layer base {
    state off initial {
      opacity: 0
      scale: 1
    }

    state on {
      translate: 0
      rotate: 0
    }

    transition off -> on when true {
      translate: 1px  2px

      opacity ~> {
      }

      scale ~> {
      }

      rotate: 0deg
    }

    transition on -> off when false {
      opacity ~> {
      }
    }

    color: red
  }

  layer next {
    scale: 2
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    check(source, expected);
    check(
        &source.replace('\n', "\r\n"),
        &expected.replace('\n', "\r\n"),
    );
}

#[test]
fn formats_empty_layout_tracks_in_directional_transitions() {
    let source = "motion a{layer b{$layout:position;state idle initial{opacity:1;scale:1}state on{}transition idle -> on when true{opacity:0;$layout~>{\n}scale:2;}}}";
    let expected = "motion a {
  layer b {
    $layout: position

    state idle initial {
      opacity: 1
      scale: 1
    }

    state on {
    }

    transition idle -> on when true {
      opacity: 0

      $layout ~> {
      }

      scale: 2
    }
  }
}";

    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }

    let unresolved = "motion a{layer b{transition idle -> on when true{$layout ~> {}}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {
  layer b {
    transition idle -> on when true {
      $layout ~> {
      }
    }
  }
}",
    );
}

#[test]
fn bodyless_transitions_leave_following_items_at_their_original_depth() {
    let source = "motion slide(x: number){layer base{opacity:1;transition idle -> on when x  >  0  ;transition * -> idle;scale:2;--a:fn(a;b)}layer next{color:red}}";
    let expected = "motion slide(x: number) {
  layer base {
    opacity: 1

    transition idle -> on when x  >  0
    transition * -> idle

    scale: 2
    --a: fn(a;b)
  }

  layer next {
    color: red
  }
}";

    check(source, expected);
    check(
        "motion a{transition idle -> on;layer b{transition on -> idle}}\r\n",
        "motion a {\r\n  transition idle -> on\r\n\r\n  layer b {\r\n    transition on -> idle\r\n  }\r\n}\r\n",
    );
}

#[test]
fn collapses_blank_lines_in_transition_runs_and_at_parent_edges() {
    check(
        "\n\nmotion a{\n\ntransition a -> b\n\n\ntransition b -> c;layer base{\n\ntransition * -> a\n\n}transition c -> a\n\ntransition a -> c\n\n}\n\n",
        "motion a {
  transition a -> b
  transition b -> c

  layer base {
    transition * -> a
  }

  transition c -> a
  transition a -> c
}
",
    );
}

#[test]
fn a_guard_ends_the_header_before_keyword_named_properties() {
    check(
        "motion a{layer b{transition idle -> on when true;initial:1;transition on -> idle when false;when:2}}",
        "motion a {\n  layer b {\n    transition idle -> on when true\n\n    initial: 1\n\n    transition on -> idle when false\n\n    when: 2\n  }\n}",
    );
}

#[test]
fn keeps_css_and_expression_interiors_and_line_endings() {
    let source = r#"motion slide(x: number){layer base when x  >  0{translate:${x  +  2}px  0;--a:var(
  --fallback,  red);content:"😀 // /* */ ; }";background:url("https://example.com")}}
"#;
    let expected = r#"motion slide(x: number) {
  layer base when x  >  0 {
    translate: ${x  +  2}px  0
    --a: var(
  --fallback,  red)
    content: "😀 // /* */ ; }"
    background: url("https://example.com")
  }
}
"#;
    let compiled = compile(source, false);
    assert!(
        compiled.diagnostics.is_empty(),
        "{:?}",
        compiled.diagnostics
    );
    assert_eq!(compiled.definitions.len(), 1);

    for newline in ["\n", "\r\n", "\r"] {
        check(
            &source.replace('\n', newline),
            &expected.replace('\n', newline),
        );
    }
}

#[test]
fn skips_the_entire_document_with_a_reason() {
    for (source, reason) in [
        ("motion a{layer base{opacity:1}", "syntax"),
        ("motion a{} // note", "comment"),
        ("motion a{layer b{ // inline\nopacity:1}}", "comment"),
        ("motion a{layer b{\n/* note\n */\nopacity:1}}", "comment"),
        ("motion a{layer b{\r/* a\rb */\ropacity:1}}", "comment"),
        ("motion a{layer b{\n/* note\nopacity:1}}", "syntax"),
        (
            "motion a{layer b{scale:2; /* note */\nopacity:1}}",
            "comment",
        ),
        ("motion a{layer b{\n/* note */ opacity:1}}", "comment"),
        ("motion a{layer b{\n/* note */\n\nopacity:1}}", "comment"),
        ("motion a{layer b{\n// note\n\nopacity:1}}", "comment"),
        ("motion a{layer b{\n// a\n \n// b\nopacity:1}}", "comment"),
        ("motion a{layer b{\n// a\n// b\n\nopacity:1}}", "comment"),
        ("motion a{layer b{\n// a\n\n/* b */\nopacity:1}}", "comment"),
        ("motion a{layer b{\n// a\n// b\nopacity:1}}\r\n", "mixed"),
        (
            "motion a{layer b{\n// a\n// b\nopacity:1}layer c{\n// c\n\nscale:2}}",
            "comment",
        ),
        ("motion a{layer b{\n// a\n// b\nopacity:1}", "syntax"),
        ("motion a{layer b{\n// note\n;opacity:1}}", "comment"),
        ("motion a{layer b{\n// note\n\nstate on{}}}", "comment"),
        ("motion a{layer b{ // inline\nstate on{}}}", "comment"),
        ("motion a{layer b{state on{}\n// end\n}}", "comment"),
        ("motion a{layer b{\n// note\ntransition{}}}", "comment"),
        ("motion a{\n// note\nstate on{}}", "comment"),
        ("motion a{layer b{\n// note\n}}", "comment"),
        ("motion a{\n// note\nopacity:1}", "comment"),
        (
            "motion a{layer b{state on{\n// note\n\nopacity:1}}}",
            "comment",
        ),
        (
            "motion a{layer b{state on{opacity:1; // note\nscale:2}}}",
            "comment",
        ),
        (
            "motion a{layer b{state on{\n// note\nicon{opacity:1}}}}",
            "comment",
        ),
        (
            "motion a{layer b{transition off -> on when true{\n// note\n\nopacity:1}}}",
            "comment",
        ),
        (
            "motion a{layer b{transition off -> on{opacity:1; // note\nscale:2}}}",
            "comment",
        ),
        (
            "motion a{layer b{transition{\n// note\n\nopacity:1}}}",
            "comment",
        ),
        (
            "motion a{layer b{\n// a\nopacity:1; // b\nscale:2}}",
            "comment",
        ),
        (
            "motion a{layer b{\n// a\n\nopacity:1;\n// b\nscale:2}}",
            "comment",
        ),
        (
            "motion a{layer b{\n// a\nopacity:1;\n// b\nscale:2}}\r\n",
            "mixed",
        ),
        ("motion a{layer b{\n// note\nopacity:1}", "syntax"),
        ("motion a{layer base{color:/* note */red}}", "comment"),
        (
            r#"motion a{layer base{content:"${1 /* note */}"}}"#,
            "comment",
        ),
        ("motion a{\r\nlayer b{}\n}", "mixed"),
        ("motion a{} motion b{layer base{let x = 1}}", "unsupported"),
        ("motion a{let x = 1 /* keep */}", "comment"),
        ("motion a{let x = }", "syntax"),
        ("motion a{state off{}}", "unsupported"),
        (
            "motion a{layer b{opacity:1;state off when true{scale ~> {}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{state off{icon{opacity:0;scale ~> {}}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{state off{icon{\n// keep\nopacity:0}}}}",
            "comment",
        ),
        (
            "motion a{layer b{state off{transition -> on}}}",
            "unsupported",
        ),
        ("motion a{layer b{state off{/* keep */}}}", "comment"),
        ("motion a{layer b{state off initial{}}", "syntax"),
        ("motion a{layer b{transition{scale ~> {}}}}", "unsupported"),
        (
            "motion a{layer b{transition{opacity:1; // note\nscale:2}}}",
            "comment",
        ),
        ("motion a{layer b{enter{}}}", "unsupported"),
        ("motion a{layer b{leave{}}}", "unsupported"),
        ("motion a{transition idle -> on when true{}}", "syntax"),
        ("motion a{layer b{scale ~> {}}}", "unsupported"),
        ("motion a{layer b{state idle{scale ~> {}}}}", "unsupported"),
        (
            "motion a{layer b{transition idle -> on when true{$layout ~> {100%:size}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{$layout ~> { @instant }}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{$layout ~> {/* keep */}}}}",
            "comment",
        ),
        ("motion a{layer b{$layout ~> {}}}", "unsupported"),
        (
            "motion a{layer b{state idle{$layout ~> {}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{scale ~> {100%:1}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{scale ~> {/* keep */}}}}",
            "comment",
        ),
        (
            "motion a{layer b{transition idle -> on{icon{opacity:1}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{icon{opacity ~> {}}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{icon{$layout: size}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{icon{opacity := controller}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{icon{opacity:1 @instant}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{/* keep */}}}",
            "comment",
        ),
        (
            "motion a{layer b{transition idle -> on /* note */}}",
            "comment",
        ),
        (
            "motion a{layer b{transition idle -> on;when:1}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on;initial:1}}",
            "unsupported",
        ),
        ("motion a{layer b{icon{opacity ~> {}}}}", "unsupported"),
        (
            "motion a{layer b{icon{width := controller}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{icon{$layout: size @instant}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{icon{$layout := controller}}}",
            "unsupported",
        ),
        ("motion a{layer b{icon{opacity:1 @instant}}}", "unsupported"),
        ("motion a{layer b{icon{\n// keep\nopacity:1}}}", "comment"),
        ("motion a{layer b{opacity:1 @instant}}", "unsupported"),
        ("motion a{layer b{width := link(input: x)}}", "unsupported"),
        ("motion a{$layout: size}", "unsupported"),
        (
            "motion a{layer b{state idle{$layout := controller}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{state idle{$layout: size @instant}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{state idle{icon{$layout: size @instant}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{state idle{icon{$layout := controller}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{icon{$layout: size}}}}",
            "unsupported",
        ),
        (
            "motion a{layer b{transition idle -> on when true{$layout: size}}}",
            "unsupported",
        ),
        ("motion a{layer b{$layout: size @instant}}", "unsupported"),
        ("motion a{layer b{$layout := controller}}", "unsupported"),
        ("motion a{layer b{scale ~> {100%:1}}}", "unsupported"),
    ] {
        let Outcome::Skipped {
            source: original,
            reason: why,
        } = format(source)
        else {
            panic!("formatted {source}");
        };
        assert_eq!(original, source);

        let actual = match why {
            SkipReason::Syntax(diagnostics) => {
                assert!(!diagnostics.is_empty());
                "syntax"
            }
            SkipReason::Comment => "comment",
            SkipReason::MixedLineEndings => "mixed",
            SkipReason::Unsupported(_) => "unsupported",
        };
        assert_eq!(actual, reason, "{source}");
    }
}

#[test]
fn preserves_escaped_whitespace_at_the_end_of_a_css_value() {
    check(
        "motion a{layer b{--a:foo\\  ;opacity:1}}",
        "motion a {\n  layer b {\n    --a: foo\\ \n    opacity: 1\n  }\n}",
    );
}

#[test]
fn skips_values_that_split_an_escaped_crlf() {
    for source in [
        "motion a{layer b{--x:foo\\\r\nopacity:1}}",
        "motion a{layer b{--x:foo\\\r\n;opacity:1}}",
    ] {
        assert!(matches!(
            format(source),
            Outcome::Skipped { source: original, reason: SkipReason::Unsupported(Kind::Value) }
                if original == source
        ));
    }
}

#[test]
fn removes_only_item_separators_including_trailing_ones() {
    let source =
        "motion a{layer b{opacity:1;--x:fn(a;b) [c;d] e\\;;content:'x;y';};layer c{scale:2;}};\r\n";
    let expected = "motion a {\r\n  layer b {\r\n    opacity: 1\r\n    --x: fn(a;b) [c;d] e\\;\r\n    content: 'x;y'\r\n  }\r\n\r\n  layer c {\r\n    scale: 2\r\n  }\r\n}\r\n";

    assert_eq!(compile(source, false).definitions.len(), 1);
    check(source, expected);
}

#[test]
fn formats_motion_let_bindings_without_rewriting_expressions() {
    let source = "motion a(x: number){let  first=x  +  1  ;let second  =  (first *\n   2);layer base{opacity:${second};}}\n";
    let expected = "motion a(x: number) {
  let first = x  +  1
  let second = (first *
   2)

  layer base {
    opacity: ${second}
  }
}
";

    for newline in ["\n", "\r\n", "\r"] {
        let input = source.replace('\n', newline);
        assert_eq!(compile(&input, false).definitions.len(), 1);
        check(&input, &expected.replace('\n', newline));
    }

    let unresolved = "motion a{let x=missing;layer base{opacity:${x}}}";
    assert!(!compile(unresolved, false).diagnostics.is_empty());
    check(
        unresolved,
        "motion a {\n  let x = missing\n\n  layer base {\n    opacity: ${x}\n  }\n}",
    );
}
