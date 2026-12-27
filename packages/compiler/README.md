# @liva-ui/compiler

Experimental Node.js API for Liva. The package includes the Rust compiler
as WebAssembly. No local Rust installation is needed.

```ts
import { check, compile, format } from '@liva-ui/compiler'

const result = compile('motion fade { layer base { opacity: 1 } }')
const diagnostics = check('<template/><liva>motion fade {}</liva>', 'vue')
const formatted = format('motion fade{layer base{opacity:1}}')
```

`compile(source, development = false)` takes a standalone Liva body and
returns definitions and diagnostics. Development mode adds editor mappings.
`check(source, kind = 'liv')` accepts `liv` or `vue` and returns diagnostics
or `null` for an unrelated Vue file. Ranges use half-open UTF-8 byte offsets
in the original input. Vue checks include static Presence ownership.

`format(source, kind = 'liv')` returns a status and source, or `null` for
unrelated components. Only `formatted` can change the text. An `invalid`
result includes diagnostics. An `unsupported` result explains why the
formatter skipped the file. Decorators, mixed line endings and some comment
placements are currently unsupported. The API performs no file writes.


For build integrations, import `compileSfc` from the same package root. It
returns a source snapshot with block-relative diagnostics. Use
`diagnosticLocation` to map them to the original Vue component.
