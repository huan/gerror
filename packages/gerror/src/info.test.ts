/**
 * Contract tests for `GError#info` / `GErrorJSON.info` (error identity):
 * snapshotting, validation and byte limits, the single-home rule against a
 * `google.rpc.ErrorInfo` detail, JSON round trips, `maxBytes` accounting, and
 * survival under `overflow: 'degrade'`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Code, type GErrorJSON, GError } from './mod.ts'

const ERROR_INFO_DETAIL = { typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: '' }

describe('GError info (identity)', () => {
  it('snapshots info: frozen, metadata defaulted, detached from the input', () => {
    const input = { domain: 'wechaty.js.org', reason: 'LIFECYCLE_STOPPED', metadata: { id: 'p1' } }
    const err = new GError('stopped', { code: Code.FailedPrecondition, info: input })
    input.metadata.id = 'changed'

    assert.deepEqual(err.info, {
      domain: 'wechaty.js.org',
      reason: 'LIFECYCLE_STOPPED',
      metadata: { id: 'p1' },
    })
    assert.equal(Object.isFrozen(err.info), true)
    assert.equal(Object.isFrozen(err.info?.metadata), true)
    assert.deepEqual(new GError('x', { info: { domain: 'd', reason: 'R' } }).info?.metadata, {})
    assert.throws(() => {
      ;(err as { info: unknown }).info = undefined
    }, TypeError)
  })

  it('keeps absence faithful: no info means undefined and no info key in JSON', () => {
    const err = new GError('plain', { info: undefined })
    assert.equal(err.info, undefined)
    assert.equal(Object.hasOwn(err.toJSON(), 'info'), false)
  })

  it('round-trips info through toJSON / fromJSON, including on a nested cause', () => {
    const inner = new GError('inner', {
      code: Code.NotFound,
      info: { domain: 'd', reason: 'INNER', metadata: { k: 'v' } },
    })
    const outer = new GError('outer', {
      code: Code.Unavailable,
      info: { domain: 'd', reason: 'OUTER' },
      cause: inner,
    })
    const json = outer.toJSON({ cause: 'include' })
    assert.deepEqual(json.info, { domain: 'd', reason: 'OUTER', metadata: {} })
    assert.equal(Object.isFrozen(json.info), false)

    const restored = GError.fromJSON(JSON.parse(JSON.stringify(json)) as GErrorJSON)
    assert.deepEqual(restored.info, outer.info)
    assert.deepEqual((restored.cause as GError).info, inner.info)
  })

  it('gives identity one home: info with an ErrorInfo detail throws, either alone is accepted', () => {
    const info = { domain: 'd', reason: 'R' }
    assert.throws(
      () => new GError('both', { info, details: [ERROR_INFO_DETAIL] }),
      /must not combine info with a google\.rpc\.ErrorInfo detail/,
    )
    // Any type URL prefix names the same message.
    assert.throws(
      () =>
        new GError('both', {
          info,
          details: [{ typeUrl: 'example.com/google.rpc.ErrorInfo', value: '' }],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        GError.fromJSON({
          version: 1,
          code: Code.Unknown,
          message: 'both',
          details: [ERROR_INFO_DETAIL],
          info: { domain: 'd', reason: 'R', metadata: {} },
        }),
      TypeError,
    )

    // Legacy encoding (identity as a detail, no info) is still valid in 2.x.
    const legacy = new GError('legacy', { details: [ERROR_INFO_DETAIL] })
    assert.equal(legacy.info, undefined)
    assert.equal(legacy.details.length, 1)
  })

  it('validates info shape and counts limits in UTF-8 bytes, not characters', () => {
    const bad = (info: unknown) => () => new GError('x', { info } as never)
    assert.throws(bad(null), TypeError)
    assert.throws(bad({ domain: '', reason: 'R' }), TypeError)
    assert.throws(bad({ domain: 'd' }), TypeError)
    assert.throws(bad({ domain: 'd', reason: 'R', extra: 1 }), /Unexpected property "extra"/)
    assert.throws(bad({ domain: 'd', reason: 'R', metadata: { n: 1 } }), TypeError)
    assert.throws(
      bad({ domain: 'd', reason: 'R', metadata: JSON.parse('{"__proto__":"x"}') }),
      TypeError,
    )

    // 43 three-byte characters: 43 chars (under 128) but 129 bytes (over 128).
    assert.throws(bad({ domain: 'd', reason: '中'.repeat(43) }), RangeError)
    assert.equal(
      new GError('x', { info: { domain: 'd', reason: '中'.repeat(42) } }).info?.reason.length,
      42,
    )

    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v']))
    assert.throws(bad({ domain: 'd', reason: 'R', metadata: tooMany }), RangeError)
    assert.throws(
      () =>
        GError.fromJSON({
          version: 1,
          code: Code.Unknown,
          message: 'x',
          details: [],
          info: { domain: 'd', reason: 'R', metadata: { k: 'v'.repeat(1025) } },
        }),
      RangeError,
    )
  })

  it('counts info toward maxBytes', () => {
    const plain = new GError('m')
    const budget = JSON.stringify(plain.toJSON()).length + 16
    assert.doesNotThrow(() => plain.toJSON({ maxBytes: budget, overflow: 'throw' }))
    const withInfo = new GError('m', {
      info: { domain: 'd', reason: 'R', metadata: { k: 'v'.repeat(64) } },
    })
    assert.throws(() => withInfo.toJSON({ maxBytes: budget, overflow: 'throw' }), RangeError)
  })

  it('keeps code and info when overflow degrades an oversized error', () => {
    const err = new GError('m'.repeat(8000), {
      code: Code.ResourceExhausted,
      info: { domain: 'd', reason: 'QUOTA', metadata: { limit: '10' } },
    })
    const degraded = err.toJSON({ maxBytes: 1024 })
    assert.equal(degraded.code, Code.ResourceExhausted)
    assert.deepEqual(degraded.info, { domain: 'd', reason: 'QUOTA', metadata: { limit: '10' } })
    assert.ok(degraded.message.length < 8000)
    assert.ok(JSON.stringify(degraded).length <= 1024)

    // When even an empty-message envelope with info cannot fit, info is dropped
    // rather than failing the degrade.
    const huge = new GError('m', {
      info: {
        domain: 'd',
        reason: 'R',
        metadata: Object.fromEntries(
          Array.from({ length: 4 }, (_, i) => [`k${i}`, 'v'.repeat(1000)]),
        ),
      },
    })
    const minimal = huge.toJSON({ maxBytes: 512 })
    assert.equal(minimal.info, undefined)
    assert.ok(JSON.stringify(minimal).length <= 512)
  })
})
