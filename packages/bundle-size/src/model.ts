import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { number, object, text } from './data.ts'
import { featureFixtures } from './fixtures.ts'
import {
  measured,
  type BundleSize,
  type Bytes,
  type CommonResult,
  type Comparison,
  type Context,
  type MeasuredSide,
  type Measurement,
  type Metadata,
  type Provenance,
  type SideResult,
  type Specification,
} from './types.ts'

export const settings = Object.freeze({
  version: 1,
  node: readFileSync(new URL('../../../.node-version', import.meta.url), 'utf8').trim(),
  format: 'es',
  target: 'es2023',
  minifier: 'oxc',
  sourcemap: false,
  gzipLevel: 9,
  brotliQuality: 11,
  external: Object.freeze(['vue']),
})
export const marker = '<!-- liva-bundle-size:v1 -->'
const sizeColumns = ['minified', 'gzip', 'brotli'] as const
export const sideNames = ['base', 'head'] as const
const sha = /^[a-f0-9]{40}$/
const hash = /^[a-f0-9]{64}$/
const safe = /^[A-Za-z0-9@._+/-]{1,200}$/
const matchesString = (value: unknown, pattern: RegExp) =>
  typeof value === 'string' && pattern.test(value)
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000

function keys(value: unknown, names: string[]): Record<string, unknown> {
  const record = object(value)

  assert.deepEqual(
    Object.keys(record).toSorted((a, b) => a.localeCompare(b)),
    names.toSorted((a, b) => a.localeCompare(b)),
    'Unexpected schema fields',
  )

  return record
}

function decodeBuildSize(result: Record<string, unknown>): BundleSize {
  const bytes = keys(result.bytes, [...sizeColumns, 'definitions'])
  assert(matchesString(result.bundle, hash))

  return {
    bundle: text(result.bundle),
    bytes: {
      minified: positiveBytes(bytes.minified),
      gzip: positiveBytes(bytes.gzip),
      brotli: positiveBytes(bytes.brotli),
      definitions: positiveBytes(bytes.definitions),
    },
  }
}

// The Node pin comes from the specification and dependencies have dynamic keys.
const metadataPatterns = {
  rustc: /^rustc [A-Za-z0-9 .()+-]{1,150}$/,
  wasmBindgen: safe,
  packageManager: safe,
  zlib: safe,
  brotli: safe,
  vite: safe,
  rolldown: safe,
  oxc: safe,
  lockfile: hash,
  cargoLockfile: hash,
  wasm: hash,
} satisfies Record<Exclude<keyof Metadata, 'node' | 'dependencies'>, RegExp>

function decodeMeasurement(result: Record<string, unknown>, node: string): Measurement {
  const metadata = keys(result.metadata, ['node', ...Object.keys(metadataPatterns), 'dependencies'])

  assert.equal(metadata.node, node)

  for (const [name, pattern] of Object.entries(metadataPatterns)) {
    assert(matchesString(metadata[name], pattern))
  }

  const dependencies = object(metadata.dependencies)
  assert(Object.keys(dependencies).length > 0 && Object.keys(dependencies).length <= 100)

  const decodedDependencies = Object.fromEntries(
    Object.entries(dependencies).map(([name, version]): [string, string] => {
      assert(safe.test(name) && matchesString(version, safe))

      return [name, text(version)]
    }),
  )

  assert(matchesString(result.sha, sha))

  const decodedMetadata: Metadata = {
    node: text(metadata.node),
    rustc: text(metadata.rustc),
    wasmBindgen: text(metadata.wasmBindgen),
    packageManager: text(metadata.packageManager),
    zlib: text(metadata.zlib),
    brotli: text(metadata.brotli),
    vite: text(metadata.vite),
    rolldown: text(metadata.rolldown),
    oxc: text(metadata.oxc),
    dependencies: decodedDependencies,
    lockfile: text(metadata.lockfile),
    cargoLockfile: text(metadata.cargoLockfile),
    wasm: text(metadata.wasm),
  }

  return {
    ...decodeBuildSize(result),
    sha: text(result.sha),
    metadata: decodedMetadata,
  }
}

const measurementFields = ['sha', 'bytes', 'bundle', 'metadata']

/** Decode the single-build format used by historical artifacts. */
export function validateMeasurement(value: unknown): Measurement {
  return decodeMeasurement(keys(value, measurementFields), settings.node)
}

/** Decode the current worker format and reject missing or unknown feature measurements. */
export function validateFeatureMeasurement(value: unknown, node = settings.node): MeasuredSide {
  const result = keys(value, [...measurementFields, 'features'])
  const features = keys(result.features, Object.keys(featureFixtures))

  return {
    ...decodeMeasurement(result, node),
    features: Object.fromEntries(
      Object.entries(features).map(([name, feature]) => [
        name,
        decodeBuildSize(keys(feature, ['bytes', 'bundle'])),
      ]),
    ),
  }
}

function positiveBytes(value: unknown): number {
  assert(integer(value))

  return value
}

