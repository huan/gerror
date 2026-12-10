/**
 * Portable Protobuf detail, Base64, and `google.protobuf.Value` helpers.
 *
 * Owns RFC 4648 Base64 byte conversion using `Uint8Array` (no Node `Buffer`),
 * `ErrorDetail` <-> `google.protobuf.Any` conversion preserving unknown bytes,
 * and bounded `JsonValue` <-> `google.protobuf.Value` conversion.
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
import {
  type ErrorDetail,
  type ErrorInfo as CoreErrorInfo,
  GError,
  type GErrorJSON,
  type JsonValue,
} from 'gerror'
import {
  DEFAULT_MAX_DETAIL_BYTES,
  DEFAULT_MAX_DETAILS,
  HARD_CAP_MAX_DEPTH,
  HARD_CAP_MAX_NODES,
} from 'gerror/limits'
import { type ErrorInfo, ErrorInfoSchema } from './generated/google/rpc/error_details_pb.ts'

export const ERROR_CONTEXT_TYPE_URL = 'type.googleapis.com/gerror.v1.ErrorContext'
export const ERROR_INFO_TYPE_URL = 'type.googleapis.com/google.rpc.ErrorInfo'
export const DEBUG_INFO_TYPE_URL = 'type.googleapis.com/google.rpc.DebugInfo'

export function isErrorInfoTypeUrl(typeUrl: string): boolean {
  const slashIdx = typeUrl.lastIndexOf('/')
  const typeName = slashIdx >= 0 ? typeUrl.slice(slashIdx + 1) : typeUrl
  return typeName === ErrorInfoSchema.typeName
}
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
 * Extracts and unpacks `google.rpc.ErrorInfo` from a `GError` or `GErrorJSON`,
 * preferring `error.info` when present and falling back to scanning `details`.
 *
 * @deprecated Read `err.info` directly (or call `upgradeJSON()` for legacy `GErrorJSON`).
 */
