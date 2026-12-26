# Vue block boundaries

Liva uses Vize 0.935.0 to find top-level blocks in original UTF-8 bytes.
The language server retains complete paired bodies before an incomplete
edit. Builds and writes need a single unambiguous inline body.

## Compatibility

Compared with `@vue/compiler-sfc` 3.5.48 on a template followed by custom blocks:

- Inline bodies, multiple bodies, comments hiding a block, external
  `src="x"`, Japanese text, emoji and CRLF agreed after converting Vue's
  UTF-16 offsets to bytes. Multiple and external blocks cannot be edited.
- Vue drops empty, whitespace-only and self-closing custom blocks without
  a source. Vize reports all three. Paired empty bodies have a real insertion
  point. Self-closing tags and even empty `src` attributes preclude writes.
- Vue reports an error and a placeholder for an unclosed block. Vize stops
  at that opening tag, retaining previous complete blocks.
- With `<template>{{ unfinished</template>` before a block, Vize's splitter
  can recover the block where Vue reports a missing interpolation end.
  Strict extraction uses Vize's native container parser, which reports
  uncertain interpolation boundaries. This can also reject literal
  unclosed `{{` inside `v-pre`. Full Vue validation remains with Vue.
- The compatibility splitter can skip a closing script tag after a JS
  line comment or miss a form feed before the closing `>`. The native
  container parser matches Vue's raw block boundaries in both cases.
- Vue can end a raw body at `</liva x>` while Vize continues into a
  subsequent block. Strict extraction rejects this ambiguous range.
  Vize can also reject slashes in unquoted attribute values such as
  `<docs src=./foo.md>`. Quote those paths to keep the boundary unambiguous.
  Before writing, consumers must check that Vue agrees on the body range.

## Release Wasm measurement

On Apple Silicon with Node 26.15.1 and wasm-bindgen CLI 0.2.131, compare
`9ed7a0e4` with the same compiler plus a Wasm export returning the JSON
result of `liva_sfc::inline` (errors mapped to messages). Both used
`cargo build --release -p liva_wasm --target wasm32-unknown-unknown` and
`wasm-bindgen --target nodejs`.

| Measurement              | Existing compiler | With strict extraction |
| ------------------------ | ----------------: | ---------------------: |
| Wasm bytes               |         1,092,537 |              1,151,300 |
| Node gzip bytes          |           301,325 |                320,356 |
| Wasm glue load (ms)      |              1.79 |                   1.57 |
| Toggle.vue analysis (µs) |             18.71 |                   2.77 |

Load is the median time inside 21 fresh processes to require the Node glue.
Analysis is the median of 11 batches of 500 calls after 200 warmups on
`playground/src/components/Toggle.vue`, appending a unique HTML comment
per call to bypass caching. Vue parses a descriptor with source maps off.
The Wasm path includes JSON decoding and only extracts boundaries. These
timings exclude compilation of motions and Presence analysis.
