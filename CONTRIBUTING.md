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
as the body. Release notes group `feat`, `fix`, and `perf` subjects by type, excluding
the dependency update scopes `deps` and `deps-dev`. Migration guidance is included
even for changes outside these groups.

For a breaking change, add `!` before the colon and include a single line
starting with `BREAKING CHANGE: ` in the description. Explain how to migrate
on that line. Preserve it when merging.

```text
feat(vue)!: rename the motion directive

BREAKING CHANGE: Replace v-motion with v-liva on each animated element.
```

## Development

Install Vite+ (`vp`), Node.js, pnpm and Rust. Versions are pinned in `.node-version`,
`package.json` and `rust-toolchain.toml`; rustup installs the required WASM target,
rustfmt and Clippy. Run from the repository root:

```sh
pnpm install --frozen-lockfile
cargo install wasm-bindgen-cli --version 0.2.131 --locked
sh scripts/build-wasm.sh
pnpm --dir playground dev --host 127.0.0.1
```

Open the URL printed in the terminal. Rebuild WASM after Rust compiler changes and
before dependent tests or builds. The `wasm-bindgen-cli` version must match
`crates/liva_wasm/Cargo.toml`. The Node.js artifact lives in
`packages/compiler/wasm` and is shared by Vite and the CLI.

The Playground dev server loads the Liva packages from their TypeScript sources
and watches the editor's Vue components and styles for HMR. Restart the dev
server after changing the Vite plugin or the runtime code it uses to compile
motions.

For distribution, `pnpm build:packages` runs `vp pack` in dependency order.
After building, try the CLI directly from the checkout without installing it
globally. Use a standalone input to exercise the formatter.

```sh
node packages/cli/dist/index.js check playground/src/components/Toggle.vue
printf 'motion fade{layer base{opacity:1}}' | node packages/cli/dist/index.js fmt -
```

Open the **Liva editor** URL printed by the dev server (`/__liva/`). Enter a
same-origin path in the address bar or bookmark a page such as
`/__liva/?url=/toggle`. The application runs inside the editor's iframe.
Select an instance to edit its timeline and preview changes. Reloading the
application discards unsaved edits.

**Save to source** updates the component's `<liva>` block and synchronizes shared
instances through HMR, which may reload Vue state. Saves retain original files in
`.liva-backups/`; avoid running source formatters concurrently. The editor requires
a local loopback development server and is excluded from production builds.

Build and preview the playground:

```sh
pnpm build
cd playground
vp preview --host 127.0.0.1
```

Run `pnpm run package` for a clean build and `pnpm run validate` to check the
archives in `artifacts/`. After installing Chromium, run `pnpm run consumer`
to install the archives through a temporary local Verdaccio registry. It
first installs the CLI in isolation, exercises its executable and both CI
commands, then tests a standalone Vue app. This check uses network access
for third-party dependencies.

Before reserving a release, the workflow compares the validated archives with
the exact npm versions from the previous release tag. It skips publication when
only the package versions and matching internal dependency pins changed. A new
public package counts as a change. If a previously published archive cannot be
retrieved or verified, the run fails. Manual dry runs still exercise Verdaccio
and never reserve a release.

## Verification

```sh
pnpm exec playwright install
sh scripts/verify.sh
```

On Linux, install browser system dependencies with
`pnpm exec playwright install --with-deps`. Ports 4179–4181 must be available.

After installing dependencies and wasm-bindgen as above, run `pnpm wasm`
then `pnpm build:packages` before running individual checks. This builds the
workspace CLI and its compiler. Rebuild after changing their sources.
CI builds both during `pnpm run package` and runs both read-only Liva checks
through `pnpm check`.

| Check                             | Command                                                          |
| --------------------------------- | ---------------------------------------------------------------- |
| Rust formatting                   | `cargo fmt --all --check`                                        |
| Rust lint                         | `cargo clippy --workspace --all-targets --locked -- -D warnings` |
| Rust tests                        | `cargo test --workspace --locked`                                |
| WASM serialization contract       | `node scripts/test-wasm.ts`                                      |
| Types, lint and formatting        | `pnpm check`                                                     |
| Liva diagnostics                  | `pnpm check:liva`                                                |
| Liva formatting (read-only)       | `pnpm fmt:liva:check`                                            |
| Unit and component tests          | `pnpm test`                                                      |
| Browser integration               | `pnpm exec playwright test`                                      |
| Production isolation and playback | `node scripts/test-production.ts`                                |

