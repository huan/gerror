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
import { Code, GError, type SerializationOptions } from 'gerror'
import { DEFAULT_MAX_MESSAGE_BYTES } from 'gerror/limits'
import { createGErrorRegistry, fromStatus, StatusSchema, toStatus } from 'gerror-protobuf'

type OutgoingDetail = {
  desc: DescMessage
  value: Record<string, unknown>
}

const defaultRegistry = createGErrorRegistry()
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

function boundUtf8Message(message: string, maxBytes: number): string {
  const bytes = textEncoder.encode(message)
  if (bytes.byteLength <= maxBytes) {
    return message
  }
  let end = Math.max(0, maxBytes - 3)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${textDecoder.decode(bytes.subarray(0, end))}…`
}

function typeNameFromUrl(typeUrl: string): string {
  const idx = typeUrl.lastIndexOf('/')
  return idx >= 0 ? typeUrl.slice(idx + 1) : typeUrl
}

function typeUrlFromName(typeName: string): string {
  return typeName.includes('/') ? typeName : `type.googleapis.com/${typeName}`
}

function isCanonicalCode(code: unknown): code is Code {
  return typeof code === 'number' && Number.isInteger(code) && code >= 1 && code <= 16
}

export interface ConnectErrorOptions extends SerializationOptions {
  readonly registry?: Registry
}

export interface FromConnectErrorOptions {
  readonly onInvalid?: 'throw' | 'fallback'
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
 *
 * Defaults `overflow` to `'degrade'` and `cause` to `'redact'` (emitting
 * `{ kind: 'omitted', reason: 'redacted' }` on the wire unless `{ cause: 'include' }`
 * is explicitly passed; local `connectError.cause` is still preserved).
 *
 * Non-`GError`, non-`ConnectError` inputs are mapped to `Code.Internal` with
 * message `'internal error'` on the wire (using origin-free `GError.fromData`
 * so no local stack leaks even under `{ diagnostics: 'include' }`) and the
 * original value attached locally as `connectError.cause`.
 *
 * When `error` is an existing `ConnectError`, only wire state is relayed
 * (process-local `ConnectError.cause` is kept local and never sent over the
 * wire); inbound decoding uses
 * `onInvalid: 'fallback'` under effective `overflow: 'degrade'` (the default)
 * and `onInvalid: 'throw'` under `{ overflow: 'throw' }`. Gateways requiring
 * strict intake with degraded outbound sizing should compose
 * `toConnectError(fromConnectError(upstream), options)`.
 */
export function toConnectError(error: unknown, options?: ConnectErrorOptions): ConnectError {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('toConnectError() options must be an object')
  }
  const effectiveOverflow = options?.overflow === undefined ? 'degrade' : options.overflow
  if (effectiveOverflow !== 'throw' && effectiveOverflow !== 'degrade') {
    throw new TypeError(`Invalid overflow option: ${String(effectiveOverflow)}`)
  }
  const effectiveCause = options?.cause === undefined ? 'redact' : options.cause
  if (effectiveCause !== 'redact' && effectiveCause !== 'include') {
    throw new TypeError(`Invalid cause option: ${String(effectiveCause)}`)
  }
  const isConnect = error instanceof ConnectError
  const isRawNonGError = !isConnect && !GError.isGError(error)
  const gerror = isConnect
    ? fromConnectErrorInternal(
        error,
        {
          onInvalid: effectiveOverflow === 'degrade' ? 'fallback' : 'throw',
        },
        false,
      )
    : GError.isGError(error)
      ? error
      : GError.fromJSON({
          version: 1,
          code: Code.Internal,
          message: 'internal error',
          details: [],
        })
  const status = toStatus(gerror, {
    ...options,
    overflow: effectiveOverflow,
    cause: effectiveCause,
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
    isRawNonGError
      ? error
      : isConnect
        ? error.cause !== undefined
          ? error.cause
          : 'cause' in gerror
            ? gerror.cause
            : undefined
        : 'cause' in gerror
          ? gerror.cause
          : undefined,
  )
  for (const detail of orderedDetails) {
    connectError.details.push(detail)
  }
  return connectError
}

/** Internal `fromConnectError` helper allowing wire-only relay without local `ConnectError.cause`. */
function fromConnectErrorInternal(
  error: ConnectError,
  options: FromConnectErrorOptions | undefined,
  includeLocalCause: boolean,
): GError {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('fromConnectError() options must be an object')
  }
  const onInvalid = options?.onInvalid === undefined ? 'throw' : options.onInvalid
  if (onInvalid !== 'throw' && onInvalid !== 'fallback') {
    throw new TypeError(`Invalid onInvalid option: ${String(onInvalid)}`)
  }
  if (!(error instanceof ConnectError)) {
    throw new TypeError('fromConnectError() requires a ConnectError instance')
  }

  // Snapshot caller-owned properties and convert outgoing/incoming entries
  // before entering the inbound decode fallback boundary.
  const rawCode = error.code
  const rawMessage = error.rawMessage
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
    code: rawCode,
    message: rawMessage,
    details,
  })

  let gerror: GError
  try {
    gerror = fromStatus(status)
  } catch (err) {
    if (onInvalid === 'fallback' && (err instanceof TypeError || err instanceof RangeError)) {
      const safeCode = isCanonicalCode(rawCode) ? rawCode : Code.Unknown
      const boundedSource = typeof rawMessage === 'string' ? rawMessage : ''
      return GError.fromJSON({
        version: 1,
        code: safeCode,
        message: boundUtf8Message(boundedSource, DEFAULT_MAX_MESSAGE_BYTES),
        details: [],
      })
    }
    throw err
  }

  if (includeLocalCause) {
    const data = GError.prototype.toJSON.call(gerror, { diagnostics: 'include', overflow: 'throw' })
    if (data.cause === undefined) {
      const localCause = error.cause
      if (localCause !== undefined) {
        if (data.errors === undefined && data.diagnostics === undefined) {
          return new GError(gerror.message, {
            code: gerror.code,
            ...(gerror.info !== undefined ? { info: gerror.info } : {}),
            details: gerror.details,
            cause: localCause,
          })
        }
        const causeData = GError.prototype.toJSON.call(GError.from(localCause), {
          diagnostics: 'include',
        })
        return GError.fromJSON({
          ...data,
          cause: { kind: 'error', error: causeData },
        })
      }
    }
  }
  return gerror
}

/**
 * Converts a `ConnectError` into a local `GError` instance.
 *
 * Uses `error.rawMessage` (not the formatted `[code] ...` message), maps both
 * `OutgoingDetail` and `IncomingDetail` entries into `google.rpc.Status`
 * details, and keeps `error.metadata` (`Headers`) isolated from error details.
 *
 * Defaults to strict validation (`onInvalid: 'throw'`). When `onInvalid: 'fallback'`
 * is specified, inbound `TypeError` / `RangeError` decode failures fall back to a
 * bounded `GError` preserving any valid canonical `Code` (otherwise `Code.Unknown`),
 * bounding `rawMessage` to `DEFAULT_MAX_MESSAGE_BYTES`, dropping all details, and
 * omitting remote diagnostics/cause as well as the local validation error.
 * Caller-owned property/getter errors and local `error.cause` attachment remain
 * outside the inbound fallback scope.
 */
export function fromConnectError(error: ConnectError, options?: FromConnectErrorOptions): GError {
  return fromConnectErrorInternal(error, options, true)
}
