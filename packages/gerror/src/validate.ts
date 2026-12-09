/**
 * Strict schema and resource-budget validator for untrusted `GErrorJSON`.
 *
 * Owns structural validation of `GErrorJSON` (`version: 1`), canonical `Code`,
 * strict own-key checks, RFC 4648 Base64 detail verification, prototype-pollution
 * guards, and bounded depth/node/UTF-8 byte budgets.
 */

import { assertCode } from './code.ts'
import type {
  ErrorCause,
  ErrorDetail,
  ErrorDiagnostics,
  ErrorInfo,
  GErrorJSON,
  JsonValue,
  ValidationOptions,
} from './data.ts'
import {
  DEFAULT_MAX_DETAIL_BYTES,
  DEFAULT_MAX_DETAILS,
  DEFAULT_MAX_ERRORS,
  DEFAULT_MAX_INFO_BYTES,
  DEFAULT_MAX_INFO_DOMAIN_BYTES,
  DEFAULT_MAX_INFO_METADATA_ENTRIES,
  DEFAULT_MAX_INFO_METADATA_KEY_BYTES,
  DEFAULT_MAX_INFO_METADATA_VALUE_BYTES,
  DEFAULT_MAX_INFO_REASON_BYTES,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_STACK_BYTES,
  DEFAULT_MAX_TYPE_URL_BYTES,
  resolveValidationPolicy,
  utf8ByteLength,
  validateStandardBase64,
} from './limits.ts'

const ERROR_INFO_TYPE_NAME = 'google.rpc.ErrorInfo'
const ALLOWED_DETAIL_KEYS = new Set(['typeUrl', 'value'])
const ALLOWED_INFO_KEYS = new Set(['domain', 'reason', 'metadata'])
const ALLOWED_DIAGNOSTICS_KEYS = new Set(['name', 'stack', 'originalCode'])
const ALLOWED_CAUSE_ERROR_KEYS = new Set(['kind', 'error'])
const ALLOWED_CAUSE_VALUE_KEYS = new Set(['kind', 'value'])
const ALLOWED_CAUSE_OMITTED_KEYS = new Set(['kind', 'reason'])
const OMITTED_REASONS = new Set([
  'cycle',
  'depth-limit',
  'size-limit',
  'unsupported-value',
  'redacted',
])

interface ValidationBudget {
  remainingNodes: number
  readonly maxDepth: number
  readonly maxNodes: number
  readonly foreignRealmRecords: boolean
  readonly activePath: WeakSet<object>
}

function isPlainRecord(
  value: unknown,
  foreignRealmRecords: boolean,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null) {
    return true
  }
  return foreignRealmRecords && Object.getPrototypeOf(proto) === null
}

function readOwnProperty(
  obj: Record<string, unknown>,
  key: string,
  foreignRealmRecords: boolean,
): unknown {
  if (!foreignRealmRecords) {
    return obj[key]
  }
  const desc = Object.getOwnPropertyDescriptor(obj, key)
  if (desc === undefined) {
    return undefined
  }
  if (!('value' in desc)) {
    throw new TypeError(`Accessor property "${key}" is not allowed in GErrorJSON`)
  }
  return desc.value
}

function readOwnArrayEntry(
  arr: unknown[],
  index: number,
  foreignRealmRecords: boolean,
  sparseMessage: string,
): unknown {
  if (!foreignRealmRecords) {
    if (!(index in arr)) {
      throw new TypeError(sparseMessage)
    }
    return arr[index]
  }
  const desc = Object.getOwnPropertyDescriptor(arr, String(index))
  if (desc === undefined || !('value' in desc)) {
    throw new TypeError(sparseMessage)
  }
  return desc.value
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new TypeError(`Unexpected property "${key}" on ${label}`)
    }
  }
}

function consumeNode(budget: ValidationBudget): void {
  budget.remainingNodes -= 1
  if (budget.remainingNodes < 0) {
    throw new RangeError(`GErrorJSON exceeds maximum node budget (${budget.maxNodes})`)
  }
}