export function errorInfo(error: GError | GErrorJSON): ErrorInfo | undefined {
  if (error.info !== undefined) {
    return create(ErrorInfoSchema, {
      domain: error.info.domain,
      reason: error.info.reason,
      ...(error.info.metadata !== undefined ? { metadata: { ...error.info.metadata } } : {}),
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

/**
 * Attempts to decode `google.rpc.ErrorInfo` wire bytes into a canonical core
 * `ErrorInfo` object. Returns `undefined` if decoding fails, unknown protobuf
 * fields (`$unknown`) are present, or the value violates core `ErrorInfo`
 * contracts (non-empty `domain`/`reason`, bounded metadata/UTF-8 sizes).
 */
export function tryLiftErrorInfoBytes(bytes: Uint8Array): CoreErrorInfo | undefined {
  let unpacked: ErrorInfo
  try {
    unpacked = fromBinary(ErrorInfoSchema, bytes)
  } catch {
    return undefined
  }
  if (unpacked.$unknown !== undefined && unpacked.$unknown.length > 0) {
    return undefined
  }
  const keys = Object.keys(unpacked.metadata)
  const candidate: CoreErrorInfo = {
    domain: unpacked.domain,
    reason: unpacked.reason,
    ...(keys.length > 0 ? { metadata: { ...unpacked.metadata } } : {}),
  }
  try {
    return new GError('', { info: candidate }).info
  } catch {
    return undefined
  }
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Recursively upgrades legacy `GErrorJSON` snapshots by lifting a lone
 * canonical `type.googleapis.com/google.rpc.ErrorInfo` detail into `json.info`
 * when `json.info` is absent and the detail can be represented faithfully
 * without loss. Leaves nodes with 0, 2+, custom-prefix, or unrepresentable
 * `ErrorInfo` details (as well as malformed nodes) unchanged so
 * `GError.fromJSON()` reports the exact validation error. Returns canonical
 * `GErrorJSON` keys (dropping unknown root properties, matching `fromJSON()`).
 */
export function upgradeJSON(json: GErrorJSON): GErrorJSON {
  return upgradeNode(json, 0, { remainingNodes: HARD_CAP_MAX_NODES })
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined
}

function upgradeNode(
  json: GErrorJSON,
  depth: number,
  budget: { remainingNodes: number },
): GErrorJSON {
  if (depth > HARD_CAP_MAX_DEPTH || budget.remainingNodes <= 0) {
    throw new RangeError('upgradeJSON exceeds the GError tree depth or node limit')
  }
  budget.remainingNodes -= 1
  if (!isPlainRecordObject(json)) {
    return json
  }
  const rawVersion = readOwn(json, 'version')
  const rawCode = readOwn(json, 'code')
  const rawMessage = readOwn(json, 'message')
  const rawDetails = readOwn(json, 'details')
  const rawErrors = readOwn(json, 'errors')
  const rawCause = readOwn(json, 'cause')
  const rawInfo = readOwn(json, 'info')
  const rawDiagnostics = readOwn(json, 'diagnostics')

  if (
    typeof rawVersion !== 'number' ||
    typeof rawCode !== 'number' ||
    typeof rawMessage !== 'string' ||
    !Array.isArray(rawDetails) ||
    rawDetails.length > DEFAULT_MAX_DETAILS ||
    (rawErrors !== undefined && !Array.isArray(rawErrors)) ||
    (rawCause !== undefined && !isPlainRecordObject(rawCause))
  ) {
    return json
  }
  let info = rawInfo as GErrorJSON['info']
  let details = rawDetails as GErrorJSON['details']

  if (info === undefined) {
    const errorInfoIndices: number[] = []
    let hasSparseHole = false
    for (let i = 0; i < rawDetails.length; i += 1) {
      if (!Object.hasOwn(rawDetails, i)) {
        hasSparseHole = true
        break
      }
      const entry = rawDetails[i]
      const entryTypeUrl = isPlainRecordObject(entry) ? readOwn(entry, 'typeUrl') : undefined
      if (typeof entryTypeUrl === 'string' && isErrorInfoTypeUrl(entryTypeUrl)) {
        errorInfoIndices.push(i)
      }
    }
    if (!hasSparseHole && errorInfoIndices.length === 1) {
      const idx = errorInfoIndices[0]!
      const candidate = rawDetails[idx]
      if (
        isPlainRecordObject(candidate) &&
        Object.keys(candidate).length === 2 &&
        readOwn(candidate, 'typeUrl') === ERROR_INFO_TYPE_URL
      ) {
        const candidateValue = readOwn(candidate, 'value')
        if (typeof candidateValue === 'string') {
          try {
            const bytes = base64ToBytes(candidateValue)
            if (bytes.byteLength <= DEFAULT_MAX_DETAIL_BYTES) {
              const lifted = tryLiftErrorInfoBytes(bytes)
              if (lifted !== undefined) {
                info = lifted
                details = rawDetails.filter((_, i) => i !== idx)
              }
            }
          } catch {
            // Keep invalid Base64 or unrepresentable detail untouched
          }
        }
      }
    }
  }

  const rawCauseKind = rawCause !== undefined ? readOwn(rawCause, 'kind') : undefined
  const rawCauseError = rawCause !== undefined ? readOwn(rawCause, 'error') : undefined
  const cause =
    rawCause !== undefined &&
    rawCauseKind === 'error' &&
    isPlainRecordObject(rawCauseError) &&
    Object.keys(rawCause).length === 2
      ? {
          kind: 'error' as const,
          error: upgradeNode(rawCauseError as unknown as GErrorJSON, depth + 1, budget),
        }
      : (rawCause as GErrorJSON['cause'])
  if (rawErrors !== undefined && rawErrors.length > budget.remainingNodes) {
    throw new RangeError('upgradeJSON exceeds the GError tree node limit')
  }
  const errors =
    rawErrors !== undefined
      ? rawErrors.map((member) => upgradeNode(member as GErrorJSON, depth + 1, budget))
      : undefined

  return {
    version: rawVersion as GErrorJSON['version'],
    code: rawCode as GErrorJSON['code'],
    message: rawMessage,
    ...(info !== undefined ? { info } : {}),
    details,
    ...(rawDiagnostics !== undefined
      ? { diagnostics: rawDiagnostics as GErrorJSON['diagnostics'] }
      : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(errors !== undefined ? { errors } : {}),
  }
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
