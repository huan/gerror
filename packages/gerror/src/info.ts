/**
 * Validation and snapshotting of `GErrorInfo`, the error's identity
 * (`google.rpc.ErrorInfo` fields: `domain`, `reason`, `metadata`).
 *
 * Owns the single rule set shared by `new GError(…, { info })` and
 * `GError.fromJSON()`: shape, non-empty `domain` / `reason`, string-only
 * `metadata`, the `DEFAULT_MAX_INFO_*` byte limits, and the "one home for
 * identity" rule that rejects `info` together with a `google.rpc.ErrorInfo`
 * entry in `details`. Zero dependencies: it never decodes protobuf bytes, and
 * recognizes an `ErrorInfo` detail by its type URL only.
 */

import type { ErrorDetail, GErrorInfo } from './data.ts'
import {
  DEFAULT_MAX_INFO_DOMAIN_BYTES,
  DEFAULT_MAX_INFO_METADATA_ENTRIES,
  DEFAULT_MAX_INFO_METADATA_KEY_BYTES,
  DEFAULT_MAX_INFO_METADATA_VALUE_BYTES,
  DEFAULT_MAX_INFO_REASON_BYTES,
  utf8ByteLength,
} from './limits.ts'

const ALLOWED_INFO_KEYS = new Set(['domain', 'reason', 'metadata'])
const ERROR_INFO_TYPE_NAME = 'google.rpc.ErrorInfo'

/**
 * Returns `true` when `typeUrl` names `google.rpc.ErrorInfo` (any URL prefix,
 * matching how `unpackDetail()` resolves type names).
 */
export function isErrorInfoTypeUrl(typeUrl: string): boolean {
  return typeUrl.slice(typeUrl.lastIndexOf('/') + 1) === ERROR_INFO_TYPE_NAME
}

/**
 * Throws `TypeError` when `info` is set and `details` also carries a
 * `google.rpc.ErrorInfo`: identity has exactly one home per error.
 */
export function assertSingleIdentity(
  info: unknown,
  details: readonly ErrorDetail[],
  label: string,
): void {
  if (info !== undefined && details.some((detail) => isErrorInfoTypeUrl(detail.typeUrl))) {
    throw new TypeError(
      `${label} must not combine info with a google.rpc.ErrorInfo detail; use info only`,
    )
  }
}

function isRecord(value: unknown, foreignRealmRecords: boolean): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null) {
    return true
  }
  return foreignRealmRecords && Object.getPrototypeOf(proto) === null
}

/** Reads an own data property; accessors are rejected so no caller code runs. */
function readOwn(obj: Record<string, unknown>, key: string, label: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(obj, key)
  if (desc === undefined) {
    return undefined
  }
  if (!('value' in desc)) {
    throw new TypeError(`Accessor property "${key}" is not allowed in ${label}`)
  }
  return desc.value
}

function boundedString(value: unknown, maxBytes: number, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  if (utf8ByteLength(value) > maxBytes) {
    throw new RangeError(`${label} exceeds ${maxBytes} UTF-8 bytes`)
  }
  return value
}

/**
 * Validates `raw` as a `GErrorInfo` (with optional `metadata`) and returns a
 * detached, deeply frozen snapshot whose `metadata` is always present.
 *
 * `label` names the input in error messages (`GError options.info`,
 * `GErrorJSON.info`). `foreignRealmRecords` also accepts null-prototype-chain
 * records from another realm, like the `GErrorJSON` validator.
 *
 * @throws {TypeError} On a non-object, unknown keys, accessors, empty or
 *   non-string `domain` / `reason`, non-string metadata values, or disallowed
 *   metadata keys (`__proto__`, `constructor`, `prototype`).
 * @throws {RangeError} When a `DEFAULT_MAX_INFO_*` limit is exceeded.
 */
export function snapshotInfo(raw: unknown, label: string, foreignRealmRecords = false): GErrorInfo {
  if (!isRecord(raw, foreignRealmRecords)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_INFO_KEYS.has(key)) {
      throw new TypeError(`Unexpected property "${key}" on ${label}`)
    }
  }
  const domain = boundedString(
    readOwn(raw, 'domain', label),
    DEFAULT_MAX_INFO_DOMAIN_BYTES,
    `${label}.domain`,
  )
  const reason = boundedString(
    readOwn(raw, 'reason', label),
    DEFAULT_MAX_INFO_REASON_BYTES,
    `${label}.reason`,
  )

  const rawMetadata = readOwn(raw, 'metadata', label)
  const metadata: Record<string, string> = {}
  if (rawMetadata !== undefined) {
    if (!isRecord(rawMetadata, foreignRealmRecords)) {
      throw new TypeError(`${label}.metadata must be a plain object`)
    }
    const keys = Object.keys(rawMetadata)
    if (keys.length > DEFAULT_MAX_INFO_METADATA_ENTRIES) {
      throw new RangeError(
        `${label}.metadata exceeds maximum entries (${DEFAULT_MAX_INFO_METADATA_ENTRIES})`,
      )
    }
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new TypeError(`Disallowed key "${key}" in ${label}.metadata`)
      }
      if (utf8ByteLength(key) > DEFAULT_MAX_INFO_METADATA_KEY_BYTES) {
        throw new RangeError(
          `${label}.metadata key exceeds ${DEFAULT_MAX_INFO_METADATA_KEY_BYTES} UTF-8 bytes`,
        )
      }
      const value = readOwn(rawMetadata, key, `${label}.metadata`)
      if (typeof value !== 'string') {
        throw new TypeError(`${label}.metadata values must be strings`)
      }
      if (utf8ByteLength(value) > DEFAULT_MAX_INFO_METADATA_VALUE_BYTES) {
        throw new RangeError(
          `${label}.metadata value exceeds ${DEFAULT_MAX_INFO_METADATA_VALUE_BYTES} UTF-8 bytes`,
        )
      }
      metadata[key] = value
    }
  }

  return Object.freeze({ domain, reason, metadata: Object.freeze(metadata) })
}

/** A detached, plain (unfrozen) copy of `info` for JSON output. */
export function cloneInfo(info: GErrorInfo): GErrorInfo {
  return { domain: info.domain, reason: info.reason, metadata: { ...info.metadata } }
}