function validateDetail(raw: unknown, foreignRealmRecords: boolean): ErrorDetail {
  if (!isPlainRecord(raw, foreignRealmRecords)) {
    throw new TypeError('ErrorDetail must be a plain object')
  }
  assertAllowedKeys(raw, ALLOWED_DETAIL_KEYS, 'ErrorDetail')

  const typeUrl = readOwnProperty(raw, 'typeUrl', foreignRealmRecords)
  const value = readOwnProperty(raw, 'value', foreignRealmRecords)
  if (typeof typeUrl !== 'string' || typeof value !== 'string') {
    throw new TypeError('ErrorDetail requires string typeUrl and value')
  }
  if (utf8ByteLength(typeUrl) > DEFAULT_MAX_TYPE_URL_BYTES) {
    throw new RangeError(`ErrorDetail.typeUrl exceeds ${DEFAULT_MAX_TYPE_URL_BYTES} UTF-8 bytes`)
  }
  const decodedBytes = validateStandardBase64(value)
  if (decodedBytes > DEFAULT_MAX_DETAIL_BYTES) {
    throw new RangeError(`ErrorDetail decoded value exceeds ${DEFAULT_MAX_DETAIL_BYTES} bytes`)
  }
  return { typeUrl, value }
}

export function validateErrorInfo(
  raw: unknown,
  foreignRealmRecords = false,
  freeze = false,
): ErrorInfo {
  if (!isPlainRecord(raw, foreignRealmRecords)) {
    throw new TypeError('ErrorInfo must be a plain object')
  }
  assertAllowedKeys(raw, ALLOWED_INFO_KEYS, 'ErrorInfo')

  const domain = readOwnProperty(raw, 'domain', foreignRealmRecords)
  const reason = readOwnProperty(raw, 'reason', foreignRealmRecords)
  if (typeof domain !== 'string' || typeof reason !== 'string') {
    throw new TypeError('ErrorInfo requires string domain and reason')
  }
  if (domain.length === 0 || reason.length === 0) {
    throw new TypeError('ErrorInfo requires non-empty domain and reason')
  }
  const domainBytes = utf8ByteLength(domain)
  if (domainBytes > DEFAULT_MAX_INFO_DOMAIN_BYTES) {
    throw new RangeError(`ErrorInfo.domain exceeds ${DEFAULT_MAX_INFO_DOMAIN_BYTES} UTF-8 bytes`)
  }
  const reasonBytes = utf8ByteLength(reason)
  if (reasonBytes > DEFAULT_MAX_INFO_REASON_BYTES) {
    throw new RangeError(`ErrorInfo.reason exceeds ${DEFAULT_MAX_INFO_REASON_BYTES} UTF-8 bytes`)
  }
  let totalInfoBytes = domainBytes + reasonBytes

  const rawMetadata = readOwnProperty(raw, 'metadata', foreignRealmRecords)
  let metadata: Record<string, string> | undefined
  if (rawMetadata !== undefined) {
    if (!isPlainRecord(rawMetadata, foreignRealmRecords)) {
      throw new TypeError('ErrorInfo.metadata must be a plain object')
    }
    const keys = Object.keys(rawMetadata)
    if (keys.length > DEFAULT_MAX_INFO_METADATA_ENTRIES) {
      throw new RangeError(
        `ErrorInfo.metadata exceeds maximum entries (${DEFAULT_MAX_INFO_METADATA_ENTRIES})`,
      )
    }
    metadata = {}
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new TypeError(`Disallowed key "${key}" in ErrorInfo.metadata`)
      }
      const keyBytes = utf8ByteLength(key)
      if (keyBytes > DEFAULT_MAX_INFO_METADATA_KEY_BYTES) {
        throw new RangeError(
          `ErrorInfo.metadata key exceeds ${DEFAULT_MAX_INFO_METADATA_KEY_BYTES} UTF-8 bytes`,
        )
      }
      const val = readOwnProperty(rawMetadata, key, foreignRealmRecords)
      if (typeof val !== 'string') {
        throw new TypeError(`ErrorInfo.metadata["${key}"] must be a string`)
      }
      const valBytes = utf8ByteLength(val)
      if (valBytes > DEFAULT_MAX_INFO_METADATA_VALUE_BYTES) {
        throw new RangeError(
          `ErrorInfo.metadata["${key}"] exceeds ${DEFAULT_MAX_INFO_METADATA_VALUE_BYTES} UTF-8 bytes`,
        )
      }
      totalInfoBytes += keyBytes + valBytes
      if (totalInfoBytes > DEFAULT_MAX_INFO_BYTES) {
        throw new RangeError(`ErrorInfo exceeds ${DEFAULT_MAX_INFO_BYTES} UTF-8 bytes`)
      }
      metadata[key] = val
    }
    if (freeze) {
      Object.freeze(metadata)
    }
  }

  const normalized: ErrorInfo = {
    domain,
    reason,
    ...(metadata !== undefined ? { metadata } : {}),
  }
  return freeze ? Object.freeze(normalized) : normalized
}