function decodeSide(value: unknown, schema: 1 | 2, node: string): SideResult {
  const result = object(value)

  assert(matchesString(result.sha, sha))

  if ('error' in result) {
    keys(result, ['sha', 'error'])
    assert(typeof result.error === 'string' && result.error.length <= 2000)

    return { sha: text(result.sha), error: result.error }
  }

  return schema === 2
    ? validateFeatureMeasurement(result, node)
    : decodeMeasurement(keys(result, measurementFields), node)
}

/** Validate every artifact field before it reaches a privileged formatter or API call. */
export function validateResult(value: unknown): Comparison {
  const result = keys(value, ['schema', 'status', 'specification', 'context', 'base', 'head'])

  assert(result.schema === 1 || result.schema === 2)
  assert(result.status === 'success' || result.status === 'failure')

  const spec = keys(result.specification, [...Object.keys(settings), 'fixture', 'harness'])

  const { node, ...buildSettings } = settings

  // Accept artifacts from runs started before the Node pin changed.
  assert(spec.node === node || spec.node === '26.13.1')

  for (const [name, expected] of Object.entries(buildSettings)) {
    assert.deepEqual(spec[name], expected)
  }

  assert(matchesString(spec.fixture, hash) && matchesString(spec.harness, hash))

  const specification: Specification = {
    ...settings,
    node: spec.node,
    fixture: text(spec.fixture),
    harness: text(spec.harness),
  }
  let context: Context | null = null

  if (result.context !== null) {
    const raw = keys(result.context, [
      'repository',
      'pr',
      'baseBranch',
      'headRepository',
      'headBranch',
      'run',
      'attempt',
    ])

    for (const name of ['repository', 'baseBranch', 'headRepository', 'headBranch']) {
      const field = text(raw[name])

      assert(
        field.length > 0 &&
          field.length <= 250 &&
          Array.from(field).every(
            (character) => character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127,
          ),
      )
    }

    context = {
      repository: text(raw.repository),
      pr: number(raw.pr),
      baseBranch: text(raw.baseBranch),
      headRepository: text(raw.headRepository),
      headBranch: text(raw.headBranch),
      run: number(raw.run),
      attempt: number(raw.attempt),
    }
  }

  const base = decodeSide(result.base, result.schema, specification.node)
  const head = decodeSide(result.head, result.schema, specification.node)
  const common: CommonResult = {
    schema: result.schema,
    specification,
    context,
  }

  if (measured(base) && measured(head)) {
    assert.equal(result.status, 'success')

    return { ...common, status: 'success', base, head }
  }

  assert.equal(result.status, 'failure')

  return { ...common, status: 'failure', base, head }
}

export function difference(base: number, head: number) {
  return { bytes: head - base, percent: base === 0 ? null : ((head - base) / base) * 100 }
}

const kilobytes = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

function sizeRow(label: string, base: Bytes, head: Bytes): string {
  const cells = sizeColumns.map((key) => {
    const baseKB = kilobytes.format(base[key] / 1_000)
    const headKB = kilobytes.format(head[key] / 1_000)
    const { percent } = difference(base[key], head[key])
    const change = percent === null ? 'n/a' : `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`

    return `${baseKB} / ${headKB} KB (${change})`
  })

  return `| ${label} | ${cells.join(' | ')} |`
}

export function formatComment(result: Comparison | null, provenance: Provenance) {
  const logs = `https://github.com/${provenance.repository}/actions/runs/${provenance.run}/attempts/${provenance.attempt}`
  const lines = [
    marker,
    `<!-- run:${provenance.run} attempt:${provenance.attempt} -->`,
    '### Production bundle size',
    '',
  ]

  if (result?.status === 'success') {
    lines.push(
      'Each cell shows base / PR size in KB and percentage change.',
      '',
      '| Feature | Minified | gzip | brotli |',
      '| --- | ---: | ---: | ---: |',
      sizeRow('Core', result.base.bytes, result.head.bytes),
    )

    if (result.base.features && result.head.features) {
      for (const [name, { label }] of Object.entries(featureFixtures)) {
        lines.push(
          sizeRow(label, result.base.features[name].bytes, result.head.features[name].bytes),
        )
      }
    }
  } else {
    const failures = result
      ? sideNames
          .filter((side) => !measured(result[side]))
          .map((side) => `${side} \`${result[side].sha}\``)
          .join(', ')
      : 'setup or artifact publication'

    lines.push(
      `**Measurement failed:** ${failures}. See the workflow logs. Earlier size results are superseded.`,
    )
  }

  lines.push(
    '',
    `Base: \`${result?.base.sha || provenance.baseSha}\` · PR: \`${provenance.headSha}\``,
    `[Workflow logs](${logs})`,
  )

  if (result) {
    const details = {
      specification: result.specification,
      base: measured(result.base) ? result.base.metadata : undefined,
      head: measured(result.head) ? result.head.metadata : undefined,
    }

    lines.push(
      '',
      '<details><summary>Measurement conditions</summary>',
      '',
      '```json',
      JSON.stringify(details, null, 2),
      '```',
      '',
      '</details>',
    )
  }

  return lines.join('\n')
}
