/**
 * Unit tests for defensive `GError.from()` normalization.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Code, GError } from './mod.ts'

describe('GError.from()', () => {
  it('returns an existing GError instance unchanged (idempotent)', () => {
    const original = new GError('already gerror', { code: Code.NotFound })
    assert.equal(GError.from(original), original)
  })

  it('normalizes native Error and AggregateError without inferring RPC code', () => {
    const cause = new Error('inner')
    const nativeErr = Object.assign(new TypeError('bad input'), { code: 'ENOENT', cause })
    const gerr = GError.from(nativeErr)

    assert.equal(GError.isGError(gerr), true)
    assert.equal(gerr.code, Code.Unknown)
    assert.equal(gerr.message, 'bad input')
    assert.equal(gerr.cause, nativeErr)
    assert.equal((gerr.cause as Error).cause, cause)
    assert.equal(gerr.diagnostics, undefined)

    const agg = new AggregateError([new Error('a'), new Error('b')], 'multiple')
    const gAgg = GError.from(agg)
    assert.equal(gAgg.code, Code.Unknown)
    assert.equal(gAgg.message, 'multiple')

    const emptyMsgErr = new RangeError('')
    Object.defineProperty(emptyMsgErr, 'message', { value: undefined })
    assert.equal(GError.from(emptyMsgErr).message, 'RangeError')
  })

  it('normalizes strings, numbers, booleans, null, undefined, symbols, bigints, and functions', () => {
    assert.equal(GError.from('boom').message, 'boom')
    assert.equal(GError.from(404).message, '404')
    assert.equal(GError.from(false).message, 'false')
    assert.equal(GError.from(null).message, 'Unknown error (null)')
    assert.equal(GError.from(undefined).message, 'Unknown error (undefined)')
    assert.equal(GError.from(Symbol('sym')).message, 'Unknown error (Symbol(sym))')
    assert.equal(GError.from(42n).message, 'Unknown error (bigint: 42)')

    const longBigInt = BigInt(`1${'0'.repeat(600)}`)
    const bounded = GError.from(longBigInt)
    assert.equal(bounded.message.endsWith('...'), true)
    assert.equal(bounded.message.length <= 515, true)

    function namedFn() {}
    assert.equal(GError.from(namedFn).message, 'Unknown error (function: namedFn)')
    assert.equal(GError.from(() => {}).message, 'Unknown error (function)')
  })

  it('normalizes plain objects, throwing getters, and cyclic causes safely', () => {
    const plain = { code: 'EACCES', message: 'denied', cause: 'disk' }
    const fromPlain = GError.from(plain)
    assert.equal(fromPlain.code, Code.Unknown)
    assert.equal(fromPlain.message, 'denied')
    assert.equal(fromPlain.cause, 'disk')

    const nonStringMsg = { message: 123 }
    assert.equal(GError.from(nonStringMsg).message, '123')

    const noMsg = { foo: 'bar' }
    assert.equal(GError.from(noMsg).message, 'Unknown error (object)')

    const hostile = {
      get message() {
        throw new Error('getter exploded')
      },
      get cause() {
        throw new Error('cause getter exploded')
      },
    }
    const fromHostile = GError.from(hostile)
    assert.equal(fromHostile.code, Code.Unknown)
    assert.equal(fromHostile.message, 'Unknown error (object)')
    assert.equal('cause' in fromHostile, false)

    const cyclic: { message: string; cause?: unknown } = { message: 'loop' }
    cyclic.cause = cyclic
    const fromCyclic = GError.from(cyclic)
    assert.equal(fromCyclic.message, 'loop')
    assert.equal(GError.isGError(fromCyclic.cause), true)
    assert.equal((fromCyclic.cause as GError).message, 'Unknown error (cyclic cause)')

    // Revoked Proxy and throwing getPrototypeOf trap do not crash GError.from()
    const { proxy: revoked, revoke } = Proxy.revocable({}, {})
    revoke()
    assert.equal(GError.from(revoked).code, Code.Unknown)

    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap')
        },
      },
    )
    assert.equal(GError.from(throwingProtoProxy).code, Code.Unknown)
  })

  it('maps native AbortError and TimeoutError to Cancelled and DeadlineExceeded', async () => {
    const controller = new AbortController()
    controller.abort()
    const fromAbortSignal = GError.from(controller.signal.reason)
    assert.equal(fromAbortSignal.code, Code.Cancelled)
    assert.equal(fromAbortSignal.cause, controller.signal.reason)
    assert.equal(fromAbortSignal.diagnostics, undefined)

    const timeoutSignal = AbortSignal.timeout(1)
    await new Promise<void>((resolve) => {
      timeoutSignal.addEventListener('abort', () => resolve(), { once: true })
    })
    const fromTimeoutSignal = GError.from(timeoutSignal.reason)
    assert.equal(fromTimeoutSignal.code, Code.DeadlineExceeded)
    assert.equal(fromTimeoutSignal.cause, timeoutSignal.reason)

    // Real Node timers/promises AbortError (not instanceof DOMException)
    if (typeof process !== 'undefined' && process.versions?.node) {
      const { setTimeout: delay } = await import('node:timers/promises')
      const c = new AbortController()
      c.abort()
      await assert.rejects(
        () => delay(50, undefined, { signal: c.signal }),
        (err: unknown) => {
          const g = GError.from(err)
          assert.equal(g.code, Code.Cancelled)
          assert.equal(g.cause, err)
          return true
        },
      )

      const vm = await import('node:vm')
      const foreignAbort = vm.runInNewContext(
        'Object.assign(new Error("vm abort"), { name: "AbortError" })',
      )
      const normalizedForeignAbort = GError.from(foreignAbort)
      assert.equal(normalizedForeignAbort.code, Code.Cancelled)
      const serializedForeignAbort = normalizedForeignAbort.toJSON({ diagnostics: 'include' })
      assert.equal(serializedForeignAbort.cause?.kind, 'error')
      if (serializedForeignAbort.cause?.kind === 'error') {
        assert.equal(serializedForeignAbort.cause.error.diagnostics?.name, 'AbortError')
      }
      const foreignTimeout = vm.runInNewContext(
        'Object.assign(new Error("vm timeout"), { name: "TimeoutError" })',
      )
      assert.equal(GError.from(foreignTimeout).code, Code.DeadlineExceeded)
    }

    // AggregateError uses intrinsic array iteration so custom [Symbol.iterator] on .errors cannot substitute members
    const customArr = [new Error('actual')]
    Object.defineProperty(customArr, Symbol.iterator, {
      value: function* () {
        yield new Error('substitute')
      },
    })
    const aggWithCustomIter = new AggregateError([], 'agg')
    Object.defineProperty(aggWithCustomIter, 'errors', { value: customArr })
    assert.equal(GError.from(aggWithCustomIter).errors?.[0]?.message, 'actual')

    // Other DOMException names stay Unknown
    assert.equal(GError.from(new DOMException('missing', 'NotFoundError')).code, Code.Unknown)

    // Object.create(Error.prototype) and Proxy(Error) are not Error.isError and take object path
    const protoOnly = Object.assign(Object.create(Error.prototype), {
      name: 'AbortError',
      message: 'proto',
    })
    assert.equal(GError.from(protoOnly).code, Code.Unknown)
    const proxied = new Proxy(new DOMException('p', 'AbortError'), {})
    assert.equal(GError.from(proxied).code, Code.Unknown)
  })
})
