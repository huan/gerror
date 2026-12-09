/**
 * Unit and security tests for `GError.fromJSON()`, `GError.fromJSON()`,
 * `GError.fromJSON()`, validation budgets, and semantic JSON round trips.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Code, GError, type GErrorJSON } from './mod.ts'

describe('GError deserialization (fromJSON)', () => {
  it('round-trips canonical GErrorJSON with deep equality under identical policy', () => {
    const original = new GError('outer', {
      code: Code.FailedPrecondition,
      details: [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: 'AQID' }],
      cause: new GError('inner', {
        code: Code.Unavailable,
        cause: { attempt: 3, ok: false },
      }),
    })

    const first = original.toJSON()
    const restored = GError.fromJSON(first)
    const second = restored.toJSON()

    assert.equal(GError.isGError(restored), true)
    assert.deepEqual(second, first)
    assert.deepEqual(GError.fromJSON(first).toJSON(), first)
    assert.deepEqual(GError.fromJSON(JSON.stringify(first)).toJSON(), first)
  })

  it('round-trips diagnostics, aggregate errors, and omitted causes without overwriting local stack', () => {
    const remoteData: GErrorJSON = {
      version: 1,
      code: Code.Internal,
      message: 'remote failure',
      details: [],
      diagnostics: {
        name: 'RemoteCustomError',
        stack: 'RemoteCustomError: boom\n    at remote.ts:1:1',
        originalCode: 'ECONNRESET',
      },
      cause: { kind: 'omitted', reason: 'cycle' },
      errors: [{ version: 1, code: Code.NotFound, message: 'missing', details: [] }],
    }

    const restored = GError.fromJSON(remoteData)
    assert.equal(restored.name, 'GError')
    assert.notEqual(restored.stack, remoteData.diagnostics?.stack)

    // Default policy omits diagnostics
    const omitted = restored.toJSON()
    assert.equal(omitted.diagnostics, undefined)
    assert.deepEqual(omitted.cause, { kind: 'omitted', reason: 'cycle' })
    assert.equal(omitted.errors?.length, 1)

    // Explicit include preserves remote diagnostics
    const included = restored.toJSON({ diagnostics: 'include' })
    assert.deepEqual(included, remoteData)
  })

  it('isolates mutations to value causes on deserialization', () => {
    const input: GErrorJSON = {
      version: 1,
      code: Code.InvalidArgument,
      message: 'bad',
      details: [],
      cause: { kind: 'value', value: { nested: [1, 2] } },
    }
    const restored = GError.fromJSON(input)
    ;(input.cause as { value: { nested: number[] } }).value.nested.push(3)
    assert.deepEqual(restored.cause, { nested: [1, 2] })
  })

  it('rejects malformed JSON, wrong version, OK code, invalid Base64, unknown keys, and nonfinite numbers', () => {
    assert.throws(() => GError.fromJSON(123 as never), TypeError)
    assert.throws(() => GError.fromJSON('{not-json'), SyntaxError)
    assert.throws(() => GError.fromJSON(`${'a'.repeat(1_048_577)}{not-json`), RangeError)
    // Caller maxBytes applies post-parse symmetrically to object and pretty-printed string input
    const compactSnapshot = new GError('pretty-ok', { code: Code.InvalidArgument }).toJSON()
    const prettyJson = JSON.stringify(compactSnapshot, null, 2)
    assert.equal(prettyJson.length > 64, true)
    assert.equal(GError.fromJSON(prettyJson, { maxBytes: 64 }).message, 'pretty-ok')
    assert.equal(GError.fromJSON(compactSnapshot, { maxBytes: 64 }).message, 'pretty-ok')
    const oversizedSnapshot = new GError('too-big', { code: Code.Unknown }).toJSON()
    assert.throws(() => GError.fromJSON(oversizedSnapshot, { maxBytes: 20 }), RangeError)
    assert.throws(
      () => GError.fromJSON(JSON.stringify(oversizedSnapshot), { maxBytes: 20 }),
      RangeError,
    )

    const valid: GErrorJSON = {
      version: 1,
      code: Code.NotFound,
      message: 'missing',
      details: [],
    }

    assert.throws(() => GError.fromJSON(null), TypeError)
    assert.throws(() => GError.fromJSON({ ...valid, version: 2 }), TypeError)
    assert.throws(() => GError.fromJSON({ ...valid, code: 0 }), TypeError)
    const forwardCompat = GError.fromJSON({ ...valid, futureField: 'v2.2' })
    assert.equal(forwardCompat.code, Code.NotFound)
    assert.equal(forwardCompat.message, 'missing')
    assert.throws(
      () => GError.fromJSON({ ...valid, details: [{ typeUrl: 'a', value: 'bad!' }] }),
      TypeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...valid, details: [{ typeUrl: 'a', value: 'AQ==', x: 1 }] }),
      TypeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...valid, cause: { kind: 'value', value: Number.NaN } }),
      TypeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...valid, cause: { kind: 'omitted', reason: 'bogus' } }),
      TypeError,
    )
  })

  it('rejects prototype pollution keys and oversized inputs', () => {
    const pollutedJson =
      '{"version":1,"code":2,"message":"polluted","details":[],"cause":{"kind":"value","value":{"__proto__":{"admin":true}}}}'
    assert.throws(() => GError.fromJSON(pollutedJson), TypeError)

    const constructorKeyJson =
      '{"version":1,"code":2,"message":"polluted","details":[],"cause":{"kind":"value","value":{"constructor":{"x":1}}}}'
    assert.throws(() => GError.fromJSON(constructorKeyJson), TypeError)

    const oversizedMsg: GErrorJSON = {
      version: 1,
      code: Code.Unknown,
      message: 'a'.repeat(8193),
      details: [],
    }
    assert.throws(() => GError.fromJSON(oversizedMsg), RangeError)

    // Exceed maxDepth (8)
    let deep: GErrorJSON = { version: 1, code: Code.Unknown, message: 'leaf', details: [] }
    for (let i = 0; i < 10; i += 1) {
      deep = {
        version: 1,
        code: Code.Unknown,
        message: `n${i}`,
        details: [],
        cause: { kind: 'error', error: deep },
      }
    }
    assert.throws(() => GError.fromJSON(deep), RangeError)

    // Additional validation branches: details, diagnostics, errors, JsonValue, node/byte limits
    const base: GErrorJSON = { version: 1, code: Code.Unknown, message: 'ok', details: [] }
    assert.throws(() => GError.fromJSON({ ...base, message: 123 }), TypeError)
    assert.throws(() => GError.fromJSON({ ...base, details: 'nope' }), TypeError)
    assert.throws(() => GError.fromJSON({ ...base, details: [null] }), TypeError)
    assert.throws(
      () => GError.fromJSON({ ...base, details: [{ typeUrl: 1, value: '' }] }),
      TypeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...base, details: [{ typeUrl: 'a'.repeat(513), value: '' }] }),
      RangeError,
    )
    assert.throws(
      () =>
        GError.fromJSON({
          ...base,
          details: [{ typeUrl: 'a', value: 'AAAA'.repeat(5500) }],
        }),
      RangeError,
    )
    assert.throws(
      () =>
        GError.fromJSON({
          ...base,
          details: Array.from({ length: 33 }, () => ({ typeUrl: 'a', value: '' })),
        }),
      RangeError,
    )

    assert.throws(() => GError.fromJSON({ ...base, diagnostics: 'bad' }), TypeError)
    assert.throws(() => GError.fromJSON({ ...base, diagnostics: { name: 1 } }), TypeError)
    assert.throws(() => GError.fromJSON({ ...base, diagnostics: { stack: 1 } }), TypeError)
    assert.throws(
      () => GError.fromJSON({ ...base, diagnostics: { stack: 's'.repeat(16_385) } }),
      RangeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...base, diagnostics: { originalCode: Number.NaN } }),
      TypeError,
    )
    assert.throws(
      () => GError.fromJSON({ ...base, diagnostics: { originalCode: true } }),
      TypeError,
    )

    assert.throws(() => GError.fromJSON({ ...base, cause: 'bad' }), TypeError)
    assert.throws(() => GError.fromJSON({ ...base, cause: { kind: 'other' } }), TypeError)
    assert.throws(
      () => GError.fromJSON({ ...base, cause: { kind: 'value', value: [1, undefined] } }),
      TypeError,
    )

    assert.throws(() => GError.fromJSON({ ...base, errors: 'bad' }), TypeError)
    assert.throws(
      () =>
        GError.fromJSON({
          ...base,
          errors: Array.from({ length: 33 }, () => base),
        }),
      RangeError,
    )

    // Exceed node budget (128)
    const wideArray = Array.from({ length: 130 }, (_, i) => i)
    assert.throws(
      () => GError.fromJSON({ ...base, cause: { kind: 'value', value: wideArray } }),
      RangeError,
    )
  })

  it('returns undefined from err.diagnostics when fromData() input omitted diagnostics', () => {
    const err = new GError('local fail', { code: Code.NotFound })
    const restored = GError.fromJSON(err.toJSON())
    assert.equal(restored.diagnostics, undefined)
    assert.equal(restored.toJSON({ diagnostics: 'include' }).diagnostics, undefined)
  })

  it('supports bounded ValidationOptions overrides on fromData(), fromJSON(), and parse()', () => {
    const wideArray = Array.from({ length: 140 }, (_, i) => i)
    const err = new GError('wide payload', {
      code: Code.InvalidArgument,
      cause: wideArray,
    })
    const json = JSON.stringify(err.toJSON({ maxNodes: 256 }))

    // Default budget (128 nodes) rejects it
    assert.throws(() => GError.fromJSON(json), RangeError)

    // Raised budget (clamped to HARD_CAP) succeeds
    const restored = GError.fromJSON(json, { maxNodes: 256 })
    assert.deepEqual(restored.cause, wideArray)

    // Invalid ValidationOptions throw TypeError / RangeError
    assert.throws(() => GError.fromJSON(err.toJSON({ maxNodes: 256 }), null as never), TypeError)
    assert.throws(() => GError.fromJSON(err.toJSON({ maxNodes: 256 }), { maxNodes: 0 }), RangeError)

    // Pre-parse size guard rejects oversized JSON strings before JSON.parse
    assert.throws(() => GError.fromJSON('{'.repeat(1_048_577)), RangeError)
  })

  it('does not leak canonical code as originalCode on GError subclasses and preserves two-hop diagnostics', () => {
    class PuppetError extends GError {
      override name = 'PuppetError'
    }
    const sub = new PuppetError('puppet down', { code: Code.Unavailable })
    const subData = sub.toJSON({ diagnostics: 'include' })
    assert.equal(subData.diagnostics?.name, 'PuppetError')
    assert.equal(subData.diagnostics?.originalCode, undefined)

    // Two-hop replay: absent origin diagnostics remain absent; supplied origin diagnostics are preserved
    const hop1Absent = GError.fromJSON(
      JSON.stringify(new GError('origin', { code: Code.NotFound })),
    )
    const hop2Absent = GError.fromJSON(
      JSON.stringify(hop1Absent.toJSON({ diagnostics: 'include' })),
    )
    assert.equal(hop2Absent.diagnostics, undefined)

    const originWithDiag = new GError('origin', { code: Code.NotFound }).toJSON({
      diagnostics: 'include',
    })
    const hop1With = GError.fromJSON(JSON.stringify(originWithDiag))
    const hop2With = GError.fromJSON(JSON.stringify(hop1With.toJSON({ diagnostics: 'include' })))
    assert.equal(hop2With.diagnostics?.stack, originWithDiag.diagnostics?.stack)

    // Normalized non-Error aggregate members do not emit a synthetic origin stack
    const normAgg = GError.from(new AggregateError(['offline'], 'agg'))
    const normAggData = normAgg.toJSON({ diagnostics: 'include' })
    assert.equal(normAggData.errors?.[0]?.message, 'offline')
    assert.equal(normAggData.errors?.[0]?.diagnostics, undefined)
  })
})
