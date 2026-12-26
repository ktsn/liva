# @liva-ui/compiler

Experimental Node.js API for Liva. The package includes the Rust compiler
as WebAssembly. No local Rust installation is needed.

```ts
import { check, compile } from '@liva-ui/compiler'

const result = compile('motion fade { layer base { opacity: 1 } }')
const diagnostics = check('<template/><liva>motion fade {}</liva>', 'vue')
```

`compile(source, development = false)` takes a standalone Liva body and
returns definitions and diagnostics. Development mode adds editor mappings.
`check(source, kind = 'liv')` accepts `liv` or `vue` and returns diagnostics
or `null` for an unrelated Vue file. Ranges use half-open UTF-8 byte offsets
in the original input. The `/internal` entry is reserved for the Vite plugin.
