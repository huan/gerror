/**
 * Bounded, disclosure-aware serialization of `GError` into `GErrorJSON`.
 *
 * Owns recursive `toData()` conversion with active-path `WeakSet` cycle
 * detection, shared node budgets, UTF-8 byte limits, `detailPolicy` execution
 * on detached copies, and explicit diagnostic disclosure (`omit` by default).
 */

import { assertCode, Code } from './code.ts'
import type {
  ErrorCause,
  ErrorDetail,
  ErrorDiagnostics,
  GErrorInfo,
  GErrorJSON,
  JsonValue,
  SerializationOptions,
} from './data.ts'
import {
  DEFAULT_MAX_DETAIL_BYTES,
  DEFAULT_MAX_DETAILS,
  DEFAULT_MAX_ERRORS,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_STACK_BYTES,
  DEFAULT_MAX_TYPE_URL_BYTES,
  fitDegradedMessage,
  type ResolvedSerializationPolicy,
  resolveSerializationPolicy,
  truncateUtf8,
  utf8ByteLength,
  validateStandardBase64,
} from './limits.ts'
import { getGErrorMetadata, isBrandedGError } from './metadata.ts'
import { isNativeError } from './normalize.ts'
import { assertNoErrorInfoConflict, validateErrorInfo } from './validate.ts'

const ERROR_INFO_TYPE_URL = 'type.googleapis.com/google.rpc.ErrorInfo'
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const utf8Encoder = new TextEncoder()

interface SerializeContext {
  readonly policy: ResolvedSerializationPolicy
  readonly activePath: WeakSet<object>
  remainingNodes: number
  budgetError?: RangeError
  hasRootSanitizedInfo?: boolean
  rootSanitizedInfo?: GErrorInfo
}

function throwBudgetError(ctx: SerializeContext, message: string): never {
  const err = new RangeError(message)
  ctx.budgetError = err
  throw err
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function pushVarint(out: number[], value: number): void {
  let n = value >>> 0
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  out.push(n)
}

function pushLengthDelimited(out: number[], tag: number, bytes: Uint8Array): void {
  out.push(tag)
  pushVarint(out, bytes.byteLength)
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out.push(bytes[i]!)
  }
}

function encodeBytesBase64(bytes: Uint8Array): string {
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

function encodeErrorInfoBase64(info: GErrorInfo): string {
  const out: number[] = []
  if (info.reason.length > 0) {
    pushLengthDelimited(out, 0x0a, utf8Encoder.encode(info.reason))
  }
  if (info.domain.length > 0) {
    pushLengthDelimited(out, 0x12, utf8Encoder.encode(info.domain))
  }
  if (info.metadata !== undefined) {
    const keys = Object.keys(info.metadata).sort()
    for (const key of keys) {
      const val = info.metadata[key]!
      const entry: number[] = []
      if (key.length > 0) {
        pushLengthDelimited(entry, 0x0a, utf8Encoder.encode(key))
      }
      if (val.length > 0) {
        pushLengthDelimited(entry, 0x12, utf8Encoder.encode(val))
      }
      pushLengthDelimited(out, 0x1a, new Uint8Array(entry))
    }
  }
  return encodeBytesBase64(new Uint8Array(out))
}

function validateDetailOutput(filtered: unknown, ctx: SerializeContext): ErrorDetail {
  if (
    typeof filtered !== 'object' ||
    filtered === null ||
    typeof (filtered as ErrorDetail).typeUrl !== 'string' ||
    typeof (filtered as ErrorDetail).value !== 'string'
  ) {
    throw new TypeError('detailPolicy must return an ErrorDetail or undefined')
  }
  const { typeUrl, value } = filtered as ErrorDetail
  if (utf8ByteLength(typeUrl) > DEFAULT_MAX_TYPE_URL_BYTES) {
    throwBudgetError(ctx, `ErrorDetail.typeUrl exceeds ${DEFAULT_MAX_TYPE_URL_BYTES} UTF-8 bytes`)
  }
  const decodedBytes = validateStandardBase64(value)
  if (decodedBytes > DEFAULT_MAX_DETAIL_BYTES) {
    throwBudgetError(ctx, `ErrorDetail decoded value exceeds ${DEFAULT_MAX_DETAIL_BYTES} bytes`)
  }
  return { typeUrl, value }
}

function serializeDetail(detail: ErrorDetail, ctx: SerializeContext): ErrorDetail | undefined {
  const detached: ErrorDetail = {
    typeUrl: detail.typeUrl,
    value: detail.value,
  }
  const filtered = ctx.policy.detailPolicy ? ctx.policy.detailPolicy(detached) : detached
  if (filtered === undefined) {
    return undefined
  }
  return validateDetailOutput(filtered, ctx)
}

type JsonConvertResult =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly ok: false
      readonly reason: Extract<ErrorCause, { readonly kind: 'omitted' }>['reason']
    }

