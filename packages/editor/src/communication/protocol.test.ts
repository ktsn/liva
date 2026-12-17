import { describe, expect, it } from 'vite-plus/test'
import fixture from '../../../../fixtures/toggle.json'
import { isEditorReply, isEditorRequest } from './protocol.ts'

const request = { action: 'preview', sourceId: 'source', definition: 'toggle' }
const reply = { hash: 'revision', definition: fixture.definitions[0], fields: [], sequence: 1 }

describe('editor message validation', () => {
  it.each([
    { op: 'set', path: 'toggle/layer/base/target/thumb/property/scale/value', value: '1' },
    { op: 'addFrame', path: 'track', offset: 0.5, value: '2', easing: 'linear' },
    { op: 'removeFrame', path: 'frame' },
    { op: 'timing', path: 'property', value: 'spring(duration: 400)' },
    { op: 'timing', path: 'property' },
    { op: 'easing', path: 'frame', value: 'stepStart' },
    { op: 'easing', path: 'frame' },
  ])('accepts the structural shape of %j', (edit) => {
    expect(isEditorRequest({ ...request, edits: [edit] })).toBe(true)
  })

  it.each([
    null,
    { ...request, action: 'delete' },
    { ...request, sequence: '1' },
    { ...request, edits: [{ op: 'set', path: 'field', value: 1 }] },
    { ...request, edits: [{ op: 'track', path: 'track', frames: [{}] }] },
    { ...request, edits: [{ op: 'addFrame', path: 'track', offset: '50%', value: '1' }] },
    { ...request, edits: [{ op: 'override', definition: 'toggle' }] },
  ])('rejects malformed requests: %j', (value) => {
    expect(isEditorRequest(value)).toBe(false)
  })

  it.each(['track', 'override'])('rejects the removed %s operation', (op) => {
    expect(
      isEditorRequest({
        ...request,
        edits: [
          {
            op,
            path: 'field',
            timing: '@tween: 100ms',
            definition: 'toggle',
            from: 'off',
            to: 'on',
            target: 'thumb',
            property: 'scale',
          },
        ],
      }),
    ).toBe(false)
  })

  it.each(['layout', 'layout-value'])('accepts read-only %s source provenance', (kind) => {
    expect(
      isEditorReply({
        ...reply,
        fields: [
          {
            path: 'item/layer/base/target/self/property/$layout/value',
            kind,
            value: 'position',
            range: { start: 10, end: 18 },
          },
        ],
      }),
    ).toBe(true)
  })

  it.each([null, 42, { toString: () => 'layout' }])(
    'rejects non-string field kinds without coercion: %j',
    (kind) => {
      expect(isEditorReply({ ...reply, fields: [{ path: 'field', kind, value: '' }] })).toBe(false)
    },
  )

  it('accepts inspection replies and rejects malformed fields and error envelopes', () => {
    expect(isEditorReply(reply)).toBe(true)
    expect(
      isEditorReply({ ...reply, fields: [{ path: 'field', kind: 'unknown', value: '1' }] }),
    ).toBe(false)
    expect(isEditorReply({ error: 'Conflict' })).toBe(false)
  })
})

describe('editor optional fields', () => {
  it.each([
    { locals: ['instant'], valid: true },
    { locals: [false], valid: false },
    { locals: 'instant', valid: false },
  ])('validates the visible locals of an inspected block: $locals', ({ locals, valid }) => {
    const field = { path: 'sample/layer/base', kind: 'block', value: '', locals }

    expect(isEditorReply({ ...reply, fields: [field] })).toBe(valid)
  })

  it.each([
    null,
    { op: 'set', value: '1' },
    { op: 'unknown', path: 'field' },
    { op: 'track', path: 'field', timing: 1 },
    { op: 'timing', path: 'property', value: 1 },
    { op: 'easing', path: 'frame', value: false },
  ])('rejects invalid edits %j', (edit) => {
    expect(isEditorRequest({ ...request, edits: [edit] })).toBe(false)
  })

  it.each(['inspect', 'commit'])('accepts %s with optional identities', (action) => {
    expect(
      isEditorRequest({
        ...request,
        action,
        instanceId: 'instance',
        baseHash: 'hash',
        requestId: 'request',
        edits: [{ op: 'timing', path: 'field', value: 'tween(duration: 1000)' }],
      }),
    ).toBe(true)
    expect(isEditorRequest({ ...request, action, instanceId: 42 })).toBe(false)
  })

  it('accepts both field kinds and an omitted sequence', () => {
    expect(
      isEditorReply({
        ...reply,
        sequence: undefined,
        fields: [
          { path: 'value', kind: 'value', value: '1' },
          { path: 'block', kind: 'block', value: '' },
        ],
      }),
    ).toBe(true)
    expect(isEditorReply({ ...reply, sequence: '1' })).toBe(false)
  })
})

describe('inspection source ranges', () => {
  it('accepts byte ranges associated with the inspection hash', () => {
    expect(
      isEditorReply({
        ...reply,
        fields: [{ path: 'field', kind: 'value', value: '日本語', range: { start: 3, end: 12 } }],
      }),
    ).toBe(true)
  })

  it.each([
    null,
    { start: '0', end: 1 },
    { start: 0, end: '1' },
    { start: 0.5, end: 1 },
    { start: 0, end: Infinity },
    { start: -1, end: 1 },
    { start: 2, end: 1 },
  ])('rejects malformed byte ranges: %j', (range) => {
    expect(
      isEditorReply({ ...reply, fields: [{ path: 'field', kind: 'value', value: '1', range }] }),
    ).toBe(false)
  })
})
