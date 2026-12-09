/**
 * Bidirectional `GError` <-> `ConnectError` adapter for ConnectRPC v2.
 *
 * Owns `toConnectError()` and `fromConnectError()` mapping canonical `Code`,
 * `ConnectError.rawMessage` (never the `[code]`-prefixed `message`), typed
 * details via `gerror-protobuf`, and native `cause` while keeping transport
 * `metadata` (`Headers`) isolated from error details.
 */

import { create, type DescMessage, type Registry, toBinary } from '@bufbuild/protobuf'
import { type Any, AnySchema, anyUnpack } from '@bufbuild/protobuf/wkt'
import { type Code as ConnectCode, ConnectError } from '@connectrpc/connect'
import { GError, type SerializationOptions } from 'gerror'
import {
  createGErrorRegistry,
  fromStatus,
  StatusSchema,
  toStatus,
} from 'gerror-protobuf'

type OutgoingDetail = {
  desc: DescMessage
  value: Record<string, unknown>
}

const defaultRegistry = createGErrorRegistry()

function typeNameFromUrl (typeUrl: string): string {
  const idx = typeUrl.lastIndexOf('/')
  return idx >= 0 ? typeUrl.slice(idx + 1) : typeUrl
}

function typeUrlFromName (typeName: string): string {
  return typeName.includes('/') ? typeName : `type.googleapis.com/${typeName}`
}

export interface ConnectErrorOptions extends SerializationOptions {
  readonly registry?: Registry
}

/**
 * Converts any `unknown` error into a `ConnectError` using `toStatus()`.
 *
 * Known Protobuf detail schemas registered in `options.registry` or
 * `createGErrorRegistry()` (including `gerror.v1.ErrorContext` and standard
 * `google.rpc.*` details) are unpacked into ConnectRPC `OutgoingDetail` entries.
 * Unregistered `Any` details are forwarded as raw `IncomingDetail` entries
 * (`type` + `value` bytes). Note: ConnectRPC detail entries carry Protobuf type
 * names without custom URL prefixes, so custom `typeUrl` prefixes normalize to
 * `type.googleapis.com/<typeName>` across a Connect hop.
 */
export function toConnectError (
  error: unknown,
  options?: ConnectErrorOptions,
): ConnectError {
  const gerror = error instanceof ConnectError ? fromConnectError(error) : GError.from(error)
  const status = toStatus(gerror, {
    ...options,
    overflow: options?.overflow === undefined ? 'degrade' : options.overflow,
  })
  const orderedDetails: Array<OutgoingDetail | { type: string; value: Uint8Array }> = []

  for (const any of status.details) {
    const typeName = typeNameFromUrl(any.typeUrl)
    const desc = options?.registry?.getMessage(typeName) ?? defaultRegistry.getMessage(typeName)
    if (desc !== undefined) {
      const unpacked = anyUnpack(any, desc)
      if (unpacked !== undefined) {
        orderedDetails.push({
          desc,
          value: unpacked as unknown as Record<string, unknown>,
        })
        continue
      }
    }
    orderedDetails.push({
      type: typeName,
      value: any.value,
    })
  }

  const connectError = new ConnectError(
    status.message,
    status.code as ConnectCode,
    undefined,
    [],
    'cause' in gerror ? gerror.cause : undefined,
  )
  for (const detail of orderedDetails) {
    connectError.details.push(detail)
  }
  return connectError
}

/**
 * Converts a `ConnectError` into a local `GError` instance.
 *
 * Uses `error.rawMessage` (not the formatted `[code] ...` message), maps both
 * `OutgoingDetail` and `IncomingDetail` entries into `google.rpc.Status`
 * details, and keeps `error.metadata` (`Headers`) isolated from error details.
 */
export function fromConnectError (error: ConnectError): GError {
  if (!(error instanceof ConnectError)) {
    throw new TypeError('fromConnectError() requires a ConnectError instance')
  }

  const details: Any[] = []
  for (const detail of error.details) {
    if ('desc' in detail) {
      const msg = create(detail.desc, detail.value)
      details.push(
        create(AnySchema, {
          typeUrl: `type.googleapis.com/${detail.desc.typeName}`,
          value: toBinary(detail.desc, msg),
        }),
      )
    } else {
      details.push(
        create(AnySchema, {
          typeUrl: typeUrlFromName(detail.type),
          value: detail.value,
        }),
      )
    }
  }

  const status = create(StatusSchema, {
    code: error.code,
    message: error.rawMessage,
    details,
  })

  const gerror = fromStatus(status)
  const data = gerror.toData({ diagnostics: 'include' })
  if (data.cause === undefined && error.cause !== undefined) {
    if (data.errors === undefined && data.diagnostics === undefined) {
      return new GError(gerror.message, {
        code: gerror.code,
        details: gerror.details,
        cause: error.cause,
      })
    }
    const causeData = GError.from(error.cause).toData({ diagnostics: 'include' })
    return GError.fromData({
      ...data,
      cause: { kind: 'error', error: causeData },
    })
  }
  return gerror
}
