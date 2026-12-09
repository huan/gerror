/**
 * Portable Protobuf detail, Base64, and `google.protobuf.Value` helpers.
 *
 * Owns RFC 4648 Base64 byte conversion using `Uint8Array` (no Node `Buffer`),
 * `ErrorDetail` <-> `google.protobuf.Any` conversion preserving unknown bytes,
 * bounded `JsonValue` <-> `google.protobuf.Value` conversion, and the single
 * rule for lifting a legacy `google.rpc.ErrorInfo` detail into `GErrorInfo`
 * (shared by `fromStatus()` and `upgradeJSON()`).
 */

import {
  create,
  type DescMessage,
  fromBinary,
  type MessageInitShape,
  type MessageShape,
  toBinary,
} from '@bufbuild/protobuf'
import {
  type Any,
  AnySchema,
  type ListValue,
  ListValueSchema,
  NullValue,
  type Struct,
  StructSchema,
  type Value,
  ValueSchema,
} from '@bufbuild/protobuf/wkt'
import { type ErrorDetail, GError, type GErrorInfo, type GErrorJSON, type JsonValue } from 'gerror'
import { type ErrorInfo, ErrorInfoSchema } from './generated/google/rpc/error_details_pb.ts'

export const ERROR_CONTEXT_TYPE_URL = 'type.googleapis.com/gerror.v1.ErrorContext'
export const DEBUG_INFO_TYPE_URL = 'type.googleapis.com/google.rpc.DebugInfo'
export const GERROR_STACK_DETAIL_TAG = 'gerror.v1.stack'

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const BASE64_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i
}

/**
 * Encodes a `Uint8Array` into RFC 4648 standard Base64 without Node `Buffer`.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return ''
  }
  const out: string[] = []
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const hasB1 = i + 1 < bytes.length
    const hasB2 = i + 2 < bytes.length
    const b1 = hasB1 ? bytes[i + 1]! : 0
    const b2 = hasB2 ? bytes[i + 2]! : 0
    const triple = (b0 << 16) | (b1 << 8) | b2

    out.push(
      BASE64_CHARS[(triple >> 18) & 0x3f]!,
      BASE64_CHARS[(triple >> 12) & 0x3f]!,
      hasB1 ? BASE64_CHARS[(triple >> 6) & 0x3f]! : '=',
      hasB2 ? BASE64_CHARS[triple & 0x3f]! : '=',
    )
  }
  return out.join('')
}

/**
 * Decodes RFC 4648 standard Base64 into a `Uint8Array` without Node `Buffer`.
 *
 * @throws {TypeError} When `value` is not valid RFC 4648 standard Base64.
 */
export function base64ToBytes(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    throw new TypeError('Invalid RFC 4648 standard Base64 string')
  }
  if (value.length === 0) {
    return new Uint8Array(0)
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const outLen = (value.length / 4) * 3 - padding
  const out = new Uint8Array(outLen)
  let outIdx = 0

  for (let i = 0; i < value.length; i += 4) {
    const c0 = BASE64_LOOKUP[value.charCodeAt(i)]!
    const c1 = BASE64_LOOKUP[value.charCodeAt(i + 1)]!
    const ch2 = value.charCodeAt(i + 2)
    const ch3 = value.charCodeAt(i + 3)
    const c2 = ch2 === 61 ? 0 : BASE64_LOOKUP[ch2]!
    const c3 = ch3 === 61 ? 0 : BASE64_LOOKUP[ch3]!
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3

    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff
    if (outIdx < outLen) out[outIdx++] = triple & 0xff
  }
  return out
}

/**
 * Converts a canonical `ErrorDetail` into a `google.protobuf.Any` message
 * preserving raw bytes.
 */
export function detailToAny(detail: ErrorDetail): Any {
  return create(AnySchema, {
    typeUrl: detail.typeUrl,
    value: base64ToBytes(detail.value),
  })
}

/**
 * Converts a `google.protobuf.Any` message into a canonical `ErrorDetail`
 * preserving unknown bytes as RFC 4648 standard Base64.
 */
