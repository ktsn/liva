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
  Strict extraction checks the template with Vize's Vue component parser
  before trusting that boundary. Full Vue validation remains with Vue.

## Release Wasm measurement

On Apple Silicon with Node 26.15.1 and wasm-bindgen CLI 0.2.131, compare
`9ed7a0e4` with the same compiler plus a Wasm export returning the JSON
result of `liva_sfc::inline` (errors mapped to messages). Both used
`cargo build --release -p liva_wasm --target wasm32-unknown-unknown` and
`wasm-bindgen --target nodejs`.

| Measurement              | Existing compiler | With strict extraction |
| ------------------------ | ----------------: | ---------------------: |
| Wasm bytes               |         1,092,537 |              1,361,312 |
| Node gzip bytes          |           301,325 |                400,416 |
| Wasm glue load (ms)      |              1.59 |                   1.89 |
| Toggle.vue analysis (µs) |             22.13 |                   3.51 |

Load is the median time inside 21 fresh processes to require the Node glue.
Analysis is the median of 11 batches of 500 calls after 200 warmups on
`playground/src/components/Toggle.vue`, appending a unique HTML comment
per call to bypass caching. Vue parses a descriptor with source maps off.
The Wasm path includes JSON decoding and only extracts boundaries. These
timings exclude compilation of motions and Presence analysis.
