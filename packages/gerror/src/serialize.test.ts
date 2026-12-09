/**
 * Unit and security tests for `toData()`, `toJSON()`, `GError.stringify()`,
 * disclosure policy, cycle/budget bounds, and mutation isolation.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Code, GError } from './mod.ts'

describe('GError serialization (toData / toJSON / stringify)', () => {
  it('produces minimal canonical GErrorJSON and omits diagnostics by default', () => {
    const err = new GError('Contact not found', { code: Code.NotFound })
    const data = err.toJSON()

    assert.deepEqual(data, {
      version: 1,
      code: Code.NotFound,
      message: 'Contact not found',
      details: [],
    })
    assert.equal('diagnostics' in data, false)
    assert.deepEqual(err.toJSON(), data)
    assert.equal(JSON.stringify(err), JSON.stringify(data))
  })

  it('includes diagnostics recursively only when explicitly requested', () => {
    const root = Object.assign(new TypeError('inner'), { code: 'ENOENT' })
    const outer = new GError('outer', { code: Code.Internal, cause: root })

    const omitted = outer.toJSON()
    assert.equal(omitted.diagnostics, undefined)
    assert.equal(omitted.cause?.kind, 'error')
    if (omitted.cause?.kind === 'error') {
      assert.equal(omitted.cause.error.diagnostics, undefined)
    }

    const included = outer.toJSON({ diagnostics: 'include' })
    assert.equal(included.diagnostics?.name, 'GError')
    assert.equal(typeof included.diagnostics?.stack, 'string')
    assert.equal(included.cause?.kind, 'error')
    if (included.cause?.kind === 'error') {
      assert.equal(included.cause.error.diagnostics?.name, 'TypeError')
      assert.equal(included.cause.error.diagnostics?.originalCode, 'ENOENT')
    }
  })

  it('serializes JSON causes, normalizes -0 and sparse arrays, and marks unsupported values', () => {
    const sparse = [1]
    sparse[2] = 3
    const withJsonCause = new GError('failed', {
      cause: { attempt: 2, negZero: -0, sparse },
    })
    const jsonData = withJsonCause.toJSON()
    assert.deepEqual(jsonData.cause, {
      kind: 'value',
      value: { attempt: 2, negZero: 0, sparse: [1, null, 3] },
    })

    const withNaN = new GError('nan', { cause: Number.NaN })
    assert.deepEqual(withNaN.toJSON().cause, {
      kind: 'omitted',
      reason: 'unsupported-value',
    })

    const withFn = new GError('fn', { cause: () => {} })
    assert.deepEqual(withFn.toJSON().cause, {
      kind: 'omitted',
      reason: 'unsupported-value',
    })

    const withCustomClass = new GError('map', { cause: new Map() })
    assert.deepEqual(withCustomClass.toJSON().cause, {
      kind: 'omitted',
      reason: 'unsupported-value',
    })
  })

  it('distinguishes cycles from shared non-cyclic references', () => {
    const shared = { tag: 'shared' }
    const withShared = new GError('shared', { cause: { a: shared, b: shared } })
    assert.deepEqual(withShared.toJSON().cause, {
      kind: 'value',
      value: { a: { tag: 'shared' }, b: { tag: 'shared' } },
    })

    const cyclicObj: Record<string, unknown> = { name: 'loop' }
    cyclicObj['self'] = cyclicObj
    const withCycle = new GError('cycle', { cause: cyclicObj })
    assert.deepEqual(withCycle.toJSON().cause, {
      kind: 'omitted',
      reason: 'cycle',
    })

    const rawCyclic: { message: string; cause?: unknown } = { message: 'err-loop' }
    rawCyclic.cause = rawCyclic
    const fromCyclic = GError.from(rawCyclic)
    assert.deepEqual(fromCyclic.toJSON().cause, {
      kind: 'omitted',
      reason: 'cycle',
    })
  })

  it('enforces maxDepth, maxNodes, maxBytes, and detailPolicy on detached copies', () => {
    const deep = new GError('d0', {
      cause: new GError('d1', {
        cause: new GError('d2'),
      }),
    })
    const depthLimited = deep.toJSON({ maxDepth: 1 })
    assert.equal(depthLimited.cause?.kind, 'error')
    if (depthLimited.cause?.kind === 'error') {
      assert.deepEqual(depthLimited.cause.error.cause, {
        kind: 'omitted',
        reason: 'depth-limit',
      })
    }

    const nodeLimited = deep.toJSON({ maxNodes: 2 })
    assert.equal(nodeLimited.cause?.kind, 'error')
    if (nodeLimited.cause?.kind === 'error') {
      assert.deepEqual(nodeLimited.cause.error.cause, {
        kind: 'omitted',
        reason: 'size-limit',
      })
    }

    const detail = { typeUrl: 'type.googleapis.com/a', value: 'AQID' }
    const withDetails = new GError('details', {
      details: [detail, { typeUrl: 'type.googleapis.com/secret', value: 'BAU=' }],
    })
    const filtered = withDetails.toJSON({
      detailPolicy: (d) => {
        if (d.typeUrl.endsWith('/secret')) {
          return undefined
        }
        return { typeUrl: d.typeUrl, value: 'AAAA' }
      },
    })
    assert.deepEqual(filtered.details, [{ typeUrl: 'type.googleapis.com/a', value: 'AAAA' }])
    assert.equal(withDetails.details[0]?.value, 'AQID')

    assert.throws(() => new GError('x'.repeat(9000)).toJSON({ overflow: 'throw' }), RangeError)
    assert.throws(() => new GError('hello').toJSON({ maxBytes: 10, overflow: 'throw' }), RangeError)
    assert.throws(() => new GError('hello').toJSON({ maxDepth: 0 }), RangeError)
    assert.throws(() => new GError('hello').toJSON({ maxNodes: 1.5 }), TypeError)
    assert.throws(() => new GError('hello').toJSON({ diagnostics: 'invalid' as never }), TypeError)
    assert.throws(() => new GError('hello').toJSON({ detailPolicy: 'nope' as never }), TypeError)
  })

  it('serializes AggregateError members and truncates multi-byte UTF-8 stacks cleanly', () => {
    const agg = new AggregateError([new Error('first'), new Error('second')], 'many')
    const gAgg = GError.from(agg)
    const data = gAgg.toJSON()
    assert.equal(data.errors?.length, 2)
    assert.equal(data.errors?.[0]?.message, 'first')
    assert.equal(data.errors?.[1]?.message, 'second')

    const bigStackErr = new Error('utf8-stack')
    bigStackErr.stack = '😀'.repeat(5000)
    const gStack = GError.from(bigStackErr).toJSON({ diagnostics: 'include' })
    assert.ok(gStack.diagnostics?.stack)
    assert.equal(new TextEncoder().encode(gStack.diagnostics.stack).byteLength <= 16_384, true)
    assert.equal(gStack.diagnostics.stack.includes('\uFFFD'), false)

    // Non-4-byte aligned multi-byte UTF-8 boundary (3-byte char '中' after 16382 ASCII bytes)
    const unalignedStackErr = new Error('utf8-unaligned')
    unalignedStackErr.stack = `${'a'.repeat(16_382)}中`
    const gUnaligned = GError.from(unalignedStackErr).toJSON({ diagnostics: 'include' })
    assert.equal(gUnaligned.cause?.kind, 'error')
    if (gUnaligned.cause?.kind === 'error') {
      assert.equal(gUnaligned.cause.error.diagnostics?.stack?.length, 16_382)
    }
  })

  it('rejects oversized details, invalid detailPolicy returns, and cyclic/oversized aggregates', () => {
    const tooManyDetails = Array.from({ length: 33 }, (_, i) => ({
      typeUrl: `type.googleapis.com/t${i}`,
      value: '',
    }))
    assert.throws(
      () => new GError('many', { details: tooManyDetails }).toJSON({ overflow: 'throw' }),
      RangeError,
    )

    assert.throws(
      () => new GError('bad-b64', { details: [{ typeUrl: 'a', value: 'bad!' }] }).toJSON(),
      TypeError,
    )
    assert.throws(
      () =>
        new GError('long-url', { details: [{ typeUrl: 'a'.repeat(513), value: '' }] }).toJSON({
          overflow: 'throw',
        }),
      RangeError,
    )
    assert.throws(
      () =>
        new GError('big-detail', {
          details: [{ typeUrl: 'a', value: 'AAAA'.repeat(5500) }],
        }).toJSON({ overflow: 'throw' }),
      RangeError,
    )
    assert.throws(
      () =>
        new GError('policy-bad', {
          details: [{ typeUrl: 'a', value: 'AQID' }],
        }).toJSON({ detailPolicy: () => 'invalid' as never }),
      TypeError,
    )
    assert.throws(() => new GError('opts').toJSON(null as never), TypeError)

    const tooManyErrors = Array.from({ length: 33 }, (_, i) => new Error(`e${i}`))
    assert.throws(
      () => GError.from(new AggregateError(tooManyErrors, 'many')).toJSON({ overflow: 'throw' }),
      RangeError,
    )

    const aggCyclic = new AggregateError([], 'cyc')
    Object.defineProperty(aggCyclic, 'errors', { value: [aggCyclic] })
    assert.throws(
      () => new GError('outer', { cause: aggCyclic }).toJSON({ overflow: 'throw' }),
      RangeError,
    )

    const cyclicAggData = GError.from(aggCyclic).toJSON({ diagnostics: 'include' })
    assert.equal(cyclicAggData.errors?.length, 1)
    assert.equal(cyclicAggData.errors?.[0]?.message, 'Unknown error (cyclic cause)')
    assert.equal(cyclicAggData.errors?.[0]?.diagnostics, undefined)

    // Empty AggregateError omits errors field
    const emptyAgg = GError.from(new AggregateError([], 'empty'))
    assert.equal(emptyAgg.toJSON().errors, undefined)

    // Missing stack with diagnostics: 'include'
    const noStack = new Error('no-stack')
    noStack.stack = undefined
    const noStackData = GError.from(noStack).toJSON({ diagnostics: 'include' })
    assert.equal(noStackData.cause?.kind, 'error')
    if (noStackData.cause?.kind === 'error') {
      assert.equal(noStackData.cause.error.diagnostics?.name, 'Error')
      assert.equal(noStackData.cause.error.diagnostics?.stack, undefined)
    }

    // Mutating returned toData() snapshot does not affect subsequent calls
    const source = new GError('isolated', {
      details: [{ typeUrl: 'type.googleapis.com/a', value: 'AQID' }],
      cause: { nested: [1] },
    })
    const snap1 = source.toJSON()
    ;(snap1.details as Array<{ typeUrl: string; value: string }>).push({
      typeUrl: 'type.googleapis.com/b',
      value: 'BAU=',
    })
    ;(snap1.cause as { value: { nested: number[] } }).value.nested.push(99)
    const snap2 = source.toJSON()
    assert.equal(snap2.details.length, 1)
    assert.deepEqual(snap2.cause, { kind: 'value', value: { nested: [1] } })

    // Native Error cause with non-GError numeric .code stays Code.Unknown
    const nativeWithNumCode = Object.assign(new Error('inner'), { code: -111 })
    const wrappedNative = new GError('outer', { cause: nativeWithNumCode })
    const wrappedData = wrappedNative.toJSON({ diagnostics: 'include' })
    assert.equal(wrappedData.cause?.kind, 'error')
    if (wrappedData.cause?.kind === 'error') {
      assert.equal(wrappedData.cause.error.code, Code.Unknown)
      assert.equal(wrappedData.cause.error.diagnostics?.originalCode, -111)
    }

    // Sparse array holes count against maxNodes budget
    const hugeSparse: unknown[] = []
    hugeSparse[200] = 'tail'
    const sparseBudget = new GError('sparse-budget', { cause: hugeSparse }).toJSON({ maxNodes: 2 })
    assert.deepEqual(sparseBudget.cause, { kind: 'omitted', reason: 'size-limit' })
  })

  it('defaults to overflow: degrade in toJSON() and JSON.stringify(), supports overflow: throw, and propagates caller errors', () => {
    const encoder = new TextEncoder()

    // 1. Oversized message & details degrade in toJSON() and JSON.stringify(), while { overflow: 'throw' } throws
    const hugeMsg = new GError('x'.repeat(9000), { code: Code.InvalidArgument })
    assert.throws(() => hugeMsg.toJSON({ overflow: 'throw' }), RangeError)

    const jsonSnap = hugeMsg.toJSON()
    assert.equal(jsonSnap.code, Code.InvalidArgument)
    assert.equal(jsonSnap.details.length, 0)
    assert.equal(jsonSnap.cause, undefined) // no fabricated cause
    assert.ok(encoder.encode(jsonSnap.message).byteLength <= 8192)
    assert.equal(jsonSnap.message.endsWith('…'), true)
    assert.deepEqual(JSON.parse(JSON.stringify(hugeMsg)), jsonSnap)
    assert.doesNotThrow(() => JSON.stringify({ err: hugeMsg }))

    const degradedString = JSON.stringify(hugeMsg.toJSON({ overflow: 'degrade' }))
    assert.deepEqual(JSON.parse(degradedString), jsonSnap)

    // 2. Short primary message is preserved verbatim when only details/cause overflow
    const manyDetails = new GError('short msg', {
      code: Code.PermissionDenied,
      details: Array.from({ length: 33 }, () => ({ typeUrl: 'a', value: '' })),
      cause: { detail: 'real-cause' },
    })
    const degradedDetails = manyDetails.toJSON({ overflow: 'degrade' })
    assert.equal(degradedDetails.message, 'short msg')
    assert.deepEqual(degradedDetails.details, [])
    assert.deepEqual(degradedDetails.cause, { kind: 'omitted', reason: 'size-limit' })

    // 3. Preserves existing omittedCause provenance (e.g. 'redacted') when another field overflows
    const rehydratedRedacted = GError.fromJSON({
      version: 1,
      code: Code.NotFound,
      message: 'x'.repeat(100),
      details: [],
      cause: { kind: 'omitted', reason: 'redacted' },
    })
    const degradedRedacted = rehydratedRedacted.toJSON({ overflow: 'degrade', maxBytes: 120 })
    assert.deepEqual(degradedRedacted.cause, { kind: 'omitted', reason: 'redacted' })
    assert.ok(encoder.encode(JSON.stringify(degradedRedacted)).byteLength <= 120)

    // 4. Exact-fit and 1-byte-too-small maxBytes with escaped JSON chars and multi-byte emoji
    const tricky = new GError('hi "🚀"\\nend', {
      code: Code.Unknown,
      details: Array.from({ length: 33 }, () => ({ typeUrl: 'a', value: '' })),
    })
    const verbatimBytes = encoder.encode(
      JSON.stringify({ version: 1, code: Code.Unknown, message: 'hi "🚀"\\nend', details: [] }),
    ).byteLength
    const exactFit = tricky.toJSON({ overflow: 'degrade', maxBytes: verbatimBytes })
    assert.equal(exactFit.message, 'hi "🚀"\\nend')
    const oneByteTooSmall = tricky.toJSON({ overflow: 'degrade', maxBytes: verbatimBytes - 1 })
    assert.equal(oneByteTooSmall.message.endsWith('…'), true)
    assert.ok(encoder.encode(JSON.stringify(oneByteTooSmall)).byteLength <= verbatimBytes - 1)

    // 5. Tiny maxBytes that cannot fit even an empty message throws RangeError
    assert.throws(() => tricky.toJSON({ overflow: 'degrade', maxBytes: 16 }), RangeError)

    // 6. Invalid overflow option (including null) throws TypeError
    assert.throws(() => tricky.toJSON({ overflow: 'ignore' as never }), TypeError)
    assert.throws(() => tricky.toJSON({ overflow: null as never }), TypeError)

    // 7. Throwing detailPolicy (even a RangeError captured from another GError.stringify() call) propagates and is NEVER retried under overflow: 'degrade'
    let capturedStringifyRangeError: unknown
    try {
      JSON.stringify(new GError('x'.repeat(200)).toJSON({ maxBytes: 30 }))
    } catch (err) {
      capturedStringifyRangeError = err
    }
    assert.ok(capturedStringifyRangeError instanceof RangeError)

    let policyCalls = 0
    const oneDetail = new GError('one detail', {
      details: [{ typeUrl: 'a', value: '' }],
    })
    assert.throws(
      () =>
        oneDetail.toJSON({
          overflow: 'degrade',
          detailPolicy: () => {
            policyCalls += 1
            throw new RangeError('policy exploded')
          },
        }),
      /policy exploded/,
    )
    assert.equal(policyCalls, 1)

    assert.throws(
      () =>
        oneDetail.toJSON({
          overflow: 'degrade',
          detailPolicy: () => {
            throw capturedStringifyRangeError
          },
        }),
      (err) => err === capturedStringifyRangeError,
    )

    // 8. Throwing user cause getter (RangeError) propagates under overflow: 'degrade'
    const hostileCauseErr = new GError('hostile')
    Object.defineProperty(hostileCauseErr, 'cause', {
      get() {
        throw new RangeError('getter RangeError')
      },
    })
    assert.throws(() => hostileCauseErr.toJSON({ overflow: 'degrade' }), /getter RangeError/)

    // 9. Preserves inherited prototype getters and non-enumerable properties in SerializationOptions
    class CustomPolicy {
      get cause(): 'redact' {
        return 'redact'
      }
      detailPolicy(): undefined {
        return undefined
      }
    }
    const sensitive = new GError('public', {
      cause: 'secret',
      details: [{ typeUrl: 'type.googleapis.com/example.Secret', value: 'AQ==' }],
    })
    const policySnapshot = sensitive.toJSON(new CustomPolicy())
    assert.deepEqual(policySnapshot.cause, { kind: 'omitted', reason: 'redacted' })
    assert.deepEqual(policySnapshot.details, [])

    const nonEnumInvalid = Object.defineProperty({}, 'cause', { value: null })
    assert.throws(() => sensitive.toJSON(nonEnumInvalid as never), TypeError)
  })
})