export function anyToDetail(any: Any): ErrorDetail {
  return {
    typeUrl: any.typeUrl,
    value: bytesToBase64(any.value),
  }
}

/**
 * Packs a Protobuf-ES v2 message into a canonical `ErrorDetail` (`typeUrl` +
 * RFC 4648 standard Base64 `value`).
 */
export function packDetail<Desc extends DescMessage>(
  schema: Desc,
  value: MessageInitShape<Desc>,
): ErrorDetail {
  const msg = create(schema, value)
  return {
    typeUrl: `type.googleapis.com/${schema.typeName}`,
    value: bytesToBase64(toBinary(schema, msg)),
  }
}

/**
 * Unpacks a canonical `ErrorDetail` into a Protobuf-ES v2 message when
 * `detail.typeUrl` matches `schema`. Returns `undefined` otherwise.
 */
export function unpackDetail<Desc extends DescMessage>(
  detail: ErrorDetail,
  schema: Desc,
): MessageShape<Desc> | undefined {
  const slashIdx = detail.typeUrl.lastIndexOf('/')
  const typeName = slashIdx >= 0 ? detail.typeUrl.slice(slashIdx + 1) : detail.typeUrl
  if (typeName !== schema.typeName) {
    return undefined
  }
  return fromBinary(schema, base64ToBytes(detail.value))
}

/**
 * Returns the error's identity as a `google.rpc.ErrorInfo` message, or
 * `undefined` when it has none.
 *
 * Reads `error.info` when set; otherwise falls back to unpacking the first
 * `google.rpc.ErrorInfo` entry in `details` (the pre-`info` encoding).
 *
 * @deprecated Read `error.info` instead. On a `GErrorJSON` that may still carry
 *   identity as a detail, call `upgradeJSON()` first. Kept for 2.x.
 * @throws {TypeError} When the fallback finds an `ErrorInfo` detail whose
 *   `value` is not valid Base64.
 */
export function errorInfo(error: GError | GErrorJSON): ErrorInfo | undefined {
  if (error.info !== undefined) {
    return create(ErrorInfoSchema, {
      domain: error.info.domain,
      reason: error.info.reason,
      metadata: { ...error.info.metadata },
    })
  }
  for (const detail of error.details) {
    const unpacked = unpackDetail(detail, ErrorInfoSchema)
    if (unpacked !== undefined) {
      return unpacked
    }
  }
  return undefined
}

const ERROR_INFO_TYPE_NAME = ErrorInfoSchema.typeName

function isErrorInfoDetail(detail: { readonly typeUrl: string }): boolean {
  return detail.typeUrl.slice(detail.typeUrl.lastIndexOf('/') + 1) === ERROR_INFO_TYPE_NAME
}

/**
 * Maps a decoded `ErrorInfo` to `GErrorInfo` when core accepts it as `info`,
 * or returns `undefined` so the caller keeps the detail verbatim instead of
 * failing a decode that used to succeed. Validation is delegated to the
 * `GError` constructor so core stays the single owner of the `info` rules.
 */
function toGErrorInfo(message: ErrorInfo): GErrorInfo | undefined {
  try {
    return new GError('info', {
      info: { domain: message.domain, reason: message.reason, metadata: { ...message.metadata } },
    }).info
  } catch {
    return undefined
  }
}

/**
 * Lifts identity out of `details`: when exactly one entry is a
 * `google.rpc.ErrorInfo` that decodes and fits core's `info` rules, returns
 * `details` without it plus the mapped `info`. Otherwise (none, two or more,
 * undecodable, or out of bounds) returns `details` unchanged and no `info`,
 * because picking one of several identities would be a guess.
 *
 * Accepts `ErrorDetail` (Base64) or `Any` (bytes) entries via `decode`.
 */