export function isErrorInfoTypeUrl(typeUrl: string): boolean {
  const slashIdx = typeUrl.lastIndexOf('/')
  const typeName = slashIdx >= 0 ? typeUrl.slice(slashIdx + 1) : typeUrl
  return typeName === ERROR_INFO_TYPE_NAME
}

export function assertNoErrorInfoConflict(
  info: ErrorInfo | undefined,
  details: readonly ErrorDetail[],
): void {
  if (info === undefined) {
    return
  }
  for (const detail of details) {
    if (isErrorInfoTypeUrl(detail.typeUrl)) {
      throw new TypeError(
        'Cannot specify both GError.info and a google.rpc.ErrorInfo entry in details',
      )
    }
  }
}

function validateDiagnostics(raw: unknown, foreignRealmRecords: boolean): ErrorDiagnostics {
  if (!isPlainRecord(raw, foreignRealmRecords)) {
    throw new TypeError('ErrorDiagnostics must be a plain object')
  }
  assertAllowedKeys(raw, ALLOWED_DIAGNOSTICS_KEYS, 'ErrorDiagnostics')

  const name = readOwnProperty(raw, 'name', foreignRealmRecords)
  const stack = readOwnProperty(raw, 'stack', foreignRealmRecords)
  const originalCode = readOwnProperty(raw, 'originalCode', foreignRealmRecords)

  if (name !== undefined && typeof name !== 'string') {
    throw new TypeError('ErrorDiagnostics.name must be a string')
  }
  if (stack !== undefined) {
    if (typeof stack !== 'string') {
      throw new TypeError('ErrorDiagnostics.stack must be a string')
    }
    if (utf8ByteLength(stack) > DEFAULT_MAX_STACK_BYTES) {
      throw new RangeError(`ErrorDiagnostics.stack exceeds ${DEFAULT_MAX_STACK_BYTES} UTF-8 bytes`)
    }
  }
  if (originalCode !== undefined) {
    if (typeof originalCode === 'number') {
      if (!Number.isFinite(originalCode)) {
        throw new TypeError('ErrorDiagnostics.originalCode must be finite')
      }
    } else if (typeof originalCode !== 'string') {
      throw new TypeError('ErrorDiagnostics.originalCode must be a string or finite number')
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(originalCode !== undefined ? { originalCode } : {}),
  }
}

function validateJsonValue(raw: unknown, depth: number, budget: ValidationBudget): JsonValue {
  consumeNode(budget)
  if (depth > budget.maxDepth) {
    throw new RangeError(`JsonValue exceeds maximum depth (${budget.maxDepth})`)
  }

  if (raw === null || typeof raw === 'boolean' || typeof raw === 'string') {
    return raw
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new TypeError('JsonValue numbers must be finite')
    }
    return Object.is(raw, -0) ? 0 : raw
  }
  if (Array.isArray(raw)) {
    if (budget.activePath.has(raw)) {
      throw new TypeError('Cyclic reference in GErrorJSON JsonValue')
    }
    if (raw.length > budget.remainingNodes) {
      throw new RangeError(`GErrorJSON exceeds maximum node budget (${budget.maxNodes})`)
    }
    budget.activePath.add(raw)
    try {
      const out: JsonValue[] = []
      for (let i = 0; i < raw.length; i += 1) {
        const entry = readOwnArrayEntry(
          raw,
          i,
          budget.foreignRealmRecords,
          'Sparse arrays are not valid in canonical GErrorJSON',
        )
        out.push(validateJsonValue(entry, depth + 1, budget))
      }
      return out
    } finally {
      budget.activePath.delete(raw)
    }
  }
  if (isPlainRecord(raw, budget.foreignRealmRecords)) {
    if (budget.activePath.has(raw)) {
      throw new TypeError('Cyclic reference in GErrorJSON JsonValue')
    }
    budget.activePath.add(raw)
    try {
      const out: Record<string, JsonValue> = {}
      for (const key of Object.keys(raw)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new TypeError(`Disallowed key "${key}" in JsonValue`)
        }
        const entry = readOwnProperty(raw, key, budget.foreignRealmRecords)
        out[key] = validateJsonValue(entry, depth + 1, budget)
      }
      return out
    } finally {
      budget.activePath.delete(raw)
    }
  }
  throw new TypeError('Unsupported value in GErrorJSON JsonValue')
}

