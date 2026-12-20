# Package exports

Declare workspace dependencies in the consuming package and import them through
the public entry points in the dependency's `package.json` `exports`.

Keep bundled assets in the output of the package that builds them. Expose each
shared asset through that package's `exports` and resolve its exported specifier
from the consumer. This keeps build artifacts in one package and lets the owner
change its output paths without updating consumers.

For example, `@liva-ui/editor` builds the workspace stylesheet and exports it as
`@liva-ui/editor/workspace.css`. The Vite plugin resolves that specifier with
`import.meta.resolve` when loading the editor workspace.