export function liftErrorInfo<T extends { readonly typeUrl: string }>(
  details: readonly T[],
  decode: (detail: T) => ErrorInfo,
): { readonly details: readonly T[]; readonly info: GErrorInfo | undefined } {
  const indexes: number[] = []
  details.forEach((detail, index) => {
    if (isErrorInfoDetail(detail)) {
      indexes.push(index)
    }
  })
  if (indexes.length !== 1) {
    return { details, info: undefined }
  }
  const index = indexes[0]!
  let message: ErrorInfo
  try {
    message = decode(details[index]!)
  } catch {
    return { details, info: undefined }
  }
  const info = toGErrorInfo(message)
  if (info === undefined) {
    return { details, info: undefined }
  }
  return { details: details.filter((_, i) => i !== index), info }
}

/** Unpacks a Base64 `ErrorDetail` known to be an `ErrorInfo`. */
export function decodeErrorInfoDetail(detail: ErrorDetail): ErrorInfo {
  return fromBinary(ErrorInfoSchema, base64ToBytes(detail.value))
}

/**
 * Converts a `JsonValue` into a `google.protobuf.Value`, rejecting nonfinite
 * numbers and normalizing `-0` to `0`.
 */
export function jsonToProtoValue(
  raw: JsonValue,
  depth = 0,
  budget: { remainingNodes: number; budgetError?: RangeError } = { remainingNodes: 128 },
  maxDepth = 8,
): Value {
  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    const err = new RangeError('Value cause exceeds maximum node budget')
    budget.budgetError = err
    throw err
  }
  if (depth > maxDepth) {
    const err = new RangeError(`Value cause exceeds maximum depth (${maxDepth})`)
    budget.budgetError = err
    throw err
  }
  if (raw === null) {
    return create(ValueSchema, { kind: { case: 'nullValue', value: NullValue.NULL_VALUE } })
  }
  if (typeof raw === 'boolean') {
    return create(ValueSchema, { kind: { case: 'boolValue', value: raw } })
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new TypeError('Protobuf Value numbers must be finite')
    }
    return create(ValueSchema, {
      kind: { case: 'numberValue', value: Object.is(raw, -0) ? 0 : raw },
    })
  }
  if (typeof raw === 'string') {
    return create(ValueSchema, { kind: { case: 'stringValue', value: raw } })
  }
  if (Array.isArray(raw)) {
    const list: ListValue = create(ListValueSchema, {
      values: raw.map((item) => jsonToProtoValue(item, depth + 1, budget, maxDepth)),
    })
    return create(ValueSchema, { kind: { case: 'listValue', value: list } })
  }
  const fields: Record<string, Value> = {}
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new TypeError(`Disallowed key "${key}" in Value cause`)
    }
    fields[key] = jsonToProtoValue(
      (raw as Record<string, JsonValue>)[key]!,
      depth + 1,
      budget,
      maxDepth,
    )
  }
  const struct: Struct = create(StructSchema, { fields })
  return create(ValueSchema, { kind: { case: 'structValue', value: struct } })
}

/**
 * Converts a `google.protobuf.Value` into a `JsonValue`, enforcing depth and
 * node budgets and rejecting nonfinite numbers.
 */
export function protoValueToJson(
  value: Value,
  depth: number,
  budget: { remainingNodes: number },
  maxDepth = 8,
): JsonValue {
  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    throw new RangeError('Protobuf Value exceeds maximum node budget')
  }
  if (depth > maxDepth) {
    throw new RangeError(`Protobuf Value exceeds maximum depth (${maxDepth})`)
  }

  switch (value.kind.case) {
    case 'nullValue':
    case undefined:
      return null
    case 'boolValue':
      return value.kind.value
    case 'stringValue':
      return value.kind.value
    case 'numberValue': {
      const num = value.kind.value
      if (!Number.isFinite(num)) {
        throw new TypeError('Protobuf Value numbers must be finite')
      }
      return Object.is(num, -0) ? 0 : num
    }
    case 'listValue':
      return value.kind.value.values.map((item) =>
        protoValueToJson(item, depth + 1, budget, maxDepth),
      )
    case 'structValue': {
      const out: Record<string, JsonValue> = {}
      for (const [key, fieldVal] of Object.entries(value.kind.value.fields)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new TypeError(`Disallowed key "${key}" in Protobuf Struct`)
        }
        out[key] = protoValueToJson(fieldVal, depth + 1, budget, maxDepth)
      }
      return out
    }
  }
}
