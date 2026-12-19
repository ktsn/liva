# Contributing to Liva

Use the [Angular-style commit convention](https://github.com/angular/angular/blob/main/contributing-docs/commit-message-guidelines.md)
for the first line of each commit message and for pull request titles.

```text
type(scope): summary
type: summary
```

- Choose a lowercase type that describes the change. Use `feat` for a new feature,
  `fix` for a bug fix, or one of `build`, `chore`, `ci`, `docs`, `perf`, `refactor`,
  `revert`, `style`, or `test`.
- Optionally name the affected area in parentheses using lowercase letters,
  digits, and hyphens.
- After the colon and a single space, write a short summary in the imperative
  mood. Start with a lowercase verb and omit the final period.

For example, `fix(runtime): preserve playback speed after a pause` and
`docs: explain how to run browser tests` both follow the convention.

Squash each pull request with its title as the commit subject and its description
as the body. Release notes use these subjects. For a breaking change, add `!`
before the colon and include a single line starting with `BREAKING CHANGE: ` in
the description. Explain how to migrate on that line. Preserve it when merging.

```text
feat(vue)!: rename the motion directive

BREAKING CHANGE: Replace v-motion with v-liva on each animated element.
```
