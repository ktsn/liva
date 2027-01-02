import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink, unlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EditorService } from './server.ts'
import type { EditorRequest } from '@liva-ui/editor/protocol'

vi.mock('node:fs/promises', { spy: true })

let root: string
let outside: string
let service: EditorService
let sourceId: string
let source: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'liva-editor-'))
  outside = await mkdtemp(join(tmpdir(), 'liva-outside-'))
  source = `<script setup>const label = '😀日本語'</script>\r\n<template><div>{{ label }}</div></template>\r\n<liva>\r\n${(await readFile(new URL('../../../../../fixtures/toggle.liv', import.meta.url), 'utf8')).replaceAll('\n', '\r\n')}</liva>\r\n`
  await writeFile(join(root, 'Toggle.vue'), source)
  service = new EditorService(root)
  sourceId = await service.register(join(root, 'Toggle.vue'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

async function request(action: 'preview' | 'commit', duration = '500'): Promise<EditorRequest> {
  const inspection = await service.request({ action: 'inspect', sourceId, definition: 'toggle' })
  return {
    action,
    sourceId,
    definition: 'toggle',
    baseHash: inspection.hash,
    instanceId: 'instance-1',
    sequence: 1,
    requestId: crypto.randomUUID(),
    edits: [
      {
        op: 'set',
        path: 'toggle/layer/toggle/timing',
        value: `tween(duration: ${duration}, easing: easeOut)`,
      },
    ],
  }
}

describe('guarded source transactions', () => {
  it('previews without writes and saves only intended UTF-8 bytes with recovery backup', async () => {
    const preview = await request('preview')
    const result = await service.request(preview)
    expect(result.definition.layers[0].timingExpression).toMatchObject({
      arguments: [
        { name: 'duration', value: { kind: 'number', value: 500 } },
        { name: 'easing', value: { kind: 'reference', path: ['easeOut'] } },
      ],
    })
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(source)
    expect(await readdir(root)).toEqual(['Toggle.vue'])

    const committed = await service.request({ ...preview, action: 'commit' })
    expect(committed.hash).not.toBe(preview.baseHash)
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(
      source.replace('duration: 350,', 'duration: 500,'),
    )
    expect(await readFile(join(root, '.liva-backups', `${preview.baseHash}.vue`), 'utf8')).toBe(
      source,
    )
  })

  it('rejects stale full-file hashes and invalid edits without changing source', async () => {
    const stale = await request('commit')
    const changed = source.replace('const label', 'const otherLabel')
    await writeFile(join(root, 'Toggle.vue'), changed)
    await expect(service.request(stale)).rejects.toMatchObject({ status: 409 })
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(changed)

    const invalid = await request('commit', "'invalid'")
    await expect(service.request(invalid)).rejects.toMatchObject({ status: 422 })
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(changed)
  })

  it('serializes concurrent commits and deduplicates request IDs', async () => {
    const first = await request('commit')
    const second = await request('commit', '600')
    const results = await Promise.allSettled([service.request(first), service.request(second)])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    const saved = await readFile(join(root, 'Toggle.vue'), 'utf8')
    const initial = results[0]

    if (initial.status !== 'fulfilled') {
      throw initial.reason
    }

    expect(await service.request(first)).toEqual(initial.value)
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(saved)
    await expect(service.request({ ...first, edits: second.edits })).rejects.toMatchObject({
      status: 409,
    })
  })

  it('runs the next queued save after a rejected commit', async () => {
    const invalid = await request('commit', "'invalid'")
    const valid = await request('commit')

    const failed = service.request(invalid)
    const queued = service.request(valid)

    await expect(failed).rejects.toMatchObject({ status: 422 })
    await queued

    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(
      source.replace('duration: 350,', 'duration: 500,'),
    )
  })

  it('allows the same commit to retry after a transient source conflict', async () => {
    const commit = await request('commit')
    const file = join(root, 'Toggle.vue')

    await writeFile(file, source.replace('const label', 'const otherLabel'))

    await expect(service.request(commit)).rejects.toMatchObject({ status: 409 })

    await writeFile(file, source)
    const saved = await service.request(commit)

    expect(saved.hash).not.toBe(commit.baseHash)
  })

  it('rejects unknown paths, outside-root sources, and symlink replacements', async () => {
    await writeFile(join(outside, 'Outside.vue'), source)
    await expect(service.register(join(outside, 'Outside.vue'))).rejects.toMatchObject({
      status: 403,
    })
    await symlink(join(outside, 'Outside.vue'), join(root, 'Link.vue'))
    await expect(service.register(join(root, 'Link.vue'))).rejects.toMatchObject({ status: 403 })
    const commit = await request('commit')
    await unlink(join(root, 'Toggle.vue'))
    await symlink(join(outside, 'Outside.vue'), join(root, 'Toggle.vue'))
    await expect(service.request(commit)).rejects.toMatchObject({ status: 403 })
    await expect(
      service.request({ action: 'inspect', sourceId: '../Outside.vue', definition: 'toggle' }),
    ).rejects.toMatchObject({ status: 404 })
    expect(await readFile(join(outside, 'Outside.vue'), 'utf8')).toBe(source)
  })

  it('rejects cross-definition edits', async () => {
    const commit = await request('commit')
    commit.edits = [{ op: 'set', path: 'other/layer/base/timing', value: 'tween(duration: 5)' }]
    await expect(service.request(commit)).rejects.toMatchObject({ status: 403 })
  })
  it('reserves request identities across concurrent files', async () => {
    await writeFile(join(root, 'Other.vue'), source)
    const otherId = await service.register(join(root, 'Other.vue'))
    const first = await request('commit')
    const results = await Promise.allSettled([
      service.request(first),
      service.request({ ...first, sourceId: otherId }),
      service.request(first),
    ])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(results[0]).toEqual(results[2])
    expect(await readFile(join(root, 'Other.vue'), 'utf8')).toBe(source)
  })
})

it('validates preview identity, commit IDs, edit limits and definition scope', async () => {
  const preview = await request('preview')

  for (const patch of [
    { instanceId: undefined },
    { instanceId: 'x'.repeat(101) },
    { sequence: -1 },
    { sequence: 0.5 },
  ]) {
    await expect(service.request({ ...preview, ...patch })).rejects.toMatchObject({ status: 400 })
  }

  for (const requestId of [undefined, 'short', 'x'.repeat(101)]) {
    await expect(
      service.request({ ...preview, action: 'commit', requestId }),
    ).rejects.toMatchObject({ status: 400 })
  }

  await expect(service.request({ ...preview, edits: undefined })).rejects.toMatchObject({
    status: 400,
  })
  await expect(
    service.request({ ...preview, edits: Array.from({ length: 101 }, () => preview.edits![0]) }),
  ).rejects.toMatchObject({ status: 400 })
  await expect(
    service.request({ ...preview, edits: [{ op: 'set', path: 'other/value', value: '1' }] }),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    service.request({
      ...preview,
      edits: [
        {
          op: 'timing',
          path: 'other/layer/base/target/thumb/property/scale',
          value: 'tween(duration: 1000)',
        },
      ],
    }),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    service.request({ action: 'inspect', sourceId, definition: 'missing' }),
  ).rejects.toMatchObject({ status: 404 })
})

it('deduplicates in-flight transactions and rejects conflicting request identities', async () => {
  const commit = await request('commit')
  const first = service.request(commit)
  const duplicate = service.request(commit)

  await expect(service.request({ ...commit, edits: [] })).rejects.toMatchObject({ status: 409 })
  expect(await duplicate).toEqual(await first)
})

it('rejects non-Vue paths, project roots and invalid registered sources', async () => {
  await expect(service.register(root)).rejects.toMatchObject({ status: 403 })

  const text = join(root, 'notes.txt')

  await writeFile(text, source)

  await expect(service.register(text)).rejects.toMatchObject({ status: 403 })

  await writeFile(join(root, 'Toggle.vue'), '<template><div /></template><liva>motion {</liva>')

  await expect(
    service.request({ action: 'inspect', sourceId, definition: 'toggle' }),
  ).rejects.toMatchObject({ status: 422 })
})

it('refuses symlinked backup directories and preserves the source', async () => {
  const commit = await request('commit')

  await symlink(outside, join(root, '.liva-backups'))

  await expect(service.request(commit)).rejects.toMatchObject({ status: 403 })
  expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(source)
  expect(await readdir(outside)).toEqual([])
})

it('rejects a registered source replaced with an in-project symlink', async () => {
  await writeFile(join(root, 'Other.vue'), source)
  await unlink(join(root, 'Toggle.vue'))
  await symlink(join(root, 'Other.vue'), join(root, 'Toggle.vue'))

  await expect(
    service.request({ action: 'inspect', sourceId, definition: 'toggle' }),
  ).rejects.toMatchObject({ status: 409 })
})

it('reuses an existing backup when saving the same source revision again', async () => {
  const first = await request('commit')

  await service.request(first)
  await writeFile(join(root, 'Toggle.vue'), source)
  await service.request({ ...first, requestId: crypto.randomUUID() })

  expect(await readdir(join(root, '.liva-backups'))).toEqual([`${first.baseHash}.vue`])
  expect(await readFile(join(root, '.liva-backups', `${first.baseHash}.vue`), 'utf8')).toBe(source)
})

it('evicts the oldest commit identity after the bounded retry history fills', async () => {
  const first = await request('commit')
  await service.request(first)

  const second = await request('commit', '550')
  const saved = await service.request(second)
  const replacement = { ...(await request('commit', '600')), requestId: first.requestId }

  // Fill the real queue without compiling and rewriting the same file for every entry.
  const fill = () =>
    service['commits'].enqueue(
      join(root, 'Toggle.vue'),
      { ...second, requestId: crypto.randomUUID() },
      async () => saved,
    )

  for (let size = 2; size < 512; size++) {
    await fill()
  }

  await expect(service.request(replacement)).rejects.toMatchObject({ status: 409 })

  await fill()

  expect(await service.request(second)).toEqual(saved)

  const changed = await service.request(replacement)

  expect(changed.definition.layers[0].timingExpression).toMatchObject({
    arguments: [
      { name: 'duration', value: { kind: 'number', value: 600 } },
      { name: 'easing', value: { kind: 'reference', path: ['easeOut'] } },
    ],
  })
})

it('does not overwrite an external edit made while the temporary save is being written', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const commit = await request('commit')
  const external = source.replace('const label', 'const externalLabel')

  vi.mocked(writeFile).mockImplementation(async (...args: Parameters<typeof writeFile>) => {
    await actual.writeFile(...args)

    if (typeof args[0] === 'string' && args[0].endsWith('.liva.tmp')) {
      await actual.writeFile(join(root, 'Toggle.vue'), external)
    }
  })

  try {
    await expect(service.request(commit)).rejects.toMatchObject({ status: 409 })
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(external)
    expect((await readdir(root)).filter((name) => name.endsWith('.liva.tmp'))).toEqual([])
  } finally {
    vi.mocked(writeFile).mockImplementation(actual.writeFile)
  }
})

it.each([
  'motion toggle { layer idle { body { @tween(duration: 100); opacity: 1 } } }',
  'motion toggle { layer idle { body { opacity: 1 } } enter { body { opacity ~> { @tween(duration: 100); 0%: 0 @easeIn } } } }',
])('rejects unknown edit paths for typed layer and lifecycle sources: %s', async (motion) => {
  const content = `<template><div /></template><liva>${motion}</liva>`
  await writeFile(join(root, 'Toggle.vue'), content)
  const inspection = await service.request({ action: 'inspect', sourceId, definition: 'toggle' })

  for (const action of ['preview', 'commit'] as const) {
    await expect(
      service.request({
        action,
        sourceId,
        definition: 'toggle',
        baseHash: inspection.hash,
        requestId: crypto.randomUUID(),
        instanceId: 'instance',
        sequence: 1,
        edits: [{ op: 'set', path: 'toggle/unsupported', value: '2' }],
      }),
    ).rejects.toThrow('Unknown editable field')
  }

  expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(content)
})

it('rejects a typed preview with a missing edits array as malformed', async () => {
  const content =
    '<template><div /></template><liva>motion toggle { layer idle { body { @tween(duration: 100); opacity: 1 } } }</liva>'
  await writeFile(join(root, 'Toggle.vue'), content)
  const inspection = await service.request({ action: 'inspect', sourceId, definition: 'toggle' })

  await expect(
    service.request({
      action: 'preview',
      sourceId,
      definition: 'toggle',
      baseHash: inspection.hash,
      requestId: crypto.randomUUID(),
      instanceId: 'instance',
      sequence: 1,
    }),
  ).rejects.toThrow('Invalid edit list')

  expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(content)
})

async function layerPreview() {
  const content =
    '<template><div /></template><liva>motion toggle { layer base { body { opacity: 1 } } }</liva>'
  await writeFile(join(root, 'Toggle.vue'), content)
  const inspection = await service.request({ action: 'inspect', sourceId, definition: 'toggle' })
  const previewRequest: EditorRequest = {
    action: 'preview',
    sourceId,
    definition: 'toggle',
    baseHash: inspection.hash,
    instanceId: 'instance',
    sequence: 1,
    edits: [],
  }

  return { content, inspection, previewRequest }
}

describe('unchanged composition preview transactions', () => {
  it('previews without changing source', async () => {
    const { content, inspection, previewRequest } = await layerPreview()

    const result = await service.request(previewRequest)

    expect(result.definition).toEqual(inspection.definition)
    expect(result.sequence).toBe(1)
    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(content)
  })

  it('requires an explicit edit list', async () => {
    const { previewRequest } = await layerPreview()

    await expect(service.request({ ...previewRequest, edits: undefined })).rejects.toThrow(
      'Invalid edit list',
    )
  })

  it('rejects stale source snapshots', async () => {
    const { previewRequest } = await layerPreview()

    await expect(service.request({ ...previewRequest, baseHash: 'stale' })).rejects.toThrow(
      'Source changed',
    )
  })
})

describe('typed layer source transactions', () => {
  it('previews and saves typed value, timing and frame edits with fresh ranges and backups', async () => {
    const block =
      '// 日本語😀\r\nmotion toggle(amount: number) { layer base { @tween(duration: 200); body { opacity: ${amount}; scale: 1 } } }'
    const content = `<template><div /></template><liva>${block}</liva>`
    await writeFile(join(root, 'Toggle.vue'), content)
    const inspection = await service.request({ action: 'inspect', sourceId, definition: 'toggle' })
    const path = 'toggle/layer/base/target/body/property/opacity'
    const original = inspection.fields.find((field) => field.path === `${path}/value`)!

    expect(
      Buffer.from(block).subarray(original.range!.start, original.range!.end).toString().trim(),
    ).toBe('${amount}')

    const edits: NonNullable<EditorRequest['edits']> = [
      { op: 'set', path: `${path}/value`, value: '${amount / 2}' },
      { op: 'timing', path, value: 'tween(duration: 300, easing: steps(count: 4))' },
      { op: 'addFrame', path, offset: 0.5, value: '${amount / 4}', easing: 'stepEnd' },
    ]
    const preview = await service.request({
      action: 'preview',
      sourceId,
      definition: 'toggle',
      baseHash: inspection.hash,
      instanceId: 'instance',
      sequence: 1,
      edits,
    })

    expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(content)
    expect(preview.fields.find((field) => field.path === `${path}/frame/1/value`)?.value).toBe(
      '${amount / 2}',
    )
    expect(preview.fields.find((field) => field.path === `${path}/frame/0.5/easing`)?.value).toBe(
      'stepEnd',
    )

    const saved = await service.request({
      action: 'commit',
      sourceId,
      definition: 'toggle',
      baseHash: inspection.hash,
      requestId: crypto.randomUUID(),
      edits,
    })
    const written = await readFile(join(root, 'Toggle.vue'), 'utf8')

    expect(saved.hash).not.toBe(inspection.hash)
    expect(written).toContain('scale: 1')
    expect(written).toContain('// 日本語😀\r\n')
    expect(written).toContain('steps(count: 4)')
    expect(await readFile(join(root, '.liva-backups', `${inspection.hash}.vue`), 'utf8')).toBe(
      content,
    )
  })
})

it('previews and saves one grouped target without changing siblings or surrounding SFC bytes', async () => {
  const prefix = '<template><div>日本😀</div></template>\r\n<liva>\r\n'
  const block =
    'motion sample { layer base { self, icon { @spring(); scale: 1.1; opacity ~> { 0%: 0; 100%: 1 } } } }'
  const suffix = '\r\n</liva>\r\n<style>div { color: red }</style>\r\n'
  await writeFile(join(root, 'Toggle.vue'), prefix + block + suffix)
  const inspected = await service.request({ action: 'inspect', sourceId, definition: 'sample' })
  const edit: EditorRequest = {
    action: 'preview',
    sourceId,
    definition: 'sample',
    baseHash: inspected.hash,
    instanceId: 'group-test',
    sequence: 1,
    requestId: crypto.randomUUID(),
    edits: [
      { op: 'set', path: 'sample/layer/base/target/icon/property/scale/value', value: '1.2' },
    ],
  }
  const preview = await service.request(edit)
  const originalSelf = inspected.definition.layers[0].targets.find(
    (target) => target.name === 'self',
  )
  expect(preview.definition.layers[0].targets.find((target) => target.name === 'self')).toEqual(
    originalSelf,
  )
  expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(prefix + block + suffix)
  const saved = await service.request({ ...edit, action: 'commit' })
  const text = await readFile(join(root, 'Toggle.vue'), 'utf8')
  expect(text.startsWith(prefix)).toBe(true)
  expect(text.endsWith(suffix)).toBe(true)
  expect(saved.definition).toEqual(preview.definition)
  const next = await service.request({
    ...edit,
    action: 'commit',
    baseHash: saved.hash,
    requestId: crypto.randomUUID(),
    sequence: 2,
    edits: [
      {
        op: 'timing',
        path: 'sample/layer/base/target/icon/property/scale',
        value: 'tween(duration: 100)',
      },
    ],
  })
  expect(next.definition.layers[0].targets.find((target) => target.name === 'self')).toEqual(
    originalSelf,
  )
})

it('previews and saves equal lifecycle timing edits from distinct authored blocks', async () => {
  const block =
    'motion sample { layer base { self, icon { scale: 1 } } enter { @tween(); self, icon {} icon { scale: .5 } } }'
  const original = `<template><div>日本😀</div></template>\r\n<liva>${block}</liva>`
  await writeFile(join(root, 'Toggle.vue'), original)
  const inspected = await service.request({ action: 'inspect', sourceId, definition: 'sample' })
  const edit: EditorRequest = {
    action: 'preview',
    sourceId,
    definition: 'sample',
    baseHash: inspected.hash,
    instanceId: 'separate-blocks',
    sequence: 1,
    requestId: crypto.randomUUID(),
    edits: ['self', 'icon'].map((target) => ({
      op: 'timing',
      path: `sample/enter/target/${target}/property/scale`,
      value: 'spring()',
    })),
  }
  const preview = await service.request(edit)
  expect(await readFile(join(root, 'Toggle.vue'), 'utf8')).toBe(original)
  const saved = await service.request({ ...edit, action: 'commit' })
  expect(saved.definition).toEqual(preview.definition)
  const text = await readFile(join(root, 'Toggle.vue'), 'utf8')
  expect(text.match(/@spring\(\)/g)).toHaveLength(2)
  expect(text).toContain('scale: .5')
  expect(text).toContain('<template><div>日本😀</div></template>\r\n<liva>')
})

it.each(['unrelated', 'symlink'])('preserves the source with a %s backup', async (kind) => {
  const commit = await request('commit')
  const dir = join(root, '.liva-backups')
  await mkdir(dir)
  const file = join(root, 'Toggle.vue')
  const backup = join(dir, commit.baseHash + '.vue')
  if (kind === 'symlink') {
    await symlink(file, backup)
  } else {
    await writeFile(backup, 'wrong source')
  }

  await expect(service.request(commit)).rejects.toMatchObject({ status: 409 })
  expect(await readFile(file, 'utf8')).toBe(source)
})

it('checks backup bytes even when invalid UTF-8 decodes to a source character', async () => {
  const file = join(root, 'Toggle.vue')
  const original = source.replace('😀', '�')
  await writeFile(file, original)
  const commit = await request('commit')
  const dir = join(root, '.liva-backups')
  await mkdir(dir)
  const backup = Buffer.concat(
    original
      .split('�')
      .flatMap((part, index) =>
        index ? [Buffer.from([255]), Buffer.from(part)] : [Buffer.from(part)],
      ),
  )
  await writeFile(join(dir, commit.baseHash + '.vue'), backup)

  await expect(service.request(commit)).rejects.toMatchObject({ status: 409 })
  expect(await readFile(file, 'utf8')).toBe(original)
})
