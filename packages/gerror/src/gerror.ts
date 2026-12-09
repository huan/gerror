/**
 * Core `GError` runtime class extending native ECMAScript `Error`.
 *
 * Owns native `Error` inheritance, canonical `Code` enforcement, immutable
 * `details` snapshots, unforgeable instance branding (`isGError`), and
 * delegation to normalization, serialization, and deserialization helpers.
 * Zero runtime dependencies.
 */

import { assertCode, Code } from './code.ts'
import type {
  ErrorDetail,
  ErrorDiagnostics,
  GErrorData,
  GErrorOptions,
  SerializationOptions,
  ValidationOptions,
} from './data.ts'
import { deserializeGError } from './deserialize.ts'
import { HARD_CAP_MAX_BYTES, validateStandardBase64 } from './limits.ts'
import { getGErrorMetadata, markGErrorInstance } from './metadata.ts'
import { normalizeToGError } from './normalize.ts'
import { serializeGError } from './serialize.ts'

/**
 * Validates and deep-copies an input `details` array into a frozen snapshot
 * so caller mutations cannot alter `GError.details`.
 *
 * @throws {TypeError} When `details` is not an array or contains invalid items.
 */
function copyDetails(details: readonly ErrorDetail[] | undefined): readonly ErrorDetail[] {
  if (details === undefined) {
    return Object.freeze([])
  }
  if (!Array.isArray(details)) {
    throw new TypeError('GError options.details must be an array')
  }
  const copied: ErrorDetail[] = []
  for (const item of details) {
    if (typeof item !== 'object' || item === null) {
      throw new TypeError('Each GError detail must have string typeUrl and value')
    }
    const typeUrl = item.typeUrl
    const value = item.value
    if (typeof typeUrl !== 'string' || typeof value !== 'string') {
      throw new TypeError('Each GError detail must have string typeUrl and value')
    }
    validateStandardBase64(value)
    copied.push(
      Object.freeze({
        typeUrl,
        value,
      }),
    )
  }
  return Object.freeze(copied)
}

/**
 * Universal error bridging native ECMAScript `Error`, Google RPC `Code`
 * semantics, and plain JSON-serializable `GErrorData`.
 */
export class GError extends Error {
  /**
   * Private brand field used by `GError.isGError()` to prevent name spoofing.
   */
  readonly #isGError = true

  /**
   * Canonical Google RPC failure code (1–16). Defaults to `Code.Unknown`.
   */
  readonly code: Code

  /**
   * Opaque typed error details (`typeUrl` + RFC 4648 Base64 `value`).
   */
  readonly details: readonly ErrorDetail[]

  /**
   * Creates a new `GError` with native `Error` behavior and optional RPC code,
   * `details`, and `cause`.
   *
   * Follows native `Error` / `InstallErrorCause` semantics: primitive `options`
   * (such as `null`) are ignored, and `cause` is forwarded only when `options`
   * is an object or function containing `'cause'`.
   *
   * `code` and `details` are defined as `{ writable: false, configurable: true }`
   * own properties. Class-field overrides (`override readonly code = ...`) are
   * allowed but writable; prefer `super(msg, { code, details })` to keep them
   * read-only.
   *
   * @throws {TypeError} When `options.code` is `0` (`OK`) or invalid, or when
   *   `options.details` is malformed or has invalid Base64 `value`.
   */
  constructor(message: string, options?: GErrorOptions) {
    const hasCause =
      (typeof options === 'object' || typeof options === 'function') &&
      options !== null &&
      'cause' in options

    super(message, hasCause ? { cause: options.cause } : undefined)

    this.code = options?.code === undefined ? Code.Unknown : assertCode(options.code)
    this.details = copyDetails(options?.details)
    Object.defineProperty(this, 'code', { writable: false, configurable: true })
    Object.defineProperty(this, 'details', { writable: false, configurable: true })
    markGErrorInstance(this)
  }

  /**
   * Read-only view of aggregate member errors when normalized from an
   * `AggregateError` or deserialized from `GErrorData.errors`.
   */
  get errors(): readonly Error[] | undefined {
    const stored = getGErrorMetadata(this)?.errors
    return stored !== undefined ? Object.freeze([...stored]) : undefined
  }