function toJsonValue(raw: unknown, depth: number, ctx: SerializeContext): JsonConvertResult {
  ctx.remainingNodes -= 1
  if (ctx.remainingNodes < 0) {
    return { ok: false, reason: 'size-limit' }
  }
  if (depth > ctx.policy.maxDepth) {
    return { ok: false, reason: 'depth-limit' }
  }

  if (raw === null || typeof raw === 'boolean' || typeof raw === 'string') {
    return { ok: true, value: raw }
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { ok: false, reason: 'unsupported-value' }
    }
    return { ok: true, value: Object.is(raw, -0) ? 0 : raw }
  }
  if (typeof raw !== 'object') {
    return { ok: false, reason: 'unsupported-value' }
  }
  if (ctx.activePath.has(raw)) {
    return { ok: false, reason: 'cycle' }
  }

  ctx.activePath.add(raw)
  try {
    if (Array.isArray(raw)) {
      const out: JsonValue[] = []
      for (let i = 0; i < raw.length; i += 1) {
        const elem = toJsonValue(i in raw ? raw[i] : null, depth + 1, ctx)
        if (!elem.ok) {
          return elem
        }
        out.push(elem.value)
      }
      return { ok: true, value: out }
    }

    if (!isPlainObject(raw)) {
      return { ok: false, reason: 'unsupported-value' }
    }

    const out: Record<string, JsonValue> = {}
    for (const key of Object.keys(raw)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue
      }
      const prop = toJsonValue((raw as Record<string, unknown>)[key], depth + 1, ctx)
      if (!prop.ok) {
        return prop
      }
      out[key] = prop.value
    }
    return { ok: true, value: out }
  } finally {
    ctx.activePath.delete(raw)
  }
}

function serializeCause(rawCause: unknown, depth: number, ctx: SerializeContext): ErrorCause {
  if (depth > ctx.policy.maxDepth) {
    return { kind: 'omitted', reason: 'depth-limit' }
  }
  if (ctx.remainingNodes <= 0) {
    return { kind: 'omitted', reason: 'size-limit' }
  }

  if (typeof rawCause === 'object' && rawCause !== null) {
    if (ctx.activePath.has(rawCause)) {
      return { kind: 'omitted', reason: 'cycle' }
    }
    if (isNativeError(rawCause)) {
      return {
        kind: 'error',
        error: serializeErrorNode(rawCause, depth, ctx),
      }
    }
  }

  const converted = toJsonValue(rawCause, depth, ctx)
  if (!converted.ok) {
    return { kind: 'omitted', reason: converted.reason }
  }
  return { kind: 'value', value: converted.value }
}

function buildDiagnostics(err: Error): ErrorDiagnostics | undefined {
  const meta = getGErrorMetadata(err)
  if (meta?.diagnostics !== undefined) {
    const stored = meta.diagnostics
    if (
      stored.name === undefined &&
      stored.stack === undefined &&
      stored.originalCode === undefined
    ) {
      return undefined
    }
    const stack =
      typeof stored.stack === 'string' && stored.stack.length > 0
        ? truncateUtf8(stored.stack, DEFAULT_MAX_STACK_BYTES)
        : undefined
    return {
      ...(stored.name !== undefined ? { name: stored.name } : {}),
      ...(stack !== undefined ? { stack } : {}),
      ...(stored.originalCode !== undefined ? { originalCode: stored.originalCode } : {}),
    }
  }

  const name = err.name || undefined
  const stack =
    typeof err.stack === 'string' && err.stack.length > 0
      ? truncateUtf8(err.stack, DEFAULT_MAX_STACK_BYTES)
      : undefined
  const rawCode = (err as { code?: unknown }).code
  const originalCode =
    !isBrandedGError(err) &&
    (typeof rawCode === 'string' || (typeof rawCode === 'number' && Number.isFinite(rawCode)))
      ? rawCode
      : undefined

  if (name === undefined && stack === undefined && originalCode === undefined) {
    return undefined
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(originalCode !== undefined ? { originalCode } : {}),
  }
}