function validateCause(raw: unknown, depth: number, budget: ValidationBudget): ErrorCause {
  if (!isPlainRecord(raw, budget.foreignRealmRecords)) {
    throw new TypeError('ErrorCause must be a plain object')
  }
  if (budget.activePath.has(raw)) {
    throw new TypeError('Cyclic reference in GErrorJSON ErrorCause')
  }
  budget.activePath.add(raw)
  try {
    const kind = readOwnProperty(raw, 'kind', budget.foreignRealmRecords)
    if (kind === 'error') {
      assertAllowedKeys(raw, ALLOWED_CAUSE_ERROR_KEYS, 'ErrorCause(error)')
      return {
        kind: 'error',
        error: validateNode(
          readOwnProperty(raw, 'error', budget.foreignRealmRecords),
          depth,
          budget,
        ),
      }
    }
    if (kind === 'value') {
      assertAllowedKeys(raw, ALLOWED_CAUSE_VALUE_KEYS, 'ErrorCause(value)')
      return {
        kind: 'value',
        value: validateJsonValue(
          readOwnProperty(raw, 'value', budget.foreignRealmRecords),
          depth,
          budget,
        ),
      }
    }
    if (kind === 'omitted') {
      assertAllowedKeys(raw, ALLOWED_CAUSE_OMITTED_KEYS, 'ErrorCause(omitted)')
      const reason = readOwnProperty(raw, 'reason', budget.foreignRealmRecords)
      if (typeof reason !== 'string' || !OMITTED_REASONS.has(reason)) {
        throw new TypeError(`Invalid omitted cause reason: ${String(reason)}`)
      }
      return {
        kind: 'omitted',
        reason: reason as Extract<ErrorCause, { readonly kind: 'omitted' }>['reason'],
      }
    }
    throw new TypeError(`Invalid ErrorCause.kind: ${String(kind)}`)
  } finally {
    budget.activePath.delete(raw)
  }
}

