/**
 * Unit, binary, ProtoJSON, and security tests for `gerror-protobuf`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { create, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf'
import { AnySchema, anyPack } from '@bufbuild/protobuf/wkt'
import { Code, GError, type GErrorData } from 'gerror'

import {
  createGErrorRegistry,
  dataToStatus,
  DebugInfoSchema,
  ErrorContextSchema,
  errorInfo,
  ErrorInfoSchema,
  fromStatus,
  packDetail,
  RetryInfoSchema,
  StatusSchema,
  statusToData,
  toStatus,
  unpackDetail,
} from './mod.ts'

describe('gerror-protobuf', () => {
  it('round-trips all 16 canonical codes through binary Status encoding', () => {
    for (const code of Object.values(Code)) {
      const original = new GError(`code-${code}`, { code })
      const status = toStatus(original)
      const bytes = toBinary(StatusSchema, status)
      const decoded = fromBinary(StatusSchema, bytes)
      const restored = fromStatus(decoded)

      assert.equal(GError.isGError(restored), true)
      assert.equal(restored.code, code)
      assert.equal(restored.message, `code-${code}`)
    }
  })

  it('rejects OK (0) and normalizes unknown nonzero RPC codes to Unknown with originalCode', () => {
    const okStatus = create(StatusSchema, { code: 0, message: 'ok' })
    assert.throws(() => statusToData(okStatus), TypeError)
    assert.throws(() => fromStatus(okStatus), TypeError)

    const unknownStatus = create(StatusSchema, { code: 99, message: 'custom rpc' })
    const data = statusToData(unknownStatus)
    assert.equal(data.code, Code.Unknown)
    assert.equal(data.diagnostics?.originalCode, 99)
  })

  it('preserves standard ErrorInfo, RetryInfo, third-party DebugInfo, and unknown Any bytes', () => {
    const errorInfo = create(ErrorInfoSchema, {
      reason: 'PUPPET_NOT_READY',
      domain: 'wechaty.dev',
      metadata: { puppetId: 'p1' },
    })
    const retryInfo = create(RetryInfoSchema, {
      retryDelay: { seconds: 5n, nanos: 0 },
    })
    const thirdPartyDebug = create(DebugInfoSchema, {
      detail: 'upstream-trace',
      stackEntries: ['upstream:1'],
    })
    const unknownBytes = new Uint8Array([0x08, 0x96, 0x01, 0xff, 0x00])
    const unknownAny = create(AnySchema, {
      typeUrl: 'type.googleapis.com/acme.v1.OpaqueDetail',
      value: unknownBytes,
    })

    const status = create(StatusSchema, {
      code: Code.FailedPrecondition,
      message: 'not ready',
      details: [
        anyPack(ErrorInfoSchema, errorInfo),
        anyPack(RetryInfoSchema, retryInfo),
        anyPack(DebugInfoSchema, thirdPartyDebug),
        unknownAny,
      ],
    })

    const gerr = fromStatus(status)
    assert.equal(gerr.code, Code.FailedPrecondition)
    assert.equal(gerr.details.length, 4)

    const roundTripped = toStatus(gerr)
    const roundTrippedBytes = toBinary(StatusSchema, roundTripped)
    const finalStatus = fromBinary(StatusSchema, roundTrippedBytes)

    assert.equal(finalStatus.details.length, 4)
    assert.equal(finalStatus.details[3]?.typeUrl, 'type.googleapis.com/acme.v1.OpaqueDetail')
    assert.deepEqual(finalStatus.details[3]?.value, unknownBytes)
  })

  it('round-trips nested error causes, JsonValue causes, omitted causes, aggregates, and diagnostics', () => {
    const data: GErrorData = {
      version: 1,
      code: Code.Unavailable,
      message: 'outer',
      details: [],
      diagnostics: {
        name: 'RemoteError',
        stack: 'RemoteError: outer\n  at a.ts:1',
        originalCode: 'ECONNREFUSED',
      },
      cause: {
        kind: 'error',
        error: {
          version: 1,
          code: Code.InvalidArgument,
          message: 'inner',
          details: [],
          cause: {
            kind: 'value',
            value: { attempt: 2, ok: true, tags: ['a', null], negZero: -0 },
          },
        },
      },
      errors: [
        {
          version: 1,
          code: Code.NotFound,
          message: 'member',
          details: [],
          cause: { kind: 'omitted', reason: 'cycle' },
        },
      ],
    }

    const status = dataToStatus(data)
    const bytes = toBinary(StatusSchema, status)
    const decoded = statusToData(fromBinary(StatusSchema, bytes))

    assert.deepEqual(decoded, {
      ...data,
      cause: {
        kind: 'error',
        error: {
          version: 1,
          code: Code.InvalidArgument,
          message: 'inner',
          details: [],
          cause: {
            kind: 'value',
            value: { attempt: 2, ok: true, tags: ['a', null], negZero: 0 },
          },
        },
      },
    })
  })

  it('supports registered ProtoJSON round trips with createGErrorRegistry()', () => {
    const registry = createGErrorRegistry()
    const err = new GError('json proto', {
      code: Code.PermissionDenied,
      cause: { role: 'guest' },
    })
    const status = toStatus(err, { diagnostics: 'include', cause: 'include' })
    const json = toJson(StatusSchema, status, { registry })
    const parsed = fromJson(StatusSchema, json, { registry })
    const restored = fromStatus(parsed)

    assert.equal(restored.code, Code.PermissionDenied)
    assert.equal(restored.message, 'json proto')
    assert.deepEqual(restored.cause, { role: 'guest' })
  })

  it('rejects duplicate ErrorContext, nonfinite Value numbers, and oversized nested payloads', () => {
    const ctx = anyPack(ErrorContextSchema, create(ErrorContextSchema, { name: 'A' }))
    const dupStatus = create(StatusSchema, {
      code: Code.Internal,
      message: 'dup',
      details: [ctx, ctx],
    })
    assert.throws(() => statusToData(dupStatus), TypeError)

    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'bad',
          details: [],
          cause: { kind: 'value', value: Number.NaN },
        }),
      TypeError,
    )

    // Exceed depth limit (8)
    let nested = create(StatusSchema, { code: Code.Unknown, message: 'leaf' })
    for (let i = 0; i < 10; i += 1) {
      nested = create(StatusSchema, {
        code: Code.Unknown,
        message: `n${i}`,
        details: [
          anyPack(
            ErrorContextSchema,
            create(ErrorContextSchema, {
              cause: { case: 'errorCause', value: nested },
            }),
          ),
        ],
      })
    }
    assert.throws(() => statusToData(nested), RangeError)
  })

  it('covers Base64 padding, numeric originalCode, Struct guards, and node/depth limits', () => {
    // 0, 1, 2, 3 byte payloads to exercise all Base64 padding paths
    for (const rawBytes of [
      new Uint8Array([]),
      new Uint8Array([1]),
      new Uint8Array([1, 2]),
      new Uint8Array([1, 2, 3]),
    ]) {
      const status = create(StatusSchema, {
        code: Code.Internal,
        message: 'b64',
        details: [create(AnySchema, { typeUrl: 'type.googleapis.com/x', value: rawBytes })],
      })
      const gerr = fromStatus(status)
      const roundTripped = toStatus(gerr)
      assert.deepEqual(roundTripped.details[0]?.value, rawBytes)
    }

    // Numeric originalCode round trip
    const numOrig: GErrorData = {
      version: 1,
      code: Code.Unknown,
      message: 'orig-num',
      details: [],
      diagnostics: { originalCode: 42 },
    }
    assert.deepEqual(statusToData(dataToStatus(numOrig)), numOrig)

    // Reject manual ErrorContext in details, invalid version/code, and invalid Base64
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'manual-ctx',
          details: [{ typeUrl: 'type.googleapis.com/gerror.v1.ErrorContext', value: '' }],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 2 as never,
          code: Code.Unknown,
          message: 'v2',
          details: [],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: 0 as never,
          message: 'ok',
          details: [],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'bad-b64',
          details: [{ typeUrl: 'type.googleapis.com/x', value: 'bad!' }],
        }),
      TypeError,
    )

    // Exceed node budget (128) on Status decoding
    const wideList = Array.from({ length: 130 }, (_, i) => i)
    const wideStatus = dataToStatus(
      {
        version: 1,
        code: Code.Unknown,
        message: 'wide',
        details: [],
        cause: { kind: 'value', value: wideList },
      },
      { maxNodes: 256 },
    )
    assert.throws(() => statusToData(wideStatus), RangeError)

    // Enforce message, detail count, detail bytes, and typeUrl limits on statusToData
    assert.throws(
      () => statusToData(create(StatusSchema, { code: Code.Unknown, message: 'm'.repeat(8193) })),
      RangeError,
    )
    assert.throws(
      () =>
        statusToData(
          create(StatusSchema, {
            code: Code.Unknown,
            message: 'too many details',
            details: Array.from({ length: 33 }, () =>
              create(AnySchema, { typeUrl: 'type.googleapis.com/a', value: new Uint8Array(0) }),
            ),
          }),
        ),
      RangeError,
    )
    assert.throws(
      () =>
        statusToData(
          create(StatusSchema, {
            code: Code.Unknown,
            message: 'big any',
            details: [
              create(AnySchema, {
                typeUrl: 'type.googleapis.com/a',
                value: new Uint8Array(16_385),
              }),
            ],
          }),
        ),
      RangeError,
    )
    assert.throws(
      () =>
        statusToData(
          create(StatusSchema, {
            code: Code.Unknown,
            message: 'long typeUrl',
            details: [create(AnySchema, { typeUrl: 'a'.repeat(513), value: new Uint8Array(0) })],
          }),
        ),
      RangeError,
    )

    // Enforce message, detail count, and aggregate error count limits on dataToStatus
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'm'.repeat(8193),
          details: [],
        }),
      RangeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'many details',
          details: Array.from({ length: 33 }, () => ({ typeUrl: 'a', value: '' })),
        }),
      RangeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'many errors',
          details: [],
          errors: Array.from({ length: 33 }, () => ({
            version: 1,
            code: Code.Unknown,
            message: 'e',
            details: [],
          })),
        }),
      RangeError,
    )

    // Out-of-int32-range and fractional originalCode do not crash toStatus()
    const bigOrig = statusToData(
      dataToStatus({
        version: 1,
        code: Code.Unknown,
        message: 'big-orig',
        details: [],
        diagnostics: { originalCode: 1e12 },
      }),
    )
    assert.equal(bigOrig.diagnostics?.originalCode, '1000000000000')

    // 32 user details + ErrorContext + DebugInfo round-trip cleanly
    const thirtyTwoDetails = Array.from({ length: 32 }, (_, i) => ({
      typeUrl: `type.googleapis.com/acme.v1.D${i}`,
      value: 'AQ==',
    }))
    const fullDetailsStatus = dataToStatus({
      version: 1,
      code: Code.InvalidArgument,
      message: '32 details',
      details: thirtyTwoDetails,
      diagnostics: { name: 'GError', stack: 'line1' },
      cause: { kind: 'value', value: { ok: true } },
    })
    assert.equal(statusToData(fullDetailsStatus).details.length, 32)
  })

  it('packs and unpacks typed details via packDetail() / unpackDetail() and enforces encode budgets', () => {
    const packed = packDetail(ErrorInfoSchema, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1' },
    })
    assert.equal(packed.typeUrl, `type.googleapis.com/${ErrorInfoSchema.typeName}`)
    const unpacked = unpackDetail(packed, ErrorInfoSchema)
    assert.equal(unpacked?.domain, 'wechaty.dev')
    assert.equal(unpacked?.reason, 'PUPPET_NOT_READY')
    assert.equal(
      unpackDetail(
        { ...packed, typeUrl: `https://example.com/${ErrorInfoSchema.typeName}` },
        ErrorInfoSchema,
      )?.reason,
      'PUPPET_NOT_READY',
    )
    assert.equal(unpackDetail(packed, RetryInfoSchema), undefined)

    const withInfo = new GError('not ready', {
      code: Code.FailedPrecondition,
      details: [packed],
    })
    assert.equal(errorInfo(withInfo)?.reason, 'PUPPET_NOT_READY')
    assert.equal(errorInfo(withInfo.toData())?.domain, 'wechaty.dev')
    assert.equal(errorInfo(new GError('no info')), undefined)

    // Oversized DebugInfo stack rejected by statusToData()
    const hugeDebugStatus = create(StatusSchema, {
      code: Code.Internal,
      message: 'huge stack',
      details: [
        anyPack(
          DebugInfoSchema,
          create(DebugInfoSchema, {
            detail: 'gerror.v1.stack',
            stackEntries: ['s'.repeat(16_385)],
          }),
        ),
      ],
    })
    assert.throws(() => statusToData(hugeDebugStatus), RangeError)

    // Oversized typeUrl / detail bytes / node budget rejected by dataToStatus()
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'bad url',
          details: [{ typeUrl: 'a'.repeat(513), value: '' }],
        }),
      RangeError,
    )
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Unknown,
          message: 'huge detail',
          details: [{ typeUrl: 'type.googleapis.com/acme.v1.Big', value: 'AAAA'.repeat(5500) }],
        }),
      RangeError,
    )
    let deepCause: GErrorData = { version: 1, code: Code.Unknown, message: 'leaf', details: [] }
    for (let i = 0; i < 4; i += 1) {
      deepCause = {
        version: 1,
        code: Code.Unknown,
        message: `n-${i}`,
        details: [],
        errors: Array.from({ length: 32 }, () => ({
          version: 1,
          code: Code.Unknown,
          message: 'm',
          details: [],
        })),
        cause: { kind: 'error', error: deepCause },
      }
    }
    assert.throws(() => dataToStatus(deepCause), RangeError)

    // Oversized stack rejected by dataToStatus()
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.Internal,
          message: 'huge stack',
          details: [],
          diagnostics: { stack: 's'.repeat(16_385) },
        }),
      RangeError,
    )

    // Shared node budget across root error + value cause array (1 + 1 + 126 = 128 passes; 127th fails)
    const ok126 = Array.from({ length: 126 }, (_, i) => i)
    const okStatus = dataToStatus({
      version: 1,
      code: Code.InvalidArgument,
      message: '128 nodes',
      details: [],
      cause: { kind: 'value', value: ok126 },
    })
    assert.equal(statusToData(okStatus).code, Code.InvalidArgument)
    assert.throws(
      () =>
        dataToStatus({
          version: 1,
          code: Code.InvalidArgument,
          message: '129 nodes',
          details: [],
          cause: { kind: 'value', value: Array.from({ length: 127 }, (_, i) => i) },
        }),
      RangeError,
    )

    // Raised budget threading across toStatus() and fromStatus()
    const wideErr = new GError('wide', {
      code: Code.InvalidArgument,
      cause: Array.from({ length: 200 }, (_, i) => i),
    })
    const wideStatus = toStatus(wideErr, { maxNodes: 512, cause: 'include' })
    const wideRestored = fromStatus(wideStatus, { maxNodes: 512 })
    assert.equal((wideRestored.cause as number[]).length, 200)
    assert.throws(() => fromStatus(wideStatus, { maxNodes: 0 }), RangeError)
    assert.throws(() => fromStatus(wideStatus, { maxNodes: 1.5 }), TypeError)

    // maxBytes budget enforced by dataToStatus()
    assert.throws(
      () =>
        dataToStatus(
          {
            version: 1,
            code: Code.Unknown,
            message: 'x'.repeat(100),
            details: [],
          },
          { maxBytes: 64 },
        ),
      RangeError,
    )

    // Small maxBytes (512) allows Status whose ErrorContext wire bytes (~1.1 KB) exceed JSON size (284 B)
    const compactCause = Array.from({ length: 100 }, () => 0)
    const compactErr = new GError('x', { code: Code.Unknown, cause: compactCause })
    const compactOpts = { maxBytes: 512 }
    const compactRestored = fromStatus(
      toStatus(compactErr, { ...compactOpts, cause: 'include' }),
      compactOpts,
    )
    assert.deepEqual(compactRestored.cause, compactCause)

    // toStatus() redacts cause by default (without charging cause to budget or reading cause getters)
    const sensitive = new GError('Save failed', {
      code: Code.Unavailable,
      details: [packed],
      cause: new Error('db password leak'),
    })
    const redactedData = fromStatus(toStatus(sensitive)).toData()
    assert.deepEqual(redactedData.cause, { kind: 'omitted', reason: 'redacted' })
    assert.throws(() => toStatus(sensitive, { cause: 'bad' as never }), TypeError)
    assert.throws(() => toStatus(sensitive, { cause: null as never }), TypeError)
    assert.throws(() => sensitive.toData({ cause: null as never }), TypeError)
    assert.throws(() => sensitive.toData({ diagnostics: null as never }), TypeError)

    // Oversized cause (> maxBytes) + throwing cause getter do not degrade ErrorInfo or throw under default redaction
    const hugeCause = new Error('x'.repeat(100_000))
    Object.defineProperty(hugeCause, 'stack', {
      get() {
        throw new Error('getter should not run when cause is redacted')
      },
    })
    const hugeRedacted = fromStatus(
      toStatus(
        new GError('Save failed', {
          code: Code.Unavailable,
          details: [packed],
          cause: hugeCause,
        }),
        { overflow: 'throw' },
      ),
    )
    assert.equal(hugeRedacted.details.length, 1)
    assert.deepEqual(hugeRedacted.toData().cause, { kind: 'omitted', reason: 'redacted' })

    // Degraded minimal envelope (oversized message + cause) still reports reason: 'redacted'
    const oversizedMsgWithCause = new GError('m'.repeat(9000), {
      code: Code.ResourceExhausted,
      cause: new Error('db leak'),
    })
    assert.deepEqual(fromStatus(toStatus(oversizedMsgWithCause)).toData().cause, {
      kind: 'omitted',
      reason: 'redacted',
    })

    // Non-GError inputs fail closed to Code.Internal 'internal error' (origin-free, zero details)
    const rawStatus = toStatus(new Error('db password'), {
      diagnostics: 'include',
      cause: 'include',
    })
    assert.equal(rawStatus.code, Code.Internal)
    assert.equal(rawStatus.message, 'internal error')
    assert.equal(rawStatus.details.length, 0)

    const rawAggStatus = toStatus(new AggregateError([new Error('secret')], 'batch'))
    assert.equal(rawAggStatus.code, Code.Internal)
    assert.equal(rawAggStatus.message, 'internal error')
    assert.equal(rawAggStatus.details.length, 0)

    // Inherited prototype cause cannot leak onto synthetic non-GError wire fallback
    const hadOwnProtoCause = Object.getOwnPropertyDescriptor(Error.prototype, 'cause')
    Object.defineProperty(Error.prototype, 'cause', {
      value: 'leaked-prototype-cause',
      configurable: true,
      writable: true,
    })
    try {
      const protoPolluted = toStatus('non-gerror', { cause: 'include' })
      assert.equal(protoPolluted.code, Code.Internal)
      assert.equal(protoPolluted.message, 'internal error')
      assert.equal(protoPolluted.details.length, 0)
    } finally {
      if (hadOwnProtoCause) {
        Object.defineProperty(Error.prototype, 'cause', hadOwnProtoCause)
      } else {
        delete (Error.prototype as { cause?: unknown }).cause
      }
    }

    // toStatus() defaults to overflow: 'degrade' (including explicit { overflow: undefined })
    const oversizedErr = new GError('z'.repeat(9000), {
      code: Code.ResourceExhausted,
      cause: { attempt: 1 },
    })
    const degradedStatus = toStatus(oversizedErr)
    assert.equal(degradedStatus.code, Code.ResourceExhausted)
    assert.equal(degradedStatus.message.endsWith('…'), true)
    const degradedExplicitUndef = toStatus(oversizedErr, { overflow: undefined })
    assert.equal(degradedExplicitUndef.code, Code.ResourceExhausted)
    assert.throws(() => toStatus(oversizedErr, { overflow: 'throw' }), RangeError)
    assert.throws(() => toStatus(oversizedErr, { overflow: null as never }), TypeError)

    // Throwing detailPolicy propagates without retry in toStatus()
    let policyCalls = 0
    const withDetail = new GError('with detail', { details: [packed] })
    assert.throws(
      () =>
        toStatus(withDetail, {
          detailPolicy: () => {
            policyCalls += 1
            throw new RangeError('policy failed')
          },
        }),
      /policy failed/,
    )
    assert.equal(policyCalls, 1)

    // toStatus() degrades cleanly when toData() succeeds (<1 MiB JSON) but ErrorContext wire bytes exceed 1 MiB
    const wireHeavyErr = new GError('wire-heavy', {
      code: Code.Internal,
      cause: Array.from({ length: 1018 }, () => 'a'.repeat(1025)),
    })
    const wireDegraded = toStatus(wireHeavyErr, {
      maxNodes: 1024,
      maxBytes: 1_048_576,
      cause: 'include',
    })
    assert.equal(wireDegraded.code, Code.Internal)
    assert.equal(wireDegraded.message, 'wire-heavy')
    assert.deepEqual(fromStatus(wireDegraded).toData().cause, {
      kind: 'omitted',
      reason: 'size-limit',
    })
  })
})