function readGErrorFields(err: Error): {
  readonly code: Code
  readonly details: readonly ErrorDetail[]
  readonly info?: GErrorInfo
} {
  if (!isBrandedGError(err)) {
    return { code: Code.Unknown, details: [] }
  }
  const candidate = err as Error & {
    code: Code
    details: readonly ErrorDetail[]
    info?: GErrorInfo
  }
  const info = candidate.info !== undefined ? validateErrorInfo(candidate.info, false) : undefined
  assertNoErrorInfoConflict(info, candidate.details)
  return { code: assertCode(candidate.code), details: candidate.details, info }
}

function hasCauseForRedaction(error: Error): boolean {
  let obj: object | null = error
  while (obj !== null) {
    const desc = Object.getOwnPropertyDescriptor(obj, 'cause')
    if (desc !== undefined) {
      return 'get' in desc ? desc.get !== undefined : desc.value !== undefined
    }
    obj = Object.getPrototypeOf(obj) as object | null
  }
  return false
}

function serializeErrorNode(
  err: Error,
  depth: number,
  ctx: SerializeContext,
  skipDiagnostics = false,
): GErrorJSON {
  ctx.remainingNodes -= 1
  if (ctx.remainingNodes < 0) {
    throwBudgetError(ctx, `Serialization exceeded maximum node budget (${ctx.policy.maxNodes})`)
  }
  if (depth > ctx.policy.maxDepth) {
    throwBudgetError(ctx, `Serialization exceeded maximum depth (${ctx.policy.maxDepth})`)
  }

  ctx.activePath.add(err)
  try {
    const { code, details: rawDetails, info: rawInfo } = readGErrorFields(err)
    let info = rawInfo
    let replacementDetail: ErrorDetail | undefined

    if (rawInfo !== undefined && ctx.policy.detailPolicy !== undefined) {
      const packedDetail: ErrorDetail = {
        typeUrl: ERROR_INFO_TYPE_URL,
        value: encodeErrorInfoBase64(rawInfo),
      }
      const origTypeUrl = packedDetail.typeUrl
      const origValue = packedDetail.value
      const filtered = ctx.policy.detailPolicy(packedDetail)
      info = undefined
      if (depth === 0) {
        ctx.hasRootSanitizedInfo = true
        ctx.rootSanitizedInfo = undefined
      }
      if (filtered !== undefined) {
        const validated = validateDetailOutput(filtered, ctx)
        if (validated.typeUrl === origTypeUrl && validated.value === origValue) {
          info = rawInfo
          if (depth === 0) {
            ctx.rootSanitizedInfo = rawInfo
          }
        } else {
          replacementDetail = validated
        }
      }
    } else if (depth === 0) {
      ctx.hasRootSanitizedInfo = true
      ctx.rootSanitizedInfo = info
    }

    const rawMessage = typeof err.message === 'string' ? err.message : ''
    if (utf8ByteLength(rawMessage) > DEFAULT_MAX_MESSAGE_BYTES) {
      throwBudgetError(ctx, `GError.message exceeds ${DEFAULT_MAX_MESSAGE_BYTES} UTF-8 bytes`)
    }

    if (rawDetails.length > DEFAULT_MAX_DETAILS) {
      throwBudgetError(ctx, `GError.details exceeds maximum count (${DEFAULT_MAX_DETAILS})`)
    }

    const details: ErrorDetail[] = []
    for (const item of rawDetails) {
      const serialized = serializeDetail(item, ctx)
      if (serialized !== undefined) {
        details.push(serialized)
      }
    }
    if (replacementDetail !== undefined) {
      details.push(replacementDetail)
    }
    if (details.length > DEFAULT_MAX_DETAILS) {
      throwBudgetError(ctx, `GError.details exceeds maximum count (${DEFAULT_MAX_DETAILS})`)
    }
    assertNoErrorInfoConflict(info, details)

    const diagnostics =
      !skipDiagnostics && ctx.policy.diagnostics === 'include' ? buildDiagnostics(err) : undefined

    const meta = getGErrorMetadata(err)
    let cause: ErrorCause | undefined
    if (ctx.policy.cause === 'redact') {
      if (meta?.omittedCause !== undefined || hasCauseForRedaction(err)) {
        cause = { kind: 'omitted', reason: 'redacted' }
      }
    } else if (meta?.omittedCause !== undefined) {
      cause = { kind: 'omitted', reason: meta.omittedCause.reason }
    } else if ('cause' in err && err.cause !== undefined) {
      cause = serializeCause(err.cause, depth + 1, ctx)
    }

    const memberErrors =
      meta?.errors ??
      (err instanceof AggregateError && Array.isArray(err.errors) ? err.errors : undefined)

    let errors: GErrorJSON[] | undefined
    if (memberErrors !== undefined && memberErrors.length > 0) {
      if (memberErrors.length > DEFAULT_MAX_ERRORS) {
        throwBudgetError(ctx, `Aggregate errors exceed maximum count (${DEFAULT_MAX_ERRORS})`)
      }
      if (depth + 1 > ctx.policy.maxDepth) {
        throwBudgetError(ctx, `Aggregate errors exceed maximum depth (${ctx.policy.maxDepth})`)
      }
      errors = []
      for (const member of memberErrors) {
        if (typeof member === 'object' && member !== null && ctx.activePath.has(member)) {
          throwBudgetError(ctx, 'Cyclic reference inside AggregateError.errors')
        }
        if (isNativeError(member)) {
          errors.push(serializeErrorNode(member, depth + 1, ctx))
        } else {
          const fallbackMsg = typeof member === 'string' ? member : 'Unknown error'
          errors.push(serializeErrorNode(new Error(fallbackMsg), depth + 1, ctx, true))
        }
      }
    }

    return {
      version: 1,
      code,
      message: rawMessage,
      ...(info !== undefined ? { info } : {}),
      details,
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      ...(cause !== undefined ? { cause } : {}),
      ...(errors !== undefined ? { errors } : {}),
    }
  } finally {
    ctx.activePath.delete(err)
  }
}

