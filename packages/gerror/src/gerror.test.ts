/**
 * Unit tests for `GError` runtime behavior, branding, immutability, and public exports.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as mod from './mod.ts'
import { Code, GError } from './mod.ts'

describe('GError', () => {
  it('extends native Error with defaults and canonical code', () => {
    const empty = new GError()
    assert.equal(empty instanceof Error, true)
    assert.equal(empty instanceof GError, true)
    assert.equal(GError.isGError(empty), true)
    assert.equal(empty.message, '')
    assert.equal(empty.code, Code.Unknown)

    const err = new GError('something failed')
    assert.equal(err instanceof Error, true)
    assert.equal(err instanceof GError, true)
    assert.equal(err.name, 'GError')
    assert.equal(err.message, 'something failed')
    assert.equal(err.code, Code.Unknown)
    assert.deepEqual(err.details, [])
    assert.equal(typeof err.stack, 'string')
    assert.equal('cause' in err, false)
  })

  it('matches the normalized top-level code across all canonical codes', () => {
    class ProviderError extends GError {}
    const aborted = new DOMException('stopped', 'AbortError')
    const timeout = new DOMException('late', 'TimeoutError')
    const inputs = [
      aborted,
      timeout,
      new ProviderError('unsupported', { code: Code.Unimplemented }),
      new DOMException('index', 'IndexSizeError'),
      new Error('failure'),
      new AggregateError([new GError('', { code: Code.Unimplemented })]),
      { code: Code.Cancelled },
      new Proxy(
        {},
        {
          get() {
            throw new Error('unreadable')
          },
        },
      ),
      null,
      undefined,
      'failure',
      5,
    ]
    for (const value of inputs) {
      const normalized = GError.from(value).code
      for (const code of Object.values(Code)) {
        assert.equal(GError.hasCode(value, code), normalized === code)
      }
    }
    assert.equal(GError.hasCode(aborted, Code.Cancelled), true)
    assert.equal(GError.hasCode(timeout, Code.DeadlineExceeded), true)
    assert.equal(GError.hasCode(new DOMException('index', 'IndexSizeError'), Code.Cancelled), false)
  })

  it('returns false for unreadable codes and normalization failures, even for Unknown', () => {
    const unreadable = () => {
      throw new Error('unreadable')
    }
    const local = Object.defineProperty(new GError(), 'code', { get: unreadable })
    const callable = Object.defineProperty(() => {}, 'name', { get: unreadable })
    for (const value of [local, callable]) {
      assert.equal(GError.hasCode(value, Code.Unknown), false)
    }
  })

  it('rejects missing and invalid codes before reading the value', () => {
    let reads = 0
    const value = Object.defineProperty(new GError(), 'code', {
      get() {
        reads++
        return 1
      },
    })
    // @ts-expect-error The code argument is required.
    assert.throws(() => GError.hasCode(value), TypeError)
    for (const code of [0, 17, null, '5', 1.5]) {
      assert.throws(() => GError.hasCode(value, code as never), TypeError)
    }
    assert.equal(reads, 0)
  })

  it('accepts all canonical codes and rejects OK or invalid codes', () => {
    for (const code of Object.values(Code)) {
      const err = new GError('msg', { code })
      assert.equal(err.code, code)
    }

    assert.throws(() => new GError('ok', { code: 0 as never }), TypeError)
    assert.throws(() => new GError('bad', { code: 99 as never }), TypeError)
    assert.throws(() => new GError('bad', { code: 'NotFound' as never }), TypeError)
  })

  it('preserves explicit cause including null and undefined', () => {
    const root = new Error('root')
    const withErrorCause = new GError('wrapped', { code: Code.Unavailable, cause: root })
    assert.equal('cause' in withErrorCause, true)
    assert.equal(withErrorCause.cause, root)

    const withNullCause = new GError('null cause', { cause: null })
    assert.equal('cause' in withNullCause, true)
    assert.equal(withNullCause.cause, null)

    const withUndefinedCause = new GError('undef cause', { cause: undefined })
    assert.equal('cause' in withUndefinedCause, true)
    assert.equal(withUndefinedCause.cause, undefined)
  })

  it('copies and freezes details to isolate caller mutations', () => {
    const detail = { typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: 'AQID' }
    const inputDetails = [detail]
    const err = new GError('with details', { details: inputDetails })

    inputDetails.push({ typeUrl: 'type.googleapis.com/other', value: 'BAU=' })
    detail.value = 'MUTATED'

    assert.equal(err.details.length, 1)
    assert.deepEqual(err.details[0], {
      typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo',
      value: 'AQID',
    })
    assert.equal(Object.isFrozen(err.details), true)
    assert.equal(Object.isFrozen(err.details[0]), true)
    assert.equal(Object.getOwnPropertyDescriptor(err, 'code')?.writable, false)
    assert.equal(Object.getOwnPropertyDescriptor(err, 'details')?.writable, false)
    assert.throws(() => {
      ;(err as { code: Code }).code = Code.Internal
    }, TypeError)
    assert.throws(() => {
      ;(err as { details: unknown[] }).details = []
    }, TypeError)
  })

  it('rejects malformed options.details', () => {
    assert.throws(() => new GError('bad', { details: 'not-array' as never }), TypeError)
    assert.throws(() => new GError('bad', { details: [null] as never }), TypeError)
    assert.throws(
      () => new GError('bad', { details: [{ typeUrl: 123, value: 'a' }] as never }),
      TypeError,
    )
    assert.throws(
      () => new GError('bad', { details: [{ typeUrl: 'a', value: 'bad!' }] }),
      TypeError,
    )
    assert.throws(() => new GError('bad', { details: [{ typeUrl: 'a', value: 'AQ' }] }), TypeError)

    let reads = 0
    const shiftingDetail = {
      typeUrl: 'a',
      get value() {
        reads += 1
        return reads === 1 ? 'AQID' : 'bad!'
      },
    }
    const stableFromGetter = new GError('ok', { details: [shiftingDetail] })
    assert.equal(stableFromGetter.details[0]?.value, 'AQID')
    assert.equal(reads, 1)

    const fnCause = new Error('fn-cause')
    const fnOpts = Object.assign(() => {}, { cause: fnCause })
    assert.equal(new GError('fn', fnOpts as never).cause, fnCause)
  })

  it('uses unforgeable private branding in GError.isGError()', () => {
    const real = new GError('real')
    assert.equal(GError.isGError(real), true)

    const spoofedPlain = { name: 'GError', message: 'fake', code: Code.Unknown, details: [] }
    const spoofedError = Object.assign(new Error('fake'), { name: 'GError', code: Code.Unknown })
    const spoofedProto = Object.create(GError.prototype)

    assert.equal(GError.isGError(spoofedPlain), false)
    assert.equal(GError.isGError(spoofedError), false)
    assert.equal(GError.isGError(spoofedProto), false)
    assert.equal(GError.isGError(null), false)
    assert.equal(GError.isGError('GError'), false)
  })

  it('exports only GError and Code at runtime from mod.ts', () => {
    assert.deepEqual(Object.keys(mod).sort(), ['Code', 'GError'])
  })

  it('keeps name non-enumerable on prototype and exposes read-only errors and diagnostics getters', () => {
    const plain = new GError('plain')
    assert.equal(plain.name, 'GError')
    assert.equal(Object.keys(plain).includes('name'), false)
    assert.equal(plain.errors, undefined)
    assert.equal(plain.diagnostics, undefined)

    const agg = new AggregateError([new Error('a'), new Error('b')], 'agg')
    const normalized = GError.from(agg)
    assert.equal(normalized.errors?.length, 2)
    assert.equal(Object.isFrozen(normalized.errors), true)
    assert.equal(normalized.diagnostics?.name, 'AggregateError')
    assert.equal(Object.isFrozen(normalized.diagnostics), true)

    const json = JSON.stringify(normalized.toJSON({ diagnostics: 'include' }))
    const parsed = JSON.parse(json) as { diagnostics?: { name?: string } }
    assert.equal(parsed.diagnostics?.name, 'AggregateError')
  })

  it('supports typed subclasses with class-field or super() code overrides', () => {
    class NotFoundError extends GError {
      override readonly code = Code.NotFound
    }
    const sub = new NotFoundError('missing')
    assert.equal(sub instanceof NotFoundError, true)
    assert.equal(GError.isGError(sub), true)
    assert.equal(sub.code, Code.NotFound)
    assert.equal(sub.toJSON().code, Code.NotFound)
    // Class-field initializers overwrite descriptors as writable; prefer super(msg, { code })
    assert.doesNotThrow(() => {
      ;(sub as { code: Code }).code = Code.Internal
    })

    class InvalidCodeSubError extends GError {
      override readonly code = 0 as Code
    }
    const invalidSub = new InvalidCodeSubError('bad')
    assert.throws(() => invalidSub.toJSON(), TypeError)
    assert.throws(() => invalidSub.toJSON(), TypeError)

    class SuperNotFoundError extends GError {
      constructor(msg: string) {
        super(msg, { code: Code.NotFound })
      }
    }
    const superSub = new SuperNotFoundError('missing')
    assert.equal(superSub.code, Code.NotFound)
    assert.throws(() => {
      ;(superSub as { code: Code }).code = Code.Internal
    }, TypeError)
  })

  it('constructs aggregate errors via options.errors, omits empty, and rejects non-iterables', () => {
    const agg = new GError('cleanup failed', {
      code: Code.Internal,
      errors: new Set([new Error('a'), new GError('b', { code: Code.NotFound }), 'raw']),
    })
    assert.equal(agg.code, Code.Internal)
    assert.equal(agg.errors?.length, 3)
    assert.equal((agg.errors?.[1] as GError | undefined)?.code, Code.NotFound)
    assert.equal(agg.errors?.[2]?.message, 'raw')
    const json = agg.toJSON()
    assert.equal(json.code, Code.Internal)
    assert.equal(json.errors?.length, 3)

    const emptyAgg = new GError('empty', { code: Code.Internal, errors: [] })
    assert.equal(emptyAgg.errors, undefined)
    assert.equal(emptyAgg.toJSON().errors, undefined)

    // String iterable matches Iterable<unknown> / AggregateError
    const strAgg = new GError('str', { code: Code.Internal, errors: 'ab' })
    assert.deepEqual(
      strAgg.errors?.map((e) => e.message),
      ['a', 'b'],
    )

    // Primitive members do not get a fabricated local stack under diagnostics: 'include'
    const jsonWithDiag = agg.toJSON({ diagnostics: 'include' })
    assert.equal(jsonWithDiag.errors?.[2]?.diagnostics, undefined)

    // Lazy generator stops at DEFAULT_MAX_ERRORS + 1 (33) and closes cleanly via return()
    let pulls = 0
    let closed = false
    function* millionErrors() {
      try {
        for (let i = 0; i < 1_000_000; i += 1) {
          pulls += 1
          yield new Error(`e-${i}`)
        }
      } finally {
        closed = true
      }
    }
    const boundedAgg = new GError('bounded', { code: Code.Internal, errors: millionErrors() })
    assert.equal(boundedAgg.errors?.length, 33)
    assert.equal(pulls, 33)
    assert.equal(closed, true)

    // Throwing iterator surfaces its own error
    function* throwingIter() {
      yield new Error('first')
      throw new RangeError('iter boom')
    }
    assert.throws(() => new GError('bad iter', { errors: throwingIter() }), /iter boom/)

    // Root node is charged against the shared budget (parity with from(AggregateError): [32, 32, 32, 27])
    const makeGroup = () =>
      new AggregateError(
        Array.from({ length: 32 }, (_, i) => new Error(`leaf-${i}`)),
        'group',
      )
    const ctorFourGroups = new GError('four', {
      code: Code.Internal,
      errors: [makeGroup(), makeGroup(), makeGroup(), makeGroup()],
    })
    const fromFourGroups = GError.from(
      new AggregateError([makeGroup(), makeGroup(), makeGroup(), makeGroup()], 'four'),
    )
    assert.deepEqual(
      ctorFourGroups.errors?.map((g) => (g as GError).errors?.length),
      [32, 32, 32, 27],
    )
    assert.deepEqual(
      ctorFourGroups.errors?.map((g) => (g as GError).errors?.length),
      fromFourGroups.errors?.map((g) => (g as GError).errors?.length),
    )

    assert.throws(() => new GError('bad', { errors: 123 as never }), TypeError)
    assert.throws(() => new GError('bad', { errors: null as never }), TypeError)
  })

  it('supports bounded immutable options.info, rejects conflicts, and preserves info across toJSON/fromJSON and degrade', () => {
    const metadata = { puppetId: 'p1', step: 'login' }
    const err = new GError('puppet not ready', {
      code: Code.FailedPrecondition,
      info: { domain: 'wechaty.dev', reason: 'PUPPET_NOT_READY', metadata },
    })

    // Mutating caller metadata does not affect err.info
    metadata.puppetId = 'mutated'
    assert.deepEqual(err.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1', step: 'login' },
    })
    assert.equal(Object.isFrozen(err.info), true)
    assert.equal(Object.isFrozen(err.info?.metadata), true)

    // Round-trips through toJSON / fromJSON
    const snap = err.toJSON()
    assert.deepEqual(snap.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1', step: 'login' },
    })
    const restored = GError.fromJSON(snap)
    assert.deepEqual(restored.info, err.info)

    // Survives overflow: 'degrade'
    const heavy = new GError('too large', {
      code: Code.ResourceExhausted,
      info: { domain: 'wechaty.dev', reason: 'RATE_LIMITED' },
      cause: Array.from({ length: 200 }, (_, i) => i),
    })
    const degraded = heavy.toJSON()
    assert.deepEqual(degraded.info, { domain: 'wechaty.dev', reason: 'RATE_LIMITED' })
    assert.deepEqual(degraded.cause, { kind: 'omitted', reason: 'size-limit' })

    // Conflict with google.rpc.ErrorInfo detail throws TypeError in ctor and fromJSON
    assert.throws(
      () =>
        new GError('conflict', {
          info: { domain: 'd', reason: 'r' },
          details: [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: '' }],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        GError.fromJSON({
          version: 1,
          code: Code.Unknown,
          message: 'conflict',
          info: { domain: 'd', reason: 'r' },
          details: [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: '' }],
        }),
      TypeError,
    )

    assert.throws(
      () =>
        new GError('conflict-custom-prefix', {
          info: { domain: 'd', reason: 'r' },
          details: [{ typeUrl: 'example.com/google.rpc.ErrorInfo', value: '' }],
        }),
      TypeError,
    )
    assert.throws(
      () =>
        new GError('policy-conflict', {
          info: { domain: 'd', reason: 'r' },
          details: [{ typeUrl: 'type.googleapis.com/acme.v1.Other', value: '' }],
        }).toJSON({
          detailPolicy: (d) =>
            d.typeUrl === 'type.googleapis.com/google.rpc.ErrorInfo'
              ? d
              : { typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: '' },
        }),
      TypeError,
    )

    // Bounds & malformed info checks
    assert.throws(() => new GError('bad', { info: { domain: '', reason: 'r' } }), TypeError)
    assert.throws(() => new GError('bad', { info: { domain: 'd', reason: '' } }), TypeError)
    assert.throws(() => new GError('bad', { info: { domain: 'd', reason: 1 as never } }), TypeError)
    assert.throws(
      () => new GError('bad', { info: { domain: 'd'.repeat(257), reason: 'r' } }),
      RangeError,
    )
    assert.throws(
      () => new GError('bad', { info: { domain: 'd', reason: 'r'.repeat(257) } }),
      RangeError,
    )
    assert.throws(
      () =>
        new GError('bad', {
          info: { domain: 'd', reason: 'r', metadata: { k: 123 as never } },
        }),
      TypeError,
    )
    const tooManyKeys: Record<string, string> = {}
    for (let i = 0; i < 33; i += 1) {
      tooManyKeys[`k${i}`] = 'v'
    }
    assert.throws(
      () => new GError('bad', { info: { domain: 'd', reason: 'r', metadata: tooManyKeys } }),
      RangeError,
    )

    // 12 KiB JSON-escaped limit rejects NUL-heavy info even when raw UTF-8 < 12 KiB
    const nulMeta: Record<string, string> = {}
    for (let i = 0; i < 25; i += 1) {
      nulMeta[`k${i}`] = '\u0000'.repeat(100)
    }
    assert.throws(
      () =>
        new GError('nul-heavy', {
          info: { domain: 'd', reason: 'r', metadata: nulMeta },
        }),
      RangeError,
    )

    // Object.prototype pollution cannot satisfy info fields in GError.fromJSON()
    Object.defineProperty(Object.prototype, 'domain', {
      value: 'polluted.dev',
      configurable: true,
    })
    Object.defineProperty(Object.prototype, 'reason', {
      value: 'POLLUTED',
      configurable: true,
    })
    try {
      assert.throws(
        () =>
          GError.fromJSON({
            version: 1,
            code: Code.Internal,
            message: 'polluted',
            info: {},
            details: [],
          }),
        TypeError,
      )
    } finally {
      Reflect.deleteProperty(Object.prototype, 'domain')
      Reflect.deleteProperty(Object.prototype, 'reason')
    }

    // detailPolicy on info in toJSON(): allowlist, deny (per-node & degrade), in-place edit, and replacement
    const nestedErr = new GError('outer', {
      code: Code.Internal,
      info: { domain: 'wechaty.dev', reason: 'OUTER_SECRET' },
      cause: new GError('inner', { info: { domain: 'wechaty.dev', reason: 'INNER_SECRET' } }),
      errors: [new GError('member', { info: { domain: 'wechaty.dev', reason: 'MEMBER_SECRET' } })],
    })
    const allowJson = nestedErr.toJSON({ detailPolicy: (d) => d })
    assert.equal(allowJson.info?.reason, 'OUTER_SECRET')
    assert.equal(
      allowJson.cause?.kind === 'error' ? allowJson.cause.error.info?.reason : undefined,
      'INNER_SECRET',
    )
    assert.equal(allowJson.errors?.[0]?.info?.reason, 'MEMBER_SECRET')

    let denyCalls = 0
    const denyJson = nestedErr.toJSON({
      detailPolicy: () => {
        denyCalls += 1
        return undefined
      },
    })
    assert.equal(denyCalls, 3)
    assert.equal(denyJson.info, undefined)
    assert.equal(denyJson.cause?.kind === 'error' ? denyJson.cause.error.info : 'wrong', undefined)
    assert.equal(denyJson.errors?.[0]?.info, undefined)

    // Degrade reuses stored sanitized info without re-running detailPolicy
    let degradeCalls = 0
    const bigDenied = new GError('too-big', {
      code: Code.Internal,
      info: { domain: 'wechaty.dev', reason: 'DEGRADED_SECRET' },
      cause: Array.from({ length: 200 }, (_, i) => i),
    })
    const degradedDeniedJson = bigDenied.toJSON({
      detailPolicy: () => {
        degradeCalls += 1
        return undefined
      },
    })
    assert.equal(degradeCalls, 1)
    assert.equal(degradedDeniedJson.info, undefined)

    // In-place edit on detailPolicy input is NOT misclassified as pass-through
    const inPlaceEdited = err.toJSON({
      detailPolicy: (d) => {
        ;(d as { value: string }).value = 'AQ=='
        return d
      },
    })
    assert.equal(inPlaceEdited.info, undefined)
    assert.deepEqual(inPlaceEdited.details, [
      { typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: 'AQ==' },
    ])

    // Custom-prefix replacement moves out of info into details
    const customPrefix = err.toJSON({
      detailPolicy: () => ({ typeUrl: 'example.com/google.rpc.ErrorInfo', value: 'AQ==' }),
    })
    assert.equal(customPrefix.info, undefined)
    assert.deepEqual(customPrefix.details, [
      { typeUrl: 'example.com/google.rpc.ErrorInfo', value: 'AQ==' },
    ])
  })

  it('counts details.length after detailPolicy filtering when replacing info at 32-detail limit', () => {
    const thirtyTwoDetails = Array.from({ length: 32 }, (_, i) => ({
      typeUrl: `type.googleapis.com/acme.v1.D${i}`,
      value: 'AQ==',
    }))
    const fullWithInfo = new GError('full-with-info', {
      code: Code.InvalidArgument,
      info: { domain: 'wechaty.dev', reason: 'RATE_LIMITED' },
      details: thirtyTwoDetails,
    })

    const dropOneAndReplace = (d: { typeUrl: string; value: string }) => {
      if (d.typeUrl === 'type.googleapis.com/acme.v1.D0') {
        return undefined
      }
      if (d.typeUrl === 'type.googleapis.com/google.rpc.ErrorInfo') {
        return { typeUrl: 'example.com/google.rpc.ErrorInfo', value: 'AQ==' }
      }
      return d
    }

    for (const overflow of ['throw', 'degrade'] as const) {
      const json = fullWithInfo.toJSON({ overflow, detailPolicy: dropOneAndReplace })
      assert.equal(json.info, undefined)
      assert.equal(json.details.length, 32)
      assert.deepEqual(json.details[31], {
        typeUrl: 'example.com/google.rpc.ErrorInfo',
        value: 'AQ==',
      })
    }

    const keepAllAndReplace = (d: { typeUrl: string; value: string }) => {
      if (d.typeUrl === 'type.googleapis.com/google.rpc.ErrorInfo') {
        return { typeUrl: 'example.com/google.rpc.ErrorInfo', value: 'AQ==' }
      }
      return d
    }

    assert.throws(
      () => fullWithInfo.toJSON({ overflow: 'throw', detailPolicy: keepAllAndReplace }),
      RangeError,
    )
    const degraded = fullWithInfo.toJSON({ overflow: 'degrade', detailPolicy: keepAllAndReplace })
    assert.equal(degraded.details.length, 0)
    assert.equal(degraded.info, undefined)
    assert.equal(degraded.message, 'full-with-info')
  })
})