  /**
   * Read-only view of original or remote diagnostic metadata (`name`, `stack`,
   * `originalCode`) when captured by `GError.from()` or `GError.fromData()`.
   */
  get diagnostics(): ErrorDiagnostics | undefined {
    const stored = getGErrorMetadata(this)?.diagnostics
    if (
      stored === undefined ||
      (stored.name === undefined && stored.stack === undefined && stored.originalCode === undefined)
    ) {
      return undefined
    }
    return Object.freeze({ ...stored })
  }

  /**
   * Returns `true` only for actual `GError` instances (rejects plain objects
   * or other `Error` subclasses spoofing `name: 'GError'`).
   */
  static isGError(value: unknown): value is GError {
    return typeof value === 'object' && value !== null && #isGError in value
  }

  /**
   * Normalizes any thrown value into a `GError`.
   *
   * Existing `GError` instances are returned unchanged. Non-aggregate native
   * `Error`s are wrapped with `cause: original`—keeping the original `Error`
   * as a live object (adding 1 node and 1 depth level; getters or mutations
   * surface at serialization per Decision 10). `AggregateError`s, primitives,
   * `null`, `undefined`, and plain objects are wrapped as `Code.Unknown` without
   * inferring RPC codes from arbitrary `.code` properties. Static factories
   * always return base `GError` instances (not subclass instances).
   */
  static from(value: unknown): GError {
    return normalizeToGError(
      value,
      GError.isGError,
      (message, options) => new GError(message, options),
    )
  }

  /**
   * Validates untrusted canonical `GErrorData` and reconstructs a `GError`.
   *
   * Never executes remote constructors or overwrites the locally generated
   * `stack`. Remote diagnostics are preserved separately when present.
   *
   * @throws {TypeError} On invalid schema, version, `Code`, or Base64.
   * @throws {RangeError} When depth, node, detail, or byte limits are exceeded.
   */
  static fromData(data: unknown, options?: ValidationOptions): GError {
    return deserializeGError(data, (message, opts) => new GError(message, opts), options)
  }

  /**
   * Alias of `GError.fromData()`, completing the `toJSON()` ↔ `fromJSON()`
   * pair alongside `toData()` ↔ `fromData()` and `stringify()` ↔ `parse()`.
   *
   * @throws {TypeError} When validation fails.
   * @throws {RangeError} When resource budgets are exceeded.
   */
  static fromJSON(data: unknown, options?: ValidationOptions): GError {
    return GError.fromData(data, options)
  }

  /**
   * Parses a JSON string and validates it as canonical `GErrorData`.
   *
   * @throws {TypeError} When `json` is not a string or fails schema validation.
   * @throws {SyntaxError} When `json` is not valid JSON.
   * @throws {RangeError} When resource budgets are exceeded.
   */
  static parse(json: string, options?: ValidationOptions): GError {
    if (typeof json !== 'string') {
      throw new TypeError('GError.parse() requires a JSON string')
    }
    if (json.length > HARD_CAP_MAX_BYTES) {
      throw new RangeError(
        `GError.parse() input exceeds maximum size (${HARD_CAP_MAX_BYTES} bytes)`,
      )
    }
    return GError.fromData(JSON.parse(json), options)
  }

  /**
   * Normalizes `value` to a `GError` and serializes it under `options`
   * (defaults to `diagnostics: 'omit'`).
   */
  static stringify(value: unknown, options?: SerializationOptions): string {
    return JSON.stringify(GError.from(value).toData(options))
  }

  /**
   * Returns a detached, plain JSON-safe `GErrorData` snapshot (`version: 1`).
   *
   * Diagnostics (`name`, `stack`, `originalCode`) are omitted by default
   * unless `options.diagnostics === 'include'`.
   *
   * @throws {TypeError} When `this.code` was overridden to an invalid code
   *   (even under `overflow: 'degrade'`).
   */
  toData(options?: SerializationOptions): GErrorData {
    return serializeGError(this, options)
  }

  /**
   * Returns `this.toData({ overflow: 'degrade' })` with the default safe
   * disclosure policy (`diagnostics: 'omit'`).
   */
  toJSON(): GErrorData {
    return this.toData({ overflow: 'degrade' })
  }
}

Object.defineProperty(GError.prototype, 'name', {
  value: 'GError',
  writable: true,
  enumerable: false,
  configurable: true,
})