function validateNode(raw: unknown, depth: number, budget: ValidationBudget): GErrorJSON {
  consumeNode(budget)
  if (depth > budget.maxDepth) {
    throw new RangeError(`GErrorJSON exceeds maximum depth (${budget.maxDepth})`)
  }
  if (!isPlainRecord(raw, budget.foreignRealmRecords)) {
    throw new TypeError('GErrorJSON must be a plain object')
  }
  if (budget.activePath.has(raw)) {
    throw new TypeError('Cyclic reference in GErrorJSON')
  }
  budget.activePath.add(raw)
  try {
    const version = readOwnProperty(raw, 'version', budget.foreignRealmRecords)
    if (version !== 1) {
      throw new TypeError(`Unsupported GErrorJSON version: ${String(version)}`)
    }
    const code = assertCode(readOwnProperty(raw, 'code', budget.foreignRealmRecords))

    const message = readOwnProperty(raw, 'message', budget.foreignRealmRecords)
    if (typeof message !== 'string') {
      throw new TypeError('GErrorJSON.message must be a string')
    }
    if (utf8ByteLength(message) > DEFAULT_MAX_MESSAGE_BYTES) {
      throw new RangeError(`GErrorJSON.message exceeds ${DEFAULT_MAX_MESSAGE_BYTES} UTF-8 bytes`)
    }

    const rawDetails = readOwnProperty(raw, 'details', budget.foreignRealmRecords)
    if (!Array.isArray(rawDetails)) {
      throw new TypeError('GErrorJSON.details must be an array')
    }
    if (rawDetails.length > DEFAULT_MAX_DETAILS) {
      throw new RangeError(`GErrorJSON.details exceeds maximum count (${DEFAULT_MAX_DETAILS})`)
    }
    const details: ErrorDetail[] = []
    for (let i = 0; i < rawDetails.length; i += 1) {
      const entry = readOwnArrayEntry(
        rawDetails,
        i,
        budget.foreignRealmRecords,
        'GErrorJSON.details must not be sparse',
      )
      details.push(validateDetail(entry, budget.foreignRealmRecords))
    }

    const rawInfo = readOwnProperty(raw, 'info', budget.foreignRealmRecords)
    const info =
      rawInfo !== undefined ? validateErrorInfo(rawInfo, budget.foreignRealmRecords) : undefined
    assertNoErrorInfoConflict(info, details)

    const rawDiagnostics = readOwnProperty(raw, 'diagnostics', budget.foreignRealmRecords)
    const diagnostics =
      rawDiagnostics !== undefined
        ? validateDiagnostics(rawDiagnostics, budget.foreignRealmRecords)
        : undefined

    const rawCause = readOwnProperty(raw, 'cause', budget.foreignRealmRecords)
    const cause = rawCause !== undefined ? validateCause(rawCause, depth + 1, budget) : undefined

    let errors: GErrorJSON[] | undefined
    const rawErrors = readOwnProperty(raw, 'errors', budget.foreignRealmRecords)
    if (rawErrors !== undefined) {
      if (!Array.isArray(rawErrors)) {
        throw new TypeError('GErrorJSON.errors must be an array')
      }
      if (rawErrors.length > DEFAULT_MAX_ERRORS) {
        throw new RangeError(`GErrorJSON.errors exceeds maximum count (${DEFAULT_MAX_ERRORS})`)
      }
      if (rawErrors.length > 0) {
        errors = []
        for (let i = 0; i < rawErrors.length; i += 1) {
          const entry = readOwnArrayEntry(
            rawErrors,
            i,
            budget.foreignRealmRecords,
            'GErrorJSON.errors must not be sparse',
          )
          errors.push(validateNode(entry, depth + 1, budget))
        }
      }
    }

    return {
      version: 1,
      code,
      message,
      ...(info !== undefined ? { info } : {}),
      details,
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      ...(cause !== undefined ? { cause } : {}),
      ...(errors !== undefined ? { errors } : {}),
    }
  } finally {
    budget.activePath.delete(raw)
  }
}

export function validateGErrorJSONWithStats(
  raw: unknown,
  options?: ValidationOptions,
  foreignRealmRecords = false,
): { readonly value: GErrorJSON; readonly nodesUsed: number } {
  const policy = resolveValidationPolicy(options)
  const budget: ValidationBudget = {
    remainingNodes: policy.maxNodes,
    maxDepth: policy.maxDepth,
    maxNodes: policy.maxNodes,
    foreignRealmRecords,
    activePath: new WeakSet(),
  }
  const validated = validateNode(raw, 0, budget)
  const totalBytes = utf8ByteLength(JSON.stringify(validated))
  if (totalBytes > policy.maxBytes) {
    throw new RangeError(`GErrorJSON exceeds maximum serialized size (${policy.maxBytes} bytes)`)
  }
  return {
    value: validated,
    nodesUsed: policy.maxNodes - budget.remainingNodes,
  }
}

/**
 * Validates untrusted `unknown` input against the canonical `GErrorJSON`
 * schema and security budgets, returning a sanitized, detached snapshot.
 *
 * @throws {TypeError} On structural, type, version, `Code`, or Base64 errors.
 * @throws {RangeError} When depth, node, detail, or UTF-8 byte budgets are exceeded.
 */
export function validateGErrorJSON(raw: unknown, options?: ValidationOptions): GErrorJSON {
  return validateGErrorJSONWithStats(raw, options).value
}
