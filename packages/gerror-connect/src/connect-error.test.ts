/**
 * Unit tests for `gerror-connect` (`toConnectError` and `fromConnectError`).
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { create, toBinary } from '@bufbuild/protobuf'
import { file_google_protobuf_empty } from '@bufbuild/protobuf/wkt'
import {
  Code as ConnectCode,
  ConnectError,
  createClient,
  createConnectRouter,
  createRouterTransport,
} from '@connectrpc/connect'
import { createUniversalHandlerClient } from '@connectrpc/connect/protocol'
import { createTransport as createConnectTransport } from '@connectrpc/connect/protocol-connect'
import { createTransport as createGrpcTransport } from '@connectrpc/connect/protocol-grpc'
import { createTransport as createGrpcWebTransport } from '@connectrpc/connect/protocol-grpc-web'
import { Code, GError } from 'gerror'
import {
  DebugInfoSchema,
  ErrorInfoSchema,
  fromStatus,
  packDetail,
  RetryInfoSchema,
  StatusSchema,
  toStatus,
} from 'gerror-protobuf'

import { fromConnectError, toConnectError } from './mod.ts'

describe('gerror-connect', () => {
  it('preserves canonical code, rawMessage, and registered details across toConnectError / fromConnectError', () => {
    const errorInfo = create(ErrorInfoSchema, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1' },
    })
    const gerr = new GError('puppet not ready', {
      code: Code.FailedPrecondition,
      details: [
        {
          typeUrl: `type.googleapis.com/${ErrorInfoSchema.typeName}`,
          value: Buffer.from(toBinary(ErrorInfoSchema, errorInfo)).toString('base64'),
        },
      ],
      cause: new GError('upstream timeout', { code: Code.DeadlineExceeded }),
    })

    const connectErr = toConnectError(gerr, { cause: 'include' })
    assert.equal(connectErr instanceof ConnectError, true)
    assert.equal(connectErr.code, ConnectCode.FailedPrecondition)
    assert.equal(connectErr.rawMessage, 'puppet not ready')
    assert.equal(connectErr.message, '[failed_precondition] puppet not ready')

    const restored = fromConnectError(connectErr)
    assert.equal(GError.isGError(restored), true)
    assert.equal(restored.code, Code.FailedPrecondition)
    assert.equal(restored.message, 'puppet not ready')
    assert.deepEqual(restored.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'p1' },
    })
    assert.equal(restored.details.length, 0)
    assert.equal(GError.isGError(restored.cause), true)
    assert.equal((restored.cause as GError).code, Code.DeadlineExceeded)

    // 17-entry metadata identity round-trips cleanly across ConnectError
    const seventeenMeta: Record<string, string> = {}
    for (let i = 0; i < 17; i += 1) {
      seventeenMeta[`k${i}`] = 'v'.repeat(500)
    }
    const seventeenErr = new GError('seventeen', {
      code: Code.InvalidArgument,
      info: { domain: 'wechaty.dev', reason: 'SEVENTEEN_ENTRIES', metadata: seventeenMeta },
    })
    const seventeenRestored = fromConnectError(toConnectError(seventeenErr))
    assert.deepEqual(seventeenRestored.info, seventeenErr.info)

    // ConnectError with local native cause preserves lifted info
    const localCauseErr = toConnectError(
      new GError('local-cause-info', {
        code: Code.FailedPrecondition,
        info: { domain: 'wechaty.dev', reason: 'LOCAL_CAUSE_INFO' },
      }),
    )
    localCauseErr.cause = new Error('local socket closed')
    const restoredLocalCause = fromConnectError(localCauseErr)
    assert.deepEqual(restoredLocalCause.info, {
      domain: 'wechaty.dev',
      reason: 'LOCAL_CAUSE_INFO',
    })
    assert.equal((restoredLocalCause.cause as Error).message, 'local socket closed')

    // Relaying through Connect with a deny detailPolicy removes lifted ErrorInfo
    const deniedConnect = toConnectError(fromConnectError(connectErr), {
      detailPolicy: () => undefined,
    })
    assert.equal(fromConnectError(deniedConnect).info, undefined)
    assert.equal(fromConnectError(deniedConnect).details.length, 0)

    // Replacement exceeding detail/typeUrl/maxBytes limits through toConnectError
    const liftedConnect = fromConnectError(connectErr)
    const oversizedVal = Buffer.alloc(16_385, 1).toString('base64')
    assert.throws(
      () =>
        toConnectError(liftedConnect, {
          overflow: 'throw',
          detailPolicy: () => ({
            typeUrl: 'type.googleapis.com/acme.v1.Huge',
            value: oversizedVal,
          }),
        }),
      RangeError,
    )
    assert.throws(
      () =>
        toConnectError(liftedConnect, {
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
        toConnectError(liftedConnect, {
          overflow: 'throw',
          maxBytes: 256,
          detailPolicy: () => ({
            typeUrl: 'type.googleapis.com/acme.v1.Big',
            value: Buffer.alloc(200, 1).toString('base64'),
          }),
        }),
      RangeError,
    )
    const degradedConnect = fromConnectError(
      toConnectError(liftedConnect, {
        maxBytes: 256,
        detailPolicy: () => ({
          typeUrl: 'type.googleapis.com/acme.v1.Big',
          value: Buffer.alloc(200, 1).toString('base64'),
        }),
      }),
    )
    assert.equal(degradedConnect.info, undefined)
    assert.equal(degradedConnect.details.length, 0)
  })

  it('handles incoming wire details, local ConnectError causes, and isolates metadata headers', () => {
    const incoming = new ConnectError('unauthorized', ConnectCode.Unauthenticated, {
      authorization: 'Bearer super-secret-token',
      cookie: 'session=abc',
    })
    const opaqueBytes = new Uint8Array([1, 2, 3, 4])
    incoming.details.push({
      type: 'acme.v1.CustomDetail',
      value: opaqueBytes,
    })

    const gerr = fromConnectError(incoming)
    assert.equal(gerr.code, Code.Unauthenticated)
    assert.equal(gerr.message, 'unauthorized')
    assert.equal(gerr.details.length, 1)
    assert.equal(gerr.details[0]?.typeUrl, 'type.googleapis.com/acme.v1.CustomDetail')

    // Ensure auth headers/cookies never leak into GErrorJSON
    const serialized = JSON.stringify(gerr.toJSON({ diagnostics: 'include' }))
    assert.equal(serialized.includes('super-secret-token'), false)
    assert.equal(serialized.includes('session=abc'), false)

    // Local ConnectError with native cause and OutgoingDetail
    const localCause = new Error('socket closed')
    const outgoing = new ConnectError(
      'unavailable',
      ConnectCode.Unavailable,
      undefined,
      [{ desc: RetryInfoSchema, value: create(RetryInfoSchema, { retryDelay: { seconds: 2n } }) }],
      localCause,
    )
    const fromOutgoing = fromConnectError(outgoing)
    assert.equal(fromOutgoing.code, Code.Unavailable)
    assert.equal(fromOutgoing.cause, localCause)
    assert.equal(fromOutgoing.details.length, 1)
  })

  it('supports cancellation, deadline, and rejects non-ConnectError input in fromConnectError', () => {
    const cancelled = toConnectError(new GError('aborted by caller', { code: Code.Cancelled }))
    assert.equal(cancelled.code, ConnectCode.Canceled)
    assert.equal(fromConnectError(cancelled).code, Code.Cancelled)

    const deadline = toConnectError(new GError('timed out', { code: Code.DeadlineExceeded }))
    assert.equal(deadline.code, ConnectCode.DeadlineExceeded)
    assert.equal(fromConnectError(deadline).code, Code.DeadlineExceeded)

    assert.throws(() => fromConnectError(new Error('plain') as never), TypeError)

    // Converting an existing ConnectError preserves its code and rawMessage
    const existing = new ConnectError('already connect', ConnectCode.NotFound)
    const reWrapped = toConnectError(existing)
    assert.equal(reWrapped.code, ConnectCode.NotFound)
    assert.equal(reWrapped.rawMessage, 'already connect')
  })

  it('supports unary terminal failures and streaming domain events + terminal failures over ConnectRPC', async () => {
    const emptySchema = file_google_protobuf_empty.messages[0]!
    const failUnaryMethod: Record<string, unknown> = {
      kind: 'rpc' as const,
      name: 'FailUnary',
      localName: 'failUnary',
      methodKind: 'unary' as const,
      input: emptySchema,
      output: emptySchema,
    }
    const streamEventsMethod: Record<string, unknown> = {
      kind: 'rpc' as const,
      name: 'StreamEvents',
      localName: 'streamEvents',
      methodKind: 'server_streaming' as const,
      input: emptySchema,
      output: StatusSchema,
    }
    const testService = {
      kind: 'service' as const,
      typeName: 'gerror.test.v1.TestService',
      name: 'TestService',
      methods: [failUnaryMethod, streamEventsMethod],
      method: {
        failUnary: failUnaryMethod,
        streamEvents: streamEventsMethod,
      },
    }
    failUnaryMethod['parent'] = testService
    streamEventsMethod['parent'] = testService

    const transport = createRouterTransport(({ service }) => {
      service(testService as never, {
        async failUnary() {
          throw toConnectError(
            new GError('unary failed', {
              code: Code.PermissionDenied,
              cause: new GError('missing scope', { code: Code.Unauthenticated }),
            }),
            { cause: 'include' },
          )
        },
        async *streamEvents() {
          // 1. Nonterminal domain GError event (stream continues)
          yield toStatus(new GError('domain warning', { code: Code.FailedPrecondition }))
          // 2. Terminal RPC failure (stream ends)
          throw toConnectError(new GError('stream down', { code: Code.Unavailable }))
        },
      })
    })

    const client = createClient(testService as never, transport) as {
      failUnary: (req: Record<string, never>) => Promise<unknown>
      streamEvents: (req: Record<string, never>) => AsyncIterable<ReturnType<typeof toStatus>>
    }

    await assert.rejects(
      () => client.failUnary({}),
      (err: unknown) => {
        const gerr = fromConnectError(err as ConnectError)
        assert.equal(gerr.code, Code.PermissionDenied)
        assert.equal(gerr.message, 'unary failed')
        assert.equal((gerr.cause as GError).code, Code.Unauthenticated)
        return true
      },
    )

    const receivedDomain: GError[] = []
    let terminal: GError | undefined
    try {
      for await (const statusMsg of client.streamEvents({})) {
        receivedDomain.push(fromStatus(statusMsg))
      }
    } catch (err) {
      terminal = fromConnectError(err as ConnectError)
    }

    assert.equal(receivedDomain.length, 1)
    assert.equal(receivedDomain[0]?.code, Code.FailedPrecondition)
    assert.equal(receivedDomain[0]?.message, 'domain warning')
    assert.equal(terminal?.code, Code.Unavailable)
    assert.equal(terminal?.message, 'stream down')
  })

  it('preserves ErrorContext omitted cause and aggregate errors when ConnectError also has a native cause', () => {
    const agg = GError.from(new AggregateError([new Error('m1')], 'agg'))
    const withOmittedCause = new GError('agg-root', {
      code: Code.Internal,
      cause: () => {},
    })
    const combinedData = {
      ...withOmittedCause.toJSON(),
      errors: agg.toJSON().errors,
    }
    const connectErr = toConnectError(GError.fromJSON(combinedData), { cause: 'include' })
    connectErr.cause = new Error('local connect cause')

    const restored = fromConnectError(connectErr)
    const restoredData = restored.toJSON()
    assert.deepEqual(restoredData.cause, { kind: 'omitted', reason: 'unsupported-value' })
    assert.equal(restoredData.errors?.length, 1)

    // When ConnectError has aggregate errors (no wire cause) + native cause, preserve both
    const aggConnect = toConnectError(agg)
    aggConnect.cause = new Error('local agg cause')
    const restoredAgg = fromConnectError(aggConnect)
    assert.equal(restoredAgg.toJSON().errors?.length, 1)
    assert.equal((restoredAgg.cause as GError).message, 'local agg cause')
  })

  it('forwards every detail as raw bytes and redacts the wire cause by default', () => {
    const err = new GError('raw details', {
      code: Code.InvalidArgument,
      cause: { field: 'email' },
      details: [packDetail(RetryInfoSchema, { retryDelay: { seconds: 1n } })],
    })
    const connectErr = toConnectError(err, { cause: 'include' })
    // No schema registry: every ConnectRPC detail is a raw { type, value } entry
    assert.equal(
      connectErr.details.every((d) => !('desc' in d)),
      true,
    )
    const restored = fromConnectError(connectErr)
    assert.equal(restored.code, Code.InvalidArgument)
    assert.equal(restored.message, 'raw details')
    assert.deepEqual(restored.cause, { field: 'email' })
    assert.deepEqual(restored.details, err.details)

    // Default toConnectError() redacts wire cause while preserving local connectError.cause
    const dbCause = new Error('database detail')
    const defaultConnect = toConnectError(
      new GError('Save failed', { code: Code.Unavailable, cause: dbCause }),
    )
    assert.equal(defaultConnect.cause, dbCause)
    assert.deepEqual(fromConnectError(defaultConnect).toJSON().cause, {
      kind: 'omitted',
      reason: 'redacted',
    })
  })

  it('forwards unregistered unknown Any detail bytes across ConnectRPC wire hops', async () => {
    const emptySchema = file_google_protobuf_empty.messages[0]!
    const hopMethod: Record<string, unknown> = {
      kind: 'rpc' as const,
      name: 'FailUnknown',
      localName: 'failUnknown',
      methodKind: 'unary' as const,
      input: emptySchema,
      output: emptySchema,
    }
    const svc = {
      kind: 'service' as const,
      typeName: 'gerror.test.v1.UnknownDetailService',
      name: 'UnknownDetailService',
      methods: [hopMethod],
      method: { failUnknown: hopMethod },
    }
    hopMethod['parent'] = svc

    const origin = new GError('gateway fail', {
      code: Code.Unavailable,
      details: [
        { typeUrl: 'type.googleapis.com/acme.CustomFirst', value: 'AQI=' },
        packDetail(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'RATE_LIMITED' }),
        { typeUrl: 'type.googleapis.com/acme.CustomFirst', value: 'BQYH' },
        packDetail(DebugInfoSchema, { detail: 'gerror.v1.stack', stackEntries: ['opaque:1'] }),
        { typeUrl: 'type.googleapis.com/acme.CustomLast', value: 'BAM=' },
      ],
    })
    // Opaque user details (all but the lifted ErrorInfo) must survive byte for byte, in order,
    // including repeated details of the same type and a DebugInfo carrying the retired 2.x tag
    const opaqueDetails = origin.details.filter((d) => !d.typeUrl.endsWith('/google.rpc.ErrorInfo'))

    const hop1Transport = createRouterTransport(({ service }) => {
      service(svc as never, {
        async failUnknown() {
          throw toConnectError(origin)
        },
      })
    })
    const hop1Client = createClient(svc as never, hop1Transport) as {
      failUnknown: (req: Record<string, never>) => Promise<unknown>
    }

    const hop2Transport = createRouterTransport(({ service }) => {
      service(svc as never, {
        async failUnknown() {
          try {
            await hop1Client.failUnknown({})
          } catch (err) {
            throw toConnectError(fromConnectError(err as ConnectError))
          }
          return {}
        },
      })
    })
    const hop2Client = createClient(svc as never, hop2Transport) as {
      failUnknown: (req: Record<string, never>) => Promise<unknown>
    }

    await assert.rejects(
      () => hop2Client.failUnknown({}),
      (err: unknown) => {
        const gerr = fromConnectError(err as ConnectError)
        assert.equal(gerr.code, Code.Unavailable)
        assert.deepEqual(gerr.info, {
          domain: 'wechaty.dev',
          reason: 'RATE_LIMITED',
        })
        assert.deepEqual(gerr.details, opaqueDetails)
        return true
      },
    )

    // Parametrized across Connect, gRPC, and gRPC-Web protocols
    const protocols = [
      { name: 'connect', createTransport: createConnectTransport },
      { name: 'grpc', createTransport: createGrpcTransport },
      { name: 'grpc-web', createTransport: createGrpcWebTransport },
    ] as const
    for (const proto of protocols) {
      const router1 = createConnectRouter({ connect: true, grpc: true, grpcWeb: true })
      router1.service(svc as never, {
        async failUnknown() {
          throw toConnectError(origin)
        },
      })
      const baseTransportOpts = {
        baseUrl: 'http://in-memory.local',
        useBinaryFormat: true,
        interceptors: [],
        acceptCompression: [],
        sendCompression: null,
        compressMinBytes: 1024,
        readMaxBytes: 0xffffffff,
        writeMaxBytes: 0xffffffff,
      }
      const transport1 = proto.createTransport({
        ...baseTransportOpts,
        httpClient: createUniversalHandlerClient(router1.handlers),
      })
      const client1 = createClient(svc as never, transport1) as {
        failUnknown: (req: Record<string, never>) => Promise<unknown>
      }

      const router2 = createConnectRouter({ connect: true, grpc: true, grpcWeb: true })
      router2.service(svc as never, {
        async failUnknown() {
          try {
            await client1.failUnknown({})
          } catch (err) {
            throw toConnectError(fromConnectError(err as ConnectError))
          }
          return {}
        },
      })
      const transport2 = proto.createTransport({
        ...baseTransportOpts,
        httpClient: createUniversalHandlerClient(router2.handlers),
      })
      const client2 = createClient(svc as never, transport2) as {
        failUnknown: (req: Record<string, never>) => Promise<unknown>
      }

      await assert.rejects(
        () => client2.failUnknown({}),
        (err: unknown) => {
          const gerr = fromConnectError(err as ConnectError)
          assert.equal(gerr.code, Code.Unavailable, `${proto.name} code`)
          assert.deepEqual(gerr.info, { domain: 'wechaty.dev', reason: 'RATE_LIMITED' })
          assert.deepEqual(
            gerr.details,
            opaqueDetails,
            `${proto.name} opaque detail bytes and order`,
          )
          return true
        },
      )
    }
  })

  it('defaults to overflow: degrade in toConnectError() and supports overflow: throw', () => {
    const huge = new GError('m'.repeat(9000), {
      code: Code.ResourceExhausted,
      cause: { retry: true },
    })
    const degraded = toConnectError(huge)
    assert.equal(degraded.code, Code.ResourceExhausted as unknown as ConnectCode)
    assert.equal(degraded.rawMessage.endsWith('…'), true)

    const degradedUndef = toConnectError(huge, { overflow: undefined })
    assert.equal(degradedUndef.code, Code.ResourceExhausted as unknown as ConnectCode)

    assert.throws(() => toConnectError(huge, { overflow: 'throw' }), RangeError)
    assert.throws(() => toConnectError(huge, { overflow: null as never }), TypeError)
  })

  it('supports fromConnectError(..., { onInvalid: fallback }) with strict defaults', () => {
    const encoder = new TextEncoder()

    // 1. Option and input validation in both modes
    assert.throws(() => fromConnectError('not-connect' as never), TypeError)
    assert.throws(
      () => fromConnectError('not-connect' as never, { onInvalid: 'fallback' }),
      TypeError,
    )
    assert.throws(
      () => fromConnectError(new ConnectError('ok', 2 as ConnectCode), null as never),
      TypeError,
    )
    assert.throws(
      () =>
        fromConnectError(new ConnectError('ok', 2 as ConnectCode), { onInvalid: null as never }),
      TypeError,
    )
    assert.throws(
      () =>
        fromConnectError(new ConnectError('ok', 2 as ConnectCode), {
          onInvalid: 'ignore' as never,
        }),
      TypeError,
    )

    // 2. Valid input produces identical output in strict and fallback modes
    const validErr = toConnectError(
      new GError('valid connect failure', {
        code: Code.NotFound,
        details: [{ typeUrl: 'type.googleapis.com/acme.Valid', value: 'AQID' }],
      }),
    )
    const strictValid = fromConnectError(validErr)
    const fallbackValid = fromConnectError(validErr, { onInvalid: 'fallback' })
    assert.deepEqual(
      fallbackValid.toJSON({ diagnostics: 'include' }),
      strictValid.toJSON({ diagnostics: 'include' }),
    )

    // 3. Distinguishing test: 1 valid detail + 1 malformed ErrorContext throws in strict, drops ALL details in fallback
    const mixedInvalid = new ConnectError(
      'partial failure',
      Code.Unavailable as unknown as ConnectCode,
    )
    mixedInvalid.details.push({
      type: 'acme.Valid',
      value: new Uint8Array([1, 2, 3]),
    })
    mixedInvalid.details.push({
      type: 'gerror.v1.ErrorContext',
      value: new Uint8Array([0xff, 0xff]),
    })
    assert.throws(() => fromConnectError(mixedInvalid), TypeError)
    assert.throws(() => fromConnectError(mixedInvalid, { onInvalid: undefined }), TypeError)

    const mixedFallback = fromConnectError(mixedInvalid, { onInvalid: 'fallback' })
    assert.equal(mixedFallback.code, Code.Unavailable)
    assert.equal(mixedFallback.message, 'partial failure')
    assert.deepEqual(mixedFallback.details, [])
    assert.equal(mixedFallback.cause, undefined)
    assert.equal(mixedFallback.diagnostics, undefined)
    assert.equal(mixedFallback.toJSON({ diagnostics: 'include' }).diagnostics, undefined)
    assert.doesNotThrow(() => mixedFallback.toJSON())

    // 4. Oversized multi-byte UTF-8 rawMessage and noncanonical code are bounded/normalized
    const hugeRaw = new ConnectError('😀'.repeat(3000), 999 as ConnectCode)
    assert.throws(() => fromConnectError(hugeRaw), RangeError)

    const boundedFallback = fromConnectError(hugeRaw, { onInvalid: 'fallback' })
    assert.equal(boundedFallback.code, Code.Unknown)
    assert.equal(boundedFallback.message.endsWith('…'), true)
    assert.ok(encoder.encode(boundedFallback.message).byteLength <= 8192)
    assert.deepEqual(boundedFallback.details, [])
    assert.equal(boundedFallback.cause, undefined)
    assert.doesNotThrow(() => boundedFallback.toJSON())

    // 5. Caller-owned getter exceptions (even TypeError/RangeError sentinels) propagate in fallback mode
    for (const sentinel of [
      new TypeError('top-level TypeError sentinel'),
      new RangeError('top-level RangeError sentinel'),
      new Error('unexpected getter failure'),
    ]) {
      const hostileConnect = new ConnectError('hostile', Code.Internal as unknown as ConnectCode)
      Object.defineProperty(hostileConnect, 'details', {
        get() {
          throw sentinel
        },
      })
      assert.throws(
        () => fromConnectError(hostileConnect, { onInvalid: 'fallback' }),
        (err) => err === sentinel,
      )
    }

    for (const sentinel of [
      new TypeError('detail-field TypeError sentinel'),
      new RangeError('detail-field RangeError sentinel'),
    ]) {
      const hostileDetailConnect = new ConnectError(
        'hostile detail',
        Code.Internal as unknown as ConnectCode,
      )
      hostileDetailConnect.details.push({
        get type() {
          throw sentinel
        },
        value: new Uint8Array([1]),
      } as never)
      assert.throws(
        () => fromConnectError(hostileDetailConnect, { onInvalid: 'fallback' }),
        (err) => err === sentinel,
      )
    }
  })

  it('relays malformed upstream ConnectError safely under default degrade and stays strict under overflow: throw', async () => {
    const emptySchema = file_google_protobuf_empty.messages[0]!
    const relayMethod: Record<string, unknown> = {
      kind: 'rpc' as const,
      name: 'Relay',
      localName: 'relay',
      methodKind: 'unary' as const,
      input: emptySchema,
      output: emptySchema,
    }
    const svc = {
      kind: 'service' as const,
      typeName: 'acme.RelayService',
      name: 'RelayService',
      methods: [relayMethod],
      method: { relay: relayMethod },
    }
    relayMethod['parent'] = svc

    const upstreamClient = createClient(
      svc as never,
      createRouterTransport(({ service }) => {
        service(svc as never, {
          relay() {
            const badUpstream = new ConnectError(
              'upstream unavailable',
              Code.Unavailable as unknown as ConnectCode,
            )
            badUpstream.details.push({
              type: 'acme.Valid',
              value: new Uint8Array([1, 2, 3]),
            })
            badUpstream.details.push({
              type: 'gerror.v1.ErrorContext',
              value: new Uint8Array([0xff, 0xff]),
            })
            throw badUpstream
          },
        })
      }),
    ) as { relay: (req: Record<string, never>) => Promise<unknown> }

    // 1. Default overflow: 'degrade' relays upstream code & message with empty details (no "premature EOF" leak)
    const degradeClient = createClient(
      svc as never,
      createRouterTransport(({ service }) => {
        service(svc as never, {
          async relay() {
            try {
              await upstreamClient.relay({})
            } catch (err) {
              throw toConnectError(err)
            }
            return {}
          },
        })
      }),
    ) as { relay: (req: Record<string, never>) => Promise<unknown> }

    await assert.rejects(
      () => degradeClient.relay({}),
      (err: unknown) => {
        assert.ok(err instanceof ConnectError)
        assert.equal(err.details.length, 0)
        const gerr = fromConnectError(err)
        assert.equal(gerr.code, Code.Unavailable)
        assert.equal(gerr.message, 'upstream unavailable')
        assert.equal(gerr.message.includes('premature EOF'), false)
        assert.deepEqual(gerr.details, [])
        return true
      },
    )

    // 1b. Relay with diagnostics: 'include' must NOT emit the relay server's own stack
    const degradeDiagClient = createClient(
      svc as never,
      createRouterTransport(({ service }) => {
        service(svc as never, {
          async relay() {
            try {
              await upstreamClient.relay({})
            } catch (err) {
              throw toConnectError(err, { diagnostics: 'include' })
            }
            return {}
          },
        })
      }),
    ) as { relay: (req: Record<string, never>) => Promise<unknown> }

    await assert.rejects(
      () => degradeDiagClient.relay({}),
      (err: unknown) => {
        assert.ok(err instanceof ConnectError)
        assert.equal(err.details.length, 0)
        const gerr = fromConnectError(err)
        assert.equal(gerr.code, Code.Unavailable)
        assert.equal(gerr.message, 'upstream unavailable')
        assert.equal(gerr.toJSON({ diagnostics: 'include' }).diagnostics, undefined)
        return true
      },
    )

    // 2. Explicit overflow: 'throw' keeps strict inbound decode on relay
    const strictClient = createClient(
      svc as never,
      createRouterTransport(({ service }) => {
        service(svc as never, {
          async relay() {
            try {
              await upstreamClient.relay({})
            } catch (err) {
              throw toConnectError(err, { overflow: 'throw' })
            }
            return {}
          },
        })
      }),
    ) as { relay: (req: Record<string, never>) => Promise<unknown> }

    await assert.rejects(
      () => strictClient.relay({}),
      (err: unknown) =>
        err instanceof ConnectError &&
        err.code === (Code.Internal as unknown as ConnectCode) &&
        err.rawMessage === 'internal error',
    )

    // 3. Invalid options throw TypeError and caller-thrown getter sentinels propagate by identity in both modes
    assert.throws(() => toConnectError(new Error('x'), null as never), TypeError)
    assert.throws(() => toConnectError(new Error('x'), { overflow: 'bad' as never }), TypeError)
    assert.throws(() => toConnectError(new Error('x'), { cause: 'bad' as never }), TypeError)

    for (const sentinel of [
      new TypeError('relay getter TypeError'),
      new RangeError('relay getter RangeError'),
    ]) {
      const hostileConnect = new ConnectError('hostile', Code.Internal as unknown as ConnectCode)
      Object.defineProperty(hostileConnect, 'details', {
        get() {
          throw sentinel
        },
      })
      assert.throws(
        () => toConnectError(hostileConnect),
        (err) => err === sentinel,
      )
      assert.throws(
        () => toConnectError(hostileConnect, { overflow: 'throw' }),
        (err) => err === sentinel,
      )
    }
  })

  it('maps non-GError inputs to Code.Internal "internal error" without leaking wire context', () => {
    const rawErr = new Error('secret db password')
    const mapped = toConnectError(rawErr, { diagnostics: 'include' })
    assert.equal(mapped.code, Code.Internal as unknown as ConnectCode)
    assert.equal(mapped.rawMessage, 'internal error')
    assert.equal(mapped.details.length, 0)
    assert.equal(mapped.cause, rawErr)

    // Re-relaying through middleware must not promote local-only cause or stack to wire details
    const relayed = toConnectError(mapped, { diagnostics: 'include' })
    assert.equal(relayed.code, Code.Internal as unknown as ConnectCode)
    assert.equal(relayed.rawMessage, 'internal error')
    assert.equal(relayed.details.length, 0)
    assert.equal(relayed.cause, rawErr)

    // Upstream ConnectError precedence runs before the non-GError Internal fallback
    const upstream = new ConnectError('upstream down', Code.Unavailable as unknown as ConnectCode)
    const relayedUpstream = toConnectError(upstream)
    assert.equal(relayedUpstream.code, Code.Unavailable as unknown as ConnectCode)
    assert.equal(relayedUpstream.rawMessage, 'upstream down')

    // Relaying a ConnectError with wire ErrorContext cause (and no local .cause) preserves decoded wire cause on .cause
    const withWireCause = toConnectError(
      new GError('outer', { code: Code.Unavailable, cause: new Error('inner wire cause') }),
      { cause: 'include' },
    )
    const wireOnlyUpstream = new ConnectError(
      withWireCause.rawMessage,
      withWireCause.code,
      undefined,
      [],
    )
    wireOnlyUpstream.details.push(...withWireCause.details)
    assert.equal(wireOnlyUpstream.cause, undefined)
    const relayedWireCause = toConnectError(wireOnlyUpstream)
    assert.equal(GError.isGError(relayedWireCause.cause), true)
    assert.equal((relayedWireCause.cause as GError).message, 'inner wire cause')

    const mappedStr = toConnectError('internal stack leak')
    assert.equal(mappedStr.code, Code.Internal as unknown as ConnectCode)
    assert.equal(mappedStr.rawMessage, 'internal error')
    assert.equal(mappedStr.details.length, 0)
    assert.equal(mappedStr.cause, 'internal stack leak')

    // Wire cause short-circuits before reading ConnectError.cause getter; local attachment reads it once
    let wireCauseCalls = 0
    const wireWins = new ConnectError('wire wins', Code.Internal as unknown as ConnectCode)
    wireWins.details.push(...withWireCause.details)
    Object.defineProperty(wireWins, 'cause', {
      get() {
        wireCauseCalls += 1
        throw new Error('local getter must not run when wire cause exists')
      },
    })
    assert.equal((fromConnectError(wireWins).cause as GError).message, 'inner wire cause')
    assert.equal(wireCauseCalls, 0)

    let localReads = 0
    const noWireCause = new ConnectError('local fallback', Code.Internal as unknown as ConnectCode)
    Object.defineProperty(noWireCause, 'cause', {
      get() {
        localReads += 1
        return 'local-once'
      },
    })
    assert.equal(fromConnectError(noWireCause).cause, 'local-once')
    assert.equal(localReads, 1)
  })

  it('treats a malformed ErrorContext as a TypeError in strict mode and degrades it under fallback', () => {
    for (const value of [Uint8Array.of(0x0c), Uint8Array.of(0x0a, 0x05, 0x01)]) {
      const malformed = new ConnectError('upstream failed', ConnectCode.Unavailable)
      malformed.details.push({ type: 'gerror.v1.ErrorContext', value })
      assert.throws(
        () => fromConnectError(malformed),
        (err: unknown) =>
          err instanceof TypeError && err.message === 'Malformed gerror.v1.ErrorContext detail',
      )
      const degraded = fromConnectError(malformed, { onInvalid: 'fallback' })
      assert.equal(degraded.code, Code.Unavailable)
      assert.equal(degraded.message, 'upstream failed')
      assert.deepEqual(degraded.details, [])
    }
  })
})
