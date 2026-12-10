/**
 * Real two-copy interoperability test between published `gerror@2.1.0` and the
 * local workspace `gerror` build.
 *
 * Verifies end-to-end Wechaty-style handoff where an upstream dependency emits
 * a `2.1.0` aggregate `GError` (with classified child + opted-in diagnostics)
 * and the receiving workspace copy bridges it via `GError.from()`, while the
 * older `2.1.0` copy does not gain the bridge in reverse.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runInNewContext } from 'node:vm'

import { Code, GError } from 'gerror'
import * as legacy from 'gerror-v2.1.0'

describe('Published gerror@2.1.0 <-> workspace GError cross-copy bridge', () => {
  it('matches an upstream Unimplemented and a native error from another realm', () => {
    const upstream = new legacy.GError('unsupported', { code: legacy.Code.Unimplemented })
    const foreign = runInNewContext("Object.assign(new Error('late'), { name: 'TimeoutError' })")
    for (const [value, expected] of [
      [upstream, Code.Unimplemented],
      [foreign, Code.DeadlineExceeded],
    ] as const) {
      assert.equal(GError.isGError(value), false)
      assert.equal(GError.from(value).code, expected)
      for (const code of Object.values(Code)) {
        assert.equal(GError.hasCode(value, code), code === expected)
      }
    }
  })

  it('bridges a real gerror@2.1.0 aggregate with classified child and diagnostics', () => {

    const legacyChild = new legacy.GError('invalid token', {
      code: legacy.Code.Unauthenticated,
      details: [
        {
          typeUrl: 'type.googleapis.com/acme.v1.AuthHint',
          value: 'AQID',
        },
      ],
    })
    const legacyAggregate = legacy.GError.from(
      new AggregateError([legacyChild], 'batch failed', { cause: new RangeError('boom') }),
    )

    assert.equal(GError.isGError(legacyAggregate), false)

    const bridged = GError.from(legacyAggregate)
    assert.equal(GError.isGError(bridged), true)
    assert.equal(bridged.code, Code.Unknown)
    assert.equal(bridged.message, 'batch failed')
    assert.equal(bridged.errors?.length, 1)

    const bridgedChild = bridged.errors?.[0] as GError
    assert.equal(GError.isGError(bridgedChild), true)
    assert.equal(bridgedChild.code, Code.Unauthenticated)
    assert.equal(bridgedChild.message, 'invalid token')
    assert.equal(bridgedChild.details[0]?.typeUrl, 'type.googleapis.com/acme.v1.AuthHint')
    assert.equal(bridgedChild.details[0]?.value, 'AQID')

    const snap = bridged.toJSON({ diagnostics: 'include' })
    assert.equal(snap.diagnostics?.name, 'AggregateError')
    assert.equal(typeof snap.diagnostics?.stack, 'string')
    assert.equal(snap.cause?.kind, 'error')
    assert.equal(snap.cause?.kind === 'error' ? snap.cause.error.message : undefined, 'boom')

    // Only the receiving copy gains the bridge; published 2.1.0 wraps newer GError as Unknown
    const localClassified = new GError('local denied', { code: Code.PermissionDenied })
    const reverseWrapped = legacy.GError.from(localClassified)
    assert.equal(legacy.GError.isGError(reverseWrapped), true)
    assert.equal(reverseWrapped.code, legacy.Code.Unknown)
  })

  it('bridges 32 nested gerror@2.1.0 members with omitted causes and falls back cleanly at the 128-node budget', () => {
    const members32 = Array.from(
      { length: 32 },
      (_, idx) =>
        new legacy.GError(`member-${idx}`, {
          code: legacy.Code.NotFound,
          cause: () => `non-serializable-${idx}`,
        }),
    )
    const bridged32 = GError.from(new AggregateError(members32, 'batch-32'))
    assert.equal(bridged32.errors?.length, 32)
    assert.equal(
      bridged32.errors?.every((e) => (e as GError).code === Code.NotFound),
      true,
    )

    // 15 members * 8 nodes (1 GErrorJSON + 1 array + 6 numbers) = 120 + 1 root = 121 nodes;
    // 16th member needs 8 nodes (total 129 > 128), so it falls back to Code.Unknown
    const members16 = Array.from(
      { length: 16 },
      (_, idx) =>
        new legacy.GError(`budget-${idx}`, {
          code: legacy.Code.NotFound,
          cause: [1, 2, 3, 4, 5, 6],
        }),
    )
    const bridgedBounded = GError.from(new AggregateError(members16, 'batch-bounded'))
    assert.equal(bridgedBounded.errors?.length, 16)
    assert.equal(
      bridgedBounded.errors?.slice(0, 15).every((e) => (e as GError).code === Code.NotFound),
      true,
    )
    assert.equal((bridgedBounded.errors?.[15] as GError).code, Code.Unknown)
  })
})
