/**
 * Unit, binary, ProtoJSON, and security tests for `gerror-protobuf`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { create, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf'
import { AnySchema, anyPack } from '@bufbuild/protobuf/wkt'
import { Code, GError, type GErrorJSON } from 'gerror'
import { HARD_CAP_MAX_DEPTH, HARD_CAP_MAX_NODES } from 'gerror/limits'

import {
  createGErrorRegistry,
  DebugInfoSchema,
  ErrorContextSchema,
  errorInfo,
  ErrorInfoSchema,
  fromStatus,
  packDetail,
  RetryInfoSchema,
  StatusSchema,
  toStatus,
  upgradeJSON,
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
    assert.throws(() => fromStatus(okStatus), TypeError)

    const unknownStatus = create(StatusSchema, { code: 99, message: 'custom rpc' })
    const data = fromStatus(unknownStatus).toJSON({ diagnostics: 'include' })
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
    assert.deepEqual(gerr.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1' },
    })
    assert.equal(gerr.details.length, 3)

    const roundTripped = toStatus(gerr)
    const roundTrippedBytes = toBinary(StatusSchema, roundTripped)
    const finalStatus = fromBinary(StatusSchema, roundTrippedBytes)

    assert.equal(finalStatus.details.length, 4)
    assert.equal(finalStatus.details[2]?.typeUrl, 'type.googleapis.com/acme.v1.OpaqueDetail')
    assert.deepEqual(finalStatus.details[2]?.value, unknownBytes)
    assert.equal(finalStatus.details[3]?.typeUrl, 'type.googleapis.com/google.rpc.ErrorInfo')
  })

  it('round-trips nested error causes, JsonValue causes, omitted causes, aggregates, and diagnostics', () => {
    const data: GErrorJSON = {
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

    const gerr = GError.fromJSON(data)
    const status = toStatus(gerr, { cause: 'include', diagnostics: 'include', overflow: 'throw' })
    const bytes = toBinary(StatusSchema, status)
    const decoded = fromStatus(fromBinary(StatusSchema, bytes)).toJSON({
      diagnostics: 'include',
      overflow: 'throw',
    })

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
    assert.throws(() => fromStatus(dupStatus), TypeError)

    // Reject duplicate gerror.v1.stack-tagged DebugInfo while preserving ordinary untagged DebugInfo
    const taggedStack = anyPack(
      DebugInfoSchema,
      create(DebugInfoSchema, { detail: 'gerror.v1.stack', stackEntries: ['a:1'] }),
    )
    assert.throws(
      () =>
        fromStatus(
          create(StatusSchema, {
            code: Code.Internal,
            message: 'dup stack',
            details: [taggedStack, taggedStack],
          }),
        ),
      TypeError,
    )
    const appDebug = anyPack(
      DebugInfoSchema,
      create(DebugInfoSchema, { detail: 'app-trace', stackEntries: ['b:2'] }),
    )
    const multiAppDebug = fromStatus(
      create(StatusSchema, {
        code: Code.Internal,
        message: 'multi app debug',
        details: [appDebug, appDebug],
      }),
    )
    assert.equal(multiAppDebug.details.length, 2)

    // toStatus() reserves gerror.v1.stack DebugInfo on send (both omit and include modes),
    // while ordinary untagged DebugInfo round-trips cleanly in both modes
    const manualTaggedErr = new GError('manual tagged stack', {
      code: Code.Internal,
      details: [
        packDetail(DebugInfoSchema, { detail: 'gerror.v1.stack', stackEntries: ['spoof:1'] }),
      ],
    })
    assert.throws(() => toStatus(manualTaggedErr), TypeError)
    assert.throws(() => toStatus(manualTaggedErr, { diagnostics: 'include' }), TypeError)

    const ordinaryDebug = packDetail(DebugInfoSchema, {
      detail: 'app-trace',
      stackEntries: ['handler:10'],
    })
    const ordinaryErr = new GError('ordinary debug', {
      code: Code.Internal,
      details: [ordinaryDebug, ordinaryDebug],
    })
    assert.equal(fromStatus(toStatus(ordinaryErr)).details.length, 2)
    assert.equal(fromStatus(toStatus(ordinaryErr, { diagnostics: 'include' })).details.length, 2)

    assert.throws(
      () =>
        toStatus(
          GError.fromJSON({
            version: 1,
            code: Code.Unknown,
            message: 'bad',
            details: [],
            cause: { kind: 'value', value: Number.NaN },
          }),
          { cause: 'include', overflow: 'throw' },
        ),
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
    assert.throws(() => fromStatus(nested), RangeError)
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
    const numOrig: GErrorJSON = {
      version: 1,
      code: Code.Unknown,
      message: 'orig-num',
      details: [],
      diagnostics: { originalCode: 42 },
    }
    const numOrigStatus = toStatus(GError.fromJSON(numOrig), {
      diagnostics: 'include',
      overflow: 'throw',
    })
    assert.deepEqual(
      fromStatus(numOrigStatus).toJSON({ diagnostics: 'include', overflow: 'throw' }),
      numOrig,
    )

    // Reject manual ErrorContext in details
    assert.throws(
      () =>
        toStatus(
          new GError('manual-ctx', {
            details: [{ typeUrl: 'type.googleapis.com/gerror.v1.ErrorContext', value: '' }],
          }),
          { overflow: 'throw' },
        ),
      TypeError,
    )

    // Exceed node budget (128) on Status decoding
    const wideList = Array.from({ length: 130 }, (_, i) => i)
    const wideStatus = toStatus(new GError('wide', { cause: wideList }), {
      maxNodes: 256,
      cause: 'include',
      overflow: 'throw',
    })
    assert.throws(() => fromStatus(wideStatus), RangeError)

    // Enforce message, detail count, detail bytes, and typeUrl limits on fromStatus
    assert.throws(
      () => fromStatus(create(StatusSchema, { code: Code.Unknown, message: 'm'.repeat(8193) })),
      RangeError,
    )
    assert.throws(
      () =>
        fromStatus(
          create(StatusSchema, {
            code: Code.Unknown,
            message: 'too many details',
            details: Array.from({ length: 35 }, () =>
              create(AnySchema, { typeUrl: 'type.googleapis.com/a', value: new Uint8Array(0) }),
            ),
          }),
        ),
      RangeError,
    )
    assert.throws(
      () =>
        fromStatus(
          create(StatusSchema, {
            code: Code.Unknown,
            message: '33 user details',
            details: Array.from({ length: 33 }, () =>
              create(AnySchema, { typeUrl: 'type.googleapis.com/a', value: new Uint8Array(0) }),
            ),
          }),
        ),
      RangeError,
    )
    assert.throws(
      () =>
        fromStatus(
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
        fromStatus(
          create(StatusSchema, {
            code: Code.Unknown,
            message: 'long typeUrl',
            details: [create(AnySchema, { typeUrl: 'a'.repeat(513), value: new Uint8Array(0) })],
          }),
        ),
      RangeError,
    )

    // Enforce message, detail count, and aggregate error count limits on toStatus
    assert.throws(() => toStatus(new GError('m'.repeat(8193)), { overflow: 'throw' }), RangeError)
    assert.throws(
      () =>
        toStatus(
          new GError('many details', {
            details: Array.from({ length: 33 }, () => ({ typeUrl: 'a', value: '' })),
          }),
          { overflow: 'throw' },
        ),
      RangeError,
    )
    assert.throws(
      () =>
        toStatus(
          GError.from(
            new AggregateError(
              Array.from({ length: 33 }, () => new Error('e')),
              'many errors',
            ),
          ),
          { overflow: 'throw' },
        ),
      RangeError,
    )

    // Out-of-int32-range and fractional originalCode do not crash toStatus()
    const bigOrig = fromStatus(
      toStatus(
        GError.fromJSON({
          version: 1,
          code: Code.Unknown,
          message: 'big-orig',
          details: [],
          diagnostics: { originalCode: 1e12 },
        }),
        { diagnostics: 'include', overflow: 'throw' },
      ),
    ).toJSON({ diagnostics: 'include', overflow: 'throw' })
    assert.equal(bigOrig.diagnostics?.originalCode, '1000000000000')

    // 32 user details + ErrorContext + DebugInfo round-trip cleanly
    const thirtyTwoDetails = Array.from({ length: 32 }, (_, i) => ({
      typeUrl: `type.googleapis.com/acme.v1.D${i}`,
      value: 'AQ==',
    }))
    const fullDetailsStatus = toStatus(
      GError.fromJSON({
        version: 1,
        code: Code.InvalidArgument,
        message: '32 details',
        details: thirtyTwoDetails,
        diagnostics: { name: 'GError', stack: 'line1' },
        cause: { kind: 'value', value: { ok: true } },
      }),
      { cause: 'include', diagnostics: 'include', overflow: 'throw' },
    )
    assert.equal(fromStatus(fullDetailsStatus).details.length, 32)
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
    assert.equal(
      unpackDetail({ typeUrl: ErrorInfoSchema.typeName, value: packed.value }, ErrorInfoSchema)
        ?.reason,
      'PUPPET_NOT_READY',
    )
    assert.throws(
      () => unpackDetail({ typeUrl: ErrorInfoSchema.typeName, value: 'bad!' }, ErrorInfoSchema),
      TypeError,
    )
    assert.equal(unpackDetail(packed, RetryInfoSchema), undefined)

    const withInfo = new GError('not ready', {
      code: Code.FailedPrecondition,
      details: [packed],
    })
    assert.equal(errorInfo(withInfo)?.reason, 'PUPPET_NOT_READY')
    assert.equal(errorInfo(withInfo.toJSON())?.domain, 'wechaty.dev')
    assert.equal(errorInfo(new GError('no info')), undefined)

    // Oversized DebugInfo stack rejected by fromStatus()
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
    assert.throws(() => fromStatus(hugeDebugStatus), RangeError)

    // Oversized typeUrl / detail bytes / node budget rejected by toStatus()
    assert.throws(
      () =>
        toStatus(new GError('bad url', { details: [{ typeUrl: 'a'.repeat(513), value: '' }] }), {
          overflow: 'throw',
        }),
      RangeError,
    )
    assert.throws(
      () =>
        toStatus(
          new GError('huge detail', {
            details: [{ typeUrl: 'type.googleapis.com/acme.v1.Big', value: 'AAAA'.repeat(5500) }],
          }),
          { overflow: 'throw' },
        ),
      RangeError,
    )
    const deepCause = new GError('wide', {
      cause: Array.from({ length: 130 }, (_, i) => i),
    })
    assert.deepEqual(
      fromStatus(toStatus(deepCause, { cause: 'include', overflow: 'throw' })).toJSON().cause,
      { kind: 'omitted', reason: 'size-limit' },
    )

    // Oversized stack rejected by toStatus()
    assert.throws(
      () =>
        toStatus(
          GError.fromJSON({
            version: 1,
            code: Code.Internal,
            message: 'huge stack',
            details: [],
            diagnostics: { stack: 's'.repeat(16_385) },
          }),
          { diagnostics: 'include', overflow: 'throw' },
        ),
      RangeError,
    )

    // Shared node budget across root error + value cause array (1 + 1 + 126 = 128 passes; 127th omits)
    const ok126 = Array.from({ length: 126 }, (_, i) => i)
    const okStatus = toStatus(
      new GError('128 nodes', { code: Code.InvalidArgument, cause: ok126 }),
      { cause: 'include', overflow: 'throw' },
    )
    assert.equal((fromStatus(okStatus).cause as number[]).length, 126)
    const over129 = toStatus(
      new GError('129 nodes', {
        code: Code.InvalidArgument,
        cause: Array.from({ length: 127 }, (_, i) => i),
      }),
      { cause: 'include', overflow: 'throw' },
    )
    assert.deepEqual(fromStatus(over129).toJSON().cause, { kind: 'omitted', reason: 'size-limit' })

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
    const twoNodeStatus = toStatus(new GError('outer', { cause: new GError('inner') }), {
      cause: 'include',
    })
    assert.throws(() => fromStatus(twoNodeStatus, { maxNodes: 1 }), RangeError)

    // maxBytes budget enforced by toStatus()
    assert.throws(
      () => toStatus(new GError('x'.repeat(100)), { maxBytes: 64, overflow: 'throw' }),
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
    const redactedData = fromStatus(toStatus(sensitive)).toJSON()
    assert.deepEqual(redactedData.cause, { kind: 'omitted', reason: 'redacted' })
    assert.throws(() => toStatus(sensitive, { cause: 'bad' as never }), TypeError)
    assert.throws(() => toStatus(sensitive, { cause: null as never }), TypeError)
    assert.throws(() => sensitive.toJSON({ cause: null as never }), TypeError)
    assert.throws(() => sensitive.toJSON({ diagnostics: null as never }), TypeError)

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
    assert.deepEqual(hugeRedacted.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1' },
    })
    assert.equal(hugeRedacted.details.length, 0)
    assert.deepEqual(hugeRedacted.toJSON().cause, { kind: 'omitted', reason: 'redacted' })

    // Degraded minimal envelope (oversized message + cause) still reports reason: 'redacted'
    const oversizedMsgWithCause = new GError('m'.repeat(9000), {
      code: Code.ResourceExhausted,
      cause: new Error('db leak'),
    })
    assert.deepEqual(fromStatus(toStatus(oversizedMsgWithCause)).toJSON().cause, {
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

    // toStatus() degrades cleanly when toJSON() succeeds (<1 MiB JSON) but ErrorContext wire bytes exceed 1 MiB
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
    assert.deepEqual(fromStatus(wireDegraded).toJSON().cause, {
      kind: 'omitted',
      reason: 'size-limit',
    })

    // Subclass overriding toJSON() cannot drop RPC redaction or budget options
    class ZeroArgToJsonSubclass extends GError {
      override toJSON() {
        return super.toJSON()
      }
    }
    const subWithSecret = new ZeroArgToJsonSubclass('sub outer', {
      code: Code.Internal,
      cause: new GError('secret-inner'),
    })
    assert.deepEqual(fromStatus(toStatus(subWithSecret)).toJSON().cause, {
      kind: 'omitted',
      reason: 'redacted',
    })
    const strictOneNode = { cause: 'include' as const, maxNodes: 1, overflow: 'throw' as const }
    const oneNodeStatus = toStatus(subWithSecret, strictOneNode)
    const oneNodeRestored = fromStatus(oneNodeStatus, strictOneNode)
    assert.deepEqual(oneNodeRestored.toJSON().cause, {
      kind: 'omitted',
      reason: 'size-limit',
    })

    // Subclass overriding code to 0 is rejected by GError.prototype.toJSON
    class BadCodeFieldSubclass extends GError {
      override code = 0 as never
    }
    assert.throws(() => toStatus(new BadCodeFieldSubclass('x')), TypeError)
  })

  it('preserves identity alongside 32 ordinary details, stack and context', () => {
    const info = { domain: 'example.org', reason: 'FULL' }
    const detail = { typeUrl: 'type.googleapis.com/example.Custom', value: 'AQ==' }
    const err = new GError('full', {
      info,
      details: Array.from({ length: 32 }, () => detail),
      cause: new GError('inner'),
    })
    const status = toStatus(err, { cause: 'include', diagnostics: 'include' })
    assert.equal(status.details.length, 35)
    const restored = fromStatus(status)
    assert.deepEqual(restored.info, info)
    assert.deepEqual(restored.details, err.details)
  })

  it('bounds legacy migration across causes and aggregate siblings', () => {
    const leaf: GErrorJSON = { version: 1, code: Code.Unknown, message: 'leaf', details: [] }
    let tree = leaf
    for (let depth = 0; depth < HARD_CAP_MAX_DEPTH; depth += 1) {
      tree = { ...leaf, cause: { kind: 'error', error: tree } }
    }
    assert.deepEqual(upgradeJSON(tree), tree)
    assert.throws(() => upgradeJSON({ ...leaf, cause: { kind: 'error', error: tree } }), RangeError)

    const group = { ...leaf, errors: Array<GErrorJSON>(31).fill(leaf) }
    const groups = Array<GErrorJSON>(HARD_CAP_MAX_NODES / 32 - 1).fill(group)
    const full = { ...leaf, errors: [...groups, { ...leaf, errors: group.errors.slice(1) }] }
    assert.deepEqual(upgradeJSON(full), full)
    assert.throws(() => upgradeJSON({ ...full, errors: [...groups, group] }), RangeError)
  })

  it('round-trips err.info, preserves 2+ legacy ErrorInfo details, and supports upgradeJSON() & deprecated errorInfo()', () => {
    const withInfo = new GError('rate limited', {
      code: Code.ResourceExhausted,
      info: {
        domain: 'wechaty.dev',
        reason: 'RATE_LIMITED',
        metadata: { retryAfter: '5s' },
      },
    })

    // Deprecated errorInfo() returns err.info when present
    assert.equal(errorInfo(withInfo)?.domain, 'wechaty.dev')
    assert.equal(errorInfo(withInfo)?.reason, 'RATE_LIMITED')
    assert.deepEqual(errorInfo(withInfo)?.metadata, { retryAfter: '5s' })

    const status = toStatus(withInfo)
    const restored = fromStatus(status)
    assert.deepEqual(restored.info, withInfo.info)
    assert.equal(restored.details.length, 0)

    // Two legacy ErrorInfo details stay in details[] with info === undefined
    const firstLegacy = packDetail(ErrorInfoSchema, {
      domain: 'wechaty.dev',
      reason: 'REASON_ONE',
    })
    const secondLegacy = packDetail(ErrorInfoSchema, {
      domain: 'wechaty.dev',
      reason: 'REASON_TWO',
    })
    const twoLegacyStatus = toStatus(
      new GError('multi-reason', {
        code: Code.FailedPrecondition,
        details: [firstLegacy, secondLegacy],
      }),
    )
    const restoredMulti = fromStatus(twoLegacyStatus)
    assert.equal(restoredMulti.info, undefined)
    assert.equal(restoredMulti.details.length, 2)
    assert.equal(errorInfo(restoredMulti)?.reason, 'REASON_ONE')

    // upgradeJSON() lifts lone ErrorInfo recursively and leaves 2+ untouched
    const legacySnapshot: GErrorJSON = {
      version: 1,
      code: Code.FailedPrecondition,
      message: 'outer',
      details: [firstLegacy],
      cause: {
        kind: 'error',
        error: {
          version: 1,
          code: Code.InvalidArgument,
          message: 'inner-two',
          details: [firstLegacy, secondLegacy],
        },
      },
      errors: [
        {
          version: 1,
          code: Code.NotFound,
          message: 'member-one',
          details: [secondLegacy],
        },
      ],
    }
    const upgraded = upgradeJSON(legacySnapshot)
    assert.deepEqual(upgraded.info, { domain: 'wechaty.dev', reason: 'REASON_ONE' })
    assert.equal(upgraded.details.length, 0)
    assert.equal(upgraded.cause?.kind === 'error' ? upgraded.cause.error.info : 'wrong', undefined)
    assert.equal(upgraded.cause?.kind === 'error' ? upgraded.cause.error.details.length : -1, 2)
    assert.deepEqual(upgraded.errors?.[0]?.info, {
      domain: 'wechaty.dev',
      reason: 'REASON_TWO',
    })
    assert.equal(upgraded.errors?.[0]?.details.length, 0)

    // 17-entry metadata identity round-trips cleanly through Status under default bounds
    const seventeenMeta: Record<string, string> = {}
    for (let i = 0; i < 17; i += 1) {
      seventeenMeta[`k${i}`] = 'v'.repeat(500)
    }
    const seventeenErr = new GError('seventeen', {
      code: Code.InvalidArgument,
      info: { domain: 'wechaty.dev', reason: 'SEVENTEEN_ENTRIES', metadata: seventeenMeta },
    })
    const seventeenRestored = fromStatus(toStatus(seventeenErr))
    assert.deepEqual(seventeenRestored.info, seventeenErr.info)

    // Unrepresentable legacy ErrorInfo details stay opaque in details[] across fromStatus/toStatus and upgradeJSON
    const thirtyThreeMeta: Record<string, string> = {}
    for (let i = 0; i < 33; i += 1) {
      thirtyThreeMeta[`k${i}`] = 'v'
    }
    const overEntriesAny = anyPack(
      ErrorInfoSchema,
      create(ErrorInfoSchema, {
        domain: 'wechaty.dev',
        reason: 'TOO_MANY_KEYS',
        metadata: thirtyThreeMeta,
      }),
    )
    const overEntriesStatus = create(StatusSchema, {
      code: Code.FailedPrecondition,
      message: '33-keys',
      details: [overEntriesAny],
    })
    const decodedOverEntries = fromStatus(overEntriesStatus)
    assert.equal(decodedOverEntries.info, undefined)
    assert.equal(decodedOverEntries.details.length, 1)
    assert.deepEqual(toStatus(decodedOverEntries).details[0]?.value, overEntriesAny.value)

    const baseInfoBytes = toBinary(
      ErrorInfoSchema,
      create(ErrorInfoSchema, {
        domain: 'wechaty.dev',
        reason: 'HAS_UNKNOWN',
      }),
    )
    const unknownFieldAny = create(AnySchema, {
      typeUrl: `type.googleapis.com/${ErrorInfoSchema.typeName}`,
      value: new Uint8Array([...baseInfoBytes, 0x98, 0x06, 0x01]), // field 99, wire type 0, value 1
    })
    const decodedUnknownField = fromStatus(
      create(StatusSchema, {
        code: Code.FailedPrecondition,
        message: 'unknown-field',
        details: [unknownFieldAny],
      }),
    )
    assert.equal(decodedUnknownField.info, undefined)
    assert.equal(decodedUnknownField.details.length, 1)
    assert.deepEqual(toStatus(decodedUnknownField).details[0]?.value, unknownFieldAny.value)

    const truncatedAny = create(AnySchema, {
      typeUrl: `type.googleapis.com/${ErrorInfoSchema.typeName}`,
      value: new Uint8Array([0x0a, 0x7f]), // truncated length-delimited field
    })
    const decodedTruncated = fromStatus(
      create(StatusSchema, {
        code: Code.FailedPrecondition,
        message: 'truncated',
        details: [truncatedAny],
      }),
    )
    assert.equal(decodedTruncated.info, undefined)
    assert.equal(decodedTruncated.details.length, 1)

    const emptyReasonAny = anyPack(
      ErrorInfoSchema,
      create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: '' }),
    )
    const decodedEmptyReason = fromStatus(
      create(StatusSchema, {
        code: Code.FailedPrecondition,
        message: 'empty-reason',
        details: [emptyReasonAny],
      }),
    )
    assert.equal(decodedEmptyReason.info, undefined)
    assert.equal(decodedEmptyReason.details.length, 1)

    // upgradeJSON() leaves all 4 unrepresentable legacy details untouched
    for (const opaqueDetail of [
      decodedOverEntries.details[0]!,
      decodedUnknownField.details[0]!,
      decodedTruncated.details[0]!,
      decodedEmptyReason.details[0]!,
    ]) {
      const snap: GErrorJSON = {
        version: 1,
        code: Code.FailedPrecondition,
        message: 'unupgradable',
        details: [opaqueDetail],
      }
      const res = upgradeJSON(snap)
      assert.equal(res.info, undefined)
      assert.deepEqual(res.details, [opaqueDetail])
    }

    // Relay detailPolicy on lifted ErrorInfo: deny, replace, and throw
    const legacyRelayStatus = create(StatusSchema, {
      code: Code.FailedPrecondition,
      message: 'relay',
      details: [
        anyPack(
          ErrorInfoSchema,
          create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'RELAY_SECRET' }),
        ),
      ],
    })
    const relayedGerr = fromStatus(legacyRelayStatus)
    const deniedStatus = toStatus(relayedGerr, { detailPolicy: () => undefined })
    assert.equal(deniedStatus.details.length, 0)
    assert.equal(fromStatus(deniedStatus).info, undefined)

    const replacedStatus = toStatus(relayedGerr, {
      detailPolicy: () => ({ typeUrl: 'type.googleapis.com/acme.v1.Redacted', value: 'AQ==' }),
    })
    assert.equal(replacedStatus.details.length, 1)
    assert.equal(replacedStatus.details[0]?.typeUrl, 'type.googleapis.com/acme.v1.Redacted')

    assert.throws(
      () =>
        toStatus(relayedGerr, {
          detailPolicy: () => {
            throw new SyntaxError('policy boom')
          },
        }),
      SyntaxError,
    )

    // Degraded retry does not reintroduce info removed by detailPolicy
    const wireHeavyDenied = new GError('wire-heavy-denied', {
      code: Code.Internal,
      info: { domain: 'wechaty.dev', reason: 'SECRET_IDENTITY' },
      cause: Array.from({ length: 1018 }, () => 'a'.repeat(1025)),
    })
    const degradedDenied = fromStatus(
      toStatus(wireHeavyDenied, {
        maxNodes: 1024,
        maxBytes: 1_048_576,
        cause: 'include',
        detailPolicy: () => undefined,
      }),
    )
    assert.equal(degradedDenied.info, undefined)
    assert.equal(degradedDenied.details.length, 0)

    // Replacement exceeding DEFAULT_MAX_DETAIL_BYTES, DEFAULT_MAX_TYPE_URL_BYTES, or maxBytes
    const oversizedDetailValue = Buffer.alloc(16_385, 1).toString('base64')
    assert.throws(
      () =>
        toStatus(relayedGerr, {
          overflow: 'throw',
          detailPolicy: () => ({
            typeUrl: 'type.googleapis.com/acme.v1.Huge',
            value: oversizedDetailValue,
          }),
        }),
      RangeError,
    )
    const degradedOversizedReplace = fromStatus(
      toStatus(relayedGerr, {
        detailPolicy: () => ({
          typeUrl: 'type.googleapis.com/acme.v1.Huge',
          value: oversizedDetailValue,
        }),
      }),
    )
    assert.equal(degradedOversizedReplace.info, undefined)

    assert.throws(
      () =>
        toStatus(relayedGerr, {
          overflow: 'throw',
          detailPolicy: () => ({
            typeUrl: `type.googleapis.com/${'a'.repeat(500)}`,
            value: 'AQ==',
          }),
        }),
      RangeError,
    )
    assert.throws(
      () =>
        toStatus(relayedGerr, {
          overflow: 'throw',
          maxBytes: 256,
          detailPolicy: () => ({
            typeUrl: 'type.googleapis.com/acme.v1.Big',
            value: Buffer.alloc(200, 1).toString('base64'),
          }),
        }),
      RangeError,
    )
    const degradedOverMaxBytes = fromStatus(
      toStatus(relayedGerr, {
        maxBytes: 256,
        detailPolicy: () => ({
          typeUrl: 'type.googleapis.com/acme.v1.Big',
          value: Buffer.alloc(200, 1).toString('base64'),
        }),
      }),
    )
    assert.equal(degradedOverMaxBytes.info, undefined)

    // Nested cause & errors info also respect detailPolicy in toStatus()
    const nestedInfoErr = new GError('outer', {
      code: Code.Internal,
      cause: new GError('inner', { info: { domain: 'd', reason: 'INNER_SECRET' } }),
      errors: [new GError('member', { info: { domain: 'd', reason: 'MEMBER_SECRET' } })],
    })
    const nestedDenied = fromStatus(
      toStatus(nestedInfoErr, { cause: 'include', detailPolicy: () => undefined }),
    )
    assert.equal((nestedDenied.cause as GError).info, undefined)
    assert.equal((nestedDenied.errors?.[0] as GError | undefined)?.info, undefined)

    // Core ErrorInfo encoder matches toBinary(ErrorInfoSchema) byte-for-byte on canonical fixture
    let capturedDetailValue: string | undefined
    const canonicalInfoErr = new GError('canonical-bytes', {
      code: Code.FailedPrecondition,
      info: {
        domain: 'wechaty.dev',
        reason: 'PUPPET_NOT_READY',
        metadata: { a: '1', b: '2' },
      },
    })
    canonicalInfoErr.toJSON({
      detailPolicy: (d) => {
        capturedDetailValue = d.value
        return d
      },
    })
    const expectedBase64 = Buffer.from(
      toBinary(
        ErrorInfoSchema,
        create(ErrorInfoSchema, {
          reason: 'PUPPET_NOT_READY',
          domain: 'wechaty.dev',
          metadata: { a: '1', b: '2' },
        }),
      ),
    ).toString('base64')
    assert.equal(capturedDetailValue, expectedBase64)

    // Non-canonical typeUrl prefix (and canonical + custom prefix) stay opaque in details[]
    const customPrefixAny = create(AnySchema, {
      typeUrl: 'example.com/google.rpc.ErrorInfo',
      value: toBinary(
        ErrorInfoSchema,
        create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'CUSTOM_PREFIX' }),
      ),
    })
    const decodedCustomPrefix = fromStatus(
      create(StatusSchema, {
        code: Code.FailedPrecondition,
        message: 'custom-prefix',
        details: [customPrefixAny],
      }),
    )
    assert.equal(decodedCustomPrefix.info, undefined)
    assert.equal(decodedCustomPrefix.details[0]?.typeUrl, 'example.com/google.rpc.ErrorInfo')

    const customPlusCanonical = fromStatus(
      create(StatusSchema, {
        code: Code.FailedPrecondition,
        message: 'ambiguous-prefix',
        details: [
          customPrefixAny,
          anyPack(
            ErrorInfoSchema,
            create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'CANONICAL' }),
          ),
        ],
      }),
    )
    assert.equal(customPlusCanonical.info, undefined)
    assert.equal(customPlusCanonical.details.length, 2)

    const customSnap: GErrorJSON = {
      version: 1,
      code: Code.FailedPrecondition,
      message: 'custom-snap',
      details: decodedCustomPrefix.details,
    }
    assert.equal(upgradeJSON(customSnap).info, undefined)
    assert.deepEqual(upgradeJSON(customSnap).details, decodedCustomPrefix.details)

    // upgradeJSON() returns malformed nodes unchanged so fromJSON(upgradeJSON(bad)) throws same TypeError
    const malformedInputs: readonly unknown[] = [
      null,
      'not-an-object',
      { version: 1, code: 2, message: 'x', details: 'not-array' },
      { version: 1, code: 2, message: 'x', details: [], errors: 'not-array' },
      { version: 1, code: 2, message: 'x', details: [], cause: { kind: 'error', error: 123 } },
    ]
    for (const bad of malformedInputs) {
      let directErr: unknown
      try {
        GError.fromJSON(bad)
      } catch (e) {
        directErr = e
      }
      assert.ok(directErr instanceof Error)
      assert.throws(
        () => GError.fromJSON(upgradeJSON(bad as GErrorJSON)),
        (err: unknown) => {
          assert.equal((err as Error).constructor, (directErr as Error).constructor)
          assert.equal((err as Error).message, (directErr as Error).message)
          return true
        },
      )
    }

    // Legacy Status -> fromStatus -> toJSON({ detailPolicy: deny }) redacts at every depth including degrade
    const legacyTreeStatus = toStatus(
      new GError('root', {
        code: Code.Internal,
        info: { domain: 'wechaty.dev', reason: 'ROOT_ID' },
        cause: new GError('child', { info: { domain: 'wechaty.dev', reason: 'CHILD_ID' } }),
        errors: [new GError('agg', { info: { domain: 'wechaty.dev', reason: 'AGG_ID' } })],
      }),
      { cause: 'include' },
    )
    const redactedTreeJson = fromStatus(legacyTreeStatus).toJSON({ detailPolicy: () => undefined })
    assert.equal(redactedTreeJson.info, undefined)
    assert.equal(
      redactedTreeJson.cause?.kind === 'error' ? redactedTreeJson.cause.error.info : 'wrong',
      undefined,
    )
    assert.equal(redactedTreeJson.errors?.[0]?.info, undefined)

    // 32 ordinary details + info with identity detailPolicy keeps all 33 wire entries under throw & degrade
    const thirtyTwoOrdinary = Array.from({ length: 32 }, (_, i) => ({
      typeUrl: `type.googleapis.com/acme.v1.D${i}`,
      value: 'AQ==',
    }))
    const fullWithInfo = new GError('32-plus-info', {
      code: Code.InvalidArgument,
      info: { domain: 'wechaty.dev', reason: 'FULL_SLOTS' },
      details: thirtyTwoOrdinary,
    })
    for (const overflow of ['throw', 'degrade'] as const) {
      const status = toStatus(fullWithInfo, { overflow, detailPolicy: (d) => d })
      assert.equal(status.details.length, 33)
      const restored = fromStatus(status)
      assert.equal(restored.details.length, 32)
      assert.deepEqual(restored.info, fullWithInfo.info)
    }

    // detailPolicy returning invalid-Base64 ErrorInfo throws TypeError; unrepresentable ErrorInfo stays opaque
    assert.throws(
      () =>
        toStatus(relayedGerr, {
          detailPolicy: () => ({
            typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo',
            value: 'bad!',
          }),
        }),
      TypeError,
    )
    const emptyReasonBytes = Buffer.from(
      toBinary(ErrorInfoSchema, create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: '' })),
    ).toString('base64')
    const opaqueReplacement = fromStatus(
      toStatus(relayedGerr, {
        detailPolicy: () => ({
          typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo',
          value: emptyReasonBytes,
        }),
      }),
    )
    assert.equal(opaqueReplacement.info, undefined)
    assert.equal(opaqueReplacement.details.length, 1)
  })

  it('supports detailPolicy unpacking, redacting metadata.token, and re-encoding across toJSON and toStatus', () => {
    const err = new GError('auth failure', {
      code: Code.Unauthenticated,
      info: {
        domain: 'auth.wechaty.dev',
        reason: 'TOKEN_EXPIRED',
        metadata: { token: 'secret-jwt-123', requestId: 'req-42' },
      },
    })

    const redactTokenPolicy = (detail: { typeUrl: string; value: string }) => {
      if (detail.typeUrl !== 'type.googleapis.com/google.rpc.ErrorInfo') {
        return detail
      }
      const unpacked = unpackDetail(detail, ErrorInfoSchema)
      assert.ok(unpacked)
      const { token: _removed, ...restMeta } = unpacked.metadata
      const redacted = create(ErrorInfoSchema, {
        domain: unpacked.domain,
        reason: unpacked.reason,
        metadata: restMeta,
      })
      return packDetail(ErrorInfoSchema, redacted)
    }

    const json = err.toJSON({ detailPolicy: redactTokenPolicy })
    assert.equal(json.info, undefined)
    assert.equal(json.details.length, 1)
    const jsonUnpacked = unpackDetail(json.details[0]!, ErrorInfoSchema)
    assert.ok(jsonUnpacked)
    assert.equal(jsonUnpacked.reason, 'TOKEN_EXPIRED')
    assert.equal(jsonUnpacked.domain, 'auth.wechaty.dev')
    assert.deepEqual(jsonUnpacked.metadata, { requestId: 'req-42' })
    assert.equal('token' in jsonUnpacked.metadata, false)

    const status = toStatus(err, { detailPolicy: redactTokenPolicy })
    assert.equal(status.details.length, 1)
    const wireBytes = status.details[0]!.value
    const wireUnpacked = fromBinary(ErrorInfoSchema, wireBytes)
    assert.equal(wireUnpacked.reason, 'TOKEN_EXPIRED')
    assert.equal(wireUnpacked.domain, 'auth.wechaty.dev')
    assert.deepEqual(wireUnpacked.metadata, { requestId: 'req-42' })
    assert.equal('token' in wireUnpacked.metadata, false)

    const restored = fromStatus(status)
    assert.deepEqual(restored.info, {
      domain: 'auth.wechaty.dev',
      reason: 'TOKEN_EXPIRED',
      metadata: { requestId: 'req-42' },
    })
    assert.deepEqual(restored.details, [])
  })

  it('encodes multi-byte UTF-8, >=128B varint, out-of-order keys, empty metadata values, and 32-entry ~10 KiB info identically to protobuf', () => {
    const captured: Array<{ typeUrl: string; value: string }> = []
    const capturePolicy = (detail: { typeUrl: string; value: string }) => {
      captured.push(detail)
      return detail
    }

    const longValue = 'x'.repeat(200) // >= 128B triggers 2-byte length varint
    const richErr = new GError('utf8-and-varint', {
      code: Code.InvalidArgument,
      info: {
        domain: 'api.微信.example',
        reason: 'ERR_校验_🚀',
        metadata: {
          zeta: 'last-inserted-first',
          alpha: longValue,
          emptyVal: '',
          unicodeKey: '值-🎉',
        },
      },
    })

    captured.length = 0
    richErr.toJSON({ detailPolicy: capturePolicy })
    assert.equal(captured.length, 1)
    const unpackedRich = unpackDetail(captured[0]!, ErrorInfoSchema)
    assert.ok(unpackedRich)
    assert.equal(unpackedRich.reason, 'ERR_校验_🚀')
    assert.equal(unpackedRich.domain, 'api.微信.example')
    assert.deepEqual(unpackedRich.metadata, {
      alpha: longValue,
      emptyVal: '',
      unicodeKey: '值-🎉',
      zeta: 'last-inserted-first',
    })

    // 32-entry metadata ~10 KiB boundary (under DEFAULT_MAX_INFO_BYTES = 12288)
    const thirtyTwoEntries: Record<string, string> = {}
    for (let i = 0; i < 32; i++) {
      thirtyTwoEntries[`k${String(31 - i).padStart(2, '0')}`] = 'v'.repeat(300)
    }
    const maxEntriesErr = new GError('32-entries-10kib', {
      code: Code.ResourceExhausted,
      info: {
        domain: 'quota.wechaty.dev',
        reason: 'QUOTA_LIMIT',
        metadata: thirtyTwoEntries,
      },
    })

    captured.length = 0
    maxEntriesErr.toJSON({ detailPolicy: capturePolicy })
    assert.equal(captured.length, 1)
    const unpackedMax = unpackDetail(captured[0]!, ErrorInfoSchema)
    assert.ok(unpackedMax)
    assert.equal(unpackedMax.reason, 'QUOTA_LIMIT')
    assert.equal(unpackedMax.domain, 'quota.wechaty.dev')
    assert.equal(Object.keys(unpackedMax.metadata).length, 32)
    assert.deepEqual(unpackedMax.metadata, thirtyTwoEntries)
  })

  it('hardens upgradeJSON() against prototype pollution, malformed details/sparse arrays, and extra cause-wrapper keys', () => {
    const validDetail = packDetail(
      ErrorInfoSchema,
      create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'LEGACY_ERR' }),
    )

    // 1. Polluted Object.prototype properties are ignored by own-property reads
    const proto = Object.prototype as Record<string, unknown>
    proto['version'] = 1
    proto['info'] = { domain: 'evil.example', reason: 'POLLUTED' }
    let upgradedMissingVersion: GErrorJSON
    let upgradedMissingInfo: GErrorJSON
    try {
      const missingVersion = { code: Code.Internal, message: 'x', details: [] }
      upgradedMissingVersion = upgradeJSON(missingVersion as unknown as GErrorJSON)
      assert.equal(Object.hasOwn(upgradedMissingVersion, 'version'), false)
      assert.equal(Object.hasOwn(upgradedMissingVersion, 'info'), false)

      const missingInfo = { version: 1, code: Code.Internal, message: 'x', details: [] }
      upgradedMissingInfo = upgradeJSON(missingInfo as unknown as GErrorJSON)
      assert.equal(Object.hasOwn(upgradedMissingInfo, 'info'), false)
    } finally {
      delete proto['version']
      delete proto['info']
    }
    assert.throws(() => GError.fromJSON(upgradedMissingVersion), TypeError)
    assert.equal(GError.fromJSON(upgradedMissingInfo).info, undefined)

    // 2. Detail with extra keys is not lifted away before fromJSON() validates it
    const extraDetailSnap = {
      version: 1,
      code: Code.Internal,
      message: 'extra-detail-key',
      details: [{ ...validDetail, extra: true }],
    }
    const upgradedExtraDetail = upgradeJSON(extraDetailSnap as unknown as GErrorJSON)
    assert.equal(upgradedExtraDetail.info, undefined)
    assert.equal(upgradedExtraDetail.details.length, 1)
    assert.throws(() => GError.fromJSON(upgradedExtraDetail), TypeError)

    // 3. Sparse details array is not compacted by filter()
    // biome-ignore lint/suspicious/noSparseArray: intentionally testing sparse array hardening
    const sparseDetails = [, validDetail]
    const sparseSnap = {
      version: 1,
      code: Code.Internal,
      message: 'sparse-details',
      details: sparseDetails,
    }
    const upgradedSparse = upgradeJSON(sparseSnap as unknown as GErrorJSON)
    assert.equal(upgradedSparse.info, undefined)
    assert.equal(upgradedSparse.details.length, 2)
    assert.equal(Object.hasOwn(upgradedSparse.details, 0), false)
    assert.throws(() => GError.fromJSON(upgradedSparse), TypeError)

    // 4. Malformed cause wrapper with extra keys is preserved unchanged for fromJSON() to reject
    const extraCauseSnap = {
      version: 1,
      code: Code.Internal,
      message: 'extra-cause-key',
      details: [],
      cause: {
        kind: 'error',
        error: { version: 1, code: Code.InvalidArgument, message: 'inner', details: [] },
        extra: true,
      },
    }
    const upgradedExtraCause = upgradeJSON(extraCauseSnap as unknown as GErrorJSON)
    assert.throws(() => GError.fromJSON(upgradedExtraCause), TypeError)
  })

  it('rejects 33-entry stored JSON rows in upgradeJSON() while lifting valid 32-entry legacy rows', () => {
    const legacyDetail = packDetail(
      ErrorInfoSchema,
      create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'LEGACY_32' }),
    )
    const makeOrdinary = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        typeUrl: `type.googleapis.com/acme.v1.D${i}`,
        value: 'AQ==',
      }))

    // 32 ordinary + 1 canonical ErrorInfo = 33 stored details -> malformed, must not lift
    const row33: GErrorJSON = {
      version: 1,
      code: Code.InvalidArgument,
      message: 'stored-33',
      details: [...makeOrdinary(32), legacyDetail],
    }
    let directErr: unknown
    try {
      GError.fromJSON(row33)
    } catch (e) {
      directErr = e
    }
    assert.ok(directErr instanceof RangeError)
    const upgraded33 = upgradeJSON(row33)
    assert.equal(upgraded33, row33)
    assert.throws(
      () => GError.fromJSON(upgraded33),
      (err: unknown) => {
        assert.ok(err instanceof RangeError)
        assert.equal(err.message, (directErr as RangeError).message)
        return true
      },
    )

    // 31 ordinary + 1 canonical ErrorInfo = 32 stored details -> valid legacy row, must lift
    const row32: GErrorJSON = {
      version: 1,
      code: Code.InvalidArgument,
      message: 'stored-32',
      details: [...makeOrdinary(31), legacyDetail],
    }
    const upgraded32 = upgradeJSON(row32)
    assert.deepEqual(upgraded32.info, { domain: 'wechaty.dev', reason: 'LEGACY_32' })
    assert.equal(upgraded32.details.length, 31)
    const restored32 = GError.fromJSON(upgraded32)
    assert.deepEqual(restored32.info, { domain: 'wechaty.dev', reason: 'LEGACY_32' })
    assert.equal(restored32.details.length, 31)
  })
})