Run browser checks for interpolation, interruption and lifecycle changes; DOM mocks
cannot verify Web Animations behavior. Update `fixtures/` with serialization changes.
Use `pnpm typecheck`, `vp run lint` and `vp run fmt:check` for separate static checks,
or `vp run fmt` to format. Preserve `<liva>` block contents when formatting Vue files.
Use `pnpm fmt:liva` to rewrite standalone files and inline Liva bodies.
Keep the root Vize/Vite+ configuration wrapper for browser test initialization.

The Liva scripts select tracked and non-ignored untracked `.liv` and `.vue`
files. They exclude the Zed highlight fixture `scopes.liv` because it tests
intentionally invalid declarations. The CLI ignores Vue files without Liva.
All 38 original Liva inputs use decorators, let bindings or comments the
formatter cannot yet handle. Both formatting commands report and skip
entries in `scripts/liva-fmt-unsupported.txt` only while the compiler reports
them as unsupported. Diagnostics still cover them. New unsupported files fail
formatting. The installed CLI tests also use the formatted examples in
`fixtures/cli`.

Place browser compatibility tests alongside the implementation as
`*.cross-browser.test.ts`. The root test configuration runs these files in Chromium,
Firefox and WebKit; `*.browser.test.ts` runs in Chromium, and other `*.test.ts` files
run in Node. `pnpm test` runs all three groups in two stages: `test:coverage`
checks Node and Chromium with the required 100% V8 coverage, then
`test:compatibility` runs Firefox and WebKit without coverage. V8 coverage requires
Chromium, so a coverage-enabled run must select the Node/Chromium projects. Use
`pnpm run test:coverage` for that selection. `scripts/verify.sh` uses the same
complete `pnpm test` entry. CI runs the coverage stage in its checks job and the
Firefox/WebKit compatibility projects in their browser matrix jobs.

To run only the compatibility tests without whole-package coverage checks:

```sh
vp test --run --project 'cross-browser-*' --coverage.enabled=false
```

## Zed extension

Install [wasi-sdk](https://github.com/WebAssembly/wasi-sdk/releases), then build the
language server and bundled highlighting grammar from the repository root:

```sh
rustup target add wasm32-wasip2
cargo install --path crates/liva_lsp --locked
cargo install tree-sitter-cli --version 0.26.3 --locked --root target/tools
export PATH="$PWD/target/tools/bin:$PATH"
export WASI_SDK_PATH="/absolute/path/to/wasi-sdk"
pnpm --dir editors/zed build
```

Keep `~/.cargo/bin` on Zed's PATH. Uninstall any existing Liva extension, then link
the local build into Zed's extensions directory. On macOS:

```sh
mkdir -p "$HOME/Library/Application Support/Zed/extensions/installed"
ln -s "$PWD/editors/zed" "$HOME/Library/Application Support/Zed/extensions/installed/liva"
```

On Linux, use `${XDG_DATA_HOME:-$HOME/.local/share}/zed/extensions/installed`.
Use this link workflow because **Install Dev Extension** fetches grammar sources
from Git rather than building the bundled grammar. Keep the checkout at the linked
location and restart Zed after building. Reinstall the server after server changes.

For Vue highlighting, install Zed's Vue extension and use `<liva lang="liva">`.
Enable Liva alongside Vue's other language servers in Zed settings:

```json
{
  "languages": {
    "Vue.js": { "language_servers": ["liva", "..."] }
  }
}
```

In Vue files, the server analyzes complete top-level `<liva>` blocks returned
by Vize. An unfinished template expression can hide later blocks. If a
`</liva>` tag is missing, diagnostics and completions for that block resume
once Vize can identify it again. Earlier complete blocks remain available.

Check extension and grammar changes separately:

```sh
cargo check --manifest-path editors/zed/Cargo.toml
pnpm --dir editors/zed test:grammar
```

Rebuild after grammar changes; commit grammar sources and tests, excluding generated
parser sources and WASM artifacts.