function buildDegradedGErrorJSON(
  error: Error,
  maxBytes: number,
  causePolicy: 'redact' | 'include',
  ctx: SerializeContext,
): GErrorJSON {
  const { code, info: rawInfo } = readGErrorFields(error)
  const info = ctx.hasRootSanitizedInfo ? ctx.rootSanitizedInfo : rawInfo
  const rawMessage = typeof error.message === 'string' ? error.message : ''
  const meta = getGErrorMetadata(error)

  let cause: ErrorCause | undefined
  if (causePolicy === 'redact') {
    if (meta?.omittedCause !== undefined || hasCauseForRedaction(error)) {
      cause = { kind: 'omitted', reason: 'redacted' }
    }
  } else if (meta?.omittedCause !== undefined) {
    cause = { kind: 'omitted', reason: meta.omittedCause.reason }
  } else if ('cause' in error && error.cause !== undefined) {
    cause = { kind: 'omitted', reason: 'size-limit' }
  }

  const makeEnvelope = (message: string, includeInfo = true): GErrorJSON => ({
    version: 1,
    code,
    message,
    ...(includeInfo && info !== undefined ? { info } : {}),
    details: [],
    ...(cause !== undefined ? { cause } : {}),
  })

  try {
    const message = fitDegradedMessage(rawMessage, (m) => makeEnvelope(m, true), maxBytes)
    return makeEnvelope(message, true)
  } catch (err) {
    if (info === undefined) {
      throw err
    }
    const message = fitDegradedMessage(rawMessage, (m) => makeEnvelope(m, false), maxBytes)
    return makeEnvelope(message, false)
  }
}

/**
 * Serializes a `GError` into a detached, JSON-safe `GErrorJSON` snapshot
 * enforcing disclosure policy, resource budgets, and Base64/UTF-8 limits.
 */
export function serializeGError(error: Error, options?: SerializationOptions): GErrorJSON {
  const policy = resolveSerializationPolicy(options)
  const ctx: SerializeContext = {
    policy,
    activePath: new WeakSet(),
    remainingNodes: policy.maxNodes,
  }
  try {
    const data = serializeErrorNode(error, 0, ctx)
    const totalBytes = utf8ByteLength(JSON.stringify(data))
    if (totalBytes > policy.maxBytes) {
      throwBudgetError(ctx, `Serialized GErrorJSON exceeds maxBytes (${policy.maxBytes})`)
    }
    return data
  } catch (err) {
    if (policy.overflow === 'degrade' && ctx.budgetError !== undefined && err === ctx.budgetError) {
      return buildDegradedGErrorJSON(error, policy.maxBytes, policy.cause, ctx)
    }
    throw err
  }
}
