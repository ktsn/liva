import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Return the archive's compiler pin, or undefined for an unsupported manifest. */
export async function wasmBindgenVersion(target: string): Promise<string | undefined> {
  const manifest = await readFile(join(target, 'crates/liva_wasm/Cargo.toml'), 'utf8')

  return manifest.match(/^wasm-bindgen = "=([0-9.]+)"$/m)?.[1]
}
