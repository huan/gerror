/**
 * Canonical public data and options types for GError.
 *
 * Owns the plain JSON-safe `GErrorJSON` schema (`version: 1`) and the
 * `GErrorOptions` / `SerializationOptions` contracts shared across runtime,
 * JSON/Redux/CQRS, and wire adapters. Pure type definitions only.
 */

import type { Code } from './code.ts'

/**
 * Any JSON-compatible value allowed inside `ErrorCause` (`kind: 'value'`).
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/**
 * Opaque typed error detail matching `google.protobuf.Any` in JSON form.
 *
 * `value` is encoded as RFC 4648 standard Base64 so unknown Protobuf detail
 * bytes survive round trips without a schema registry.
 */
export interface ErrorDetail {
  readonly typeUrl: string
  readonly value: string
}

/**
 * Optional diagnostic metadata excluded by default for privacy.
 */
export interface ErrorDiagnostics {
  readonly name?: string
  readonly stack?: string
  readonly originalCode?: string | number
}

/**
 * Application identity of an error: the fields of `google.rpc.ErrorInfo`.
 *
 * `code` is the broad class a caller acts on; `reason` (unique within
 * `domain`) is the stable, machine-readable *why*, for example
 * `{ domain: 'wechaty.js.org', reason: 'PAYLOAD_NOT_FOUND' }`. AIP-193
 * recommends `UPPER_SNAKE_CASE` reasons of at most 63 characters; gerror
 * enforces only non-empty strings and the `DEFAULT_MAX_INFO_*` byte limits.
 *
 * At runtime and in `GErrorJSON`, `metadata` is always present (possibly
 * empty), because `google.rpc.ErrorInfo` cannot tell an empty map from an
 * absent one.
 */
export interface GErrorInfo {
  readonly domain: string
  readonly reason: string
  readonly metadata: Readonly<Record<string, string>>
}

/**
 * `GErrorInfo` as accepted by `new GError(message, { info })` and in
 * `GErrorJSON` input: `metadata` may be omitted.
 */
export interface GErrorInfoInit {
  readonly domain: string
  readonly reason: string
  readonly metadata?: Readonly<Record<string, string>>
}

/**
 * Bounded, loss-aware representation of an error cause.
 */
export type ErrorCause =
  | { readonly kind: 'error'; readonly error: GErrorJSON }
  | { readonly kind: 'value'; readonly value: JsonValue }
  | {
      readonly kind: 'omitted'
      readonly reason: 'cycle' | 'depth-limit' | 'size-limit' | 'unsupported-value' | 'redacted'
    }

/**
 * Canonical plain-object representation of a `GError` (`version: 1`).
 *
 * Safe for `JSON.stringify`, Redux state/actions, CQRS messages, and event
 * sourcing replay without runtime class prototypes or non-JSON values.
 */
export interface GErrorJSON {
  readonly version: 1
  readonly code: Code
  readonly message: string
  readonly details: readonly ErrorDetail[]
  /**
   * The error's identity (`google.rpc.ErrorInfo`), when it has one. It is the
   * only home of identity: `details` never also holds an `ErrorInfo` detail
   * alongside it.
   */
  readonly info?: GErrorInfo
  readonly diagnostics?: ErrorDiagnostics
  readonly cause?: ErrorCause
  readonly errors?: readonly GErrorJSON[]
}

/**
 * Options accepted by `new GError(message, options)`.
 */
export interface GErrorOptions extends ErrorOptions {
  readonly code?: Code
  readonly details?: readonly ErrorDetail[]
  /**
   * The error's identity. Must not be combined with a
   * `google.rpc.ErrorInfo` entry in `details` (a 2.1-style identity).
   */
  readonly info?: GErrorInfoInit
  readonly errors?: Iterable<unknown>
}

/**
 * Policy options controlling diagnostic disclosure, resource budgets, and
 * detail filtering during serialization.
 */
export interface SerializationOptions {
  readonly diagnostics?: 'omit' | 'include'
  readonly cause?: 'redact' | 'include'
  readonly overflow?: 'throw' | 'degrade'
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxBytes?: number
  readonly detailPolicy?: (detail: ErrorDetail) => ErrorDetail | undefined
}

/**
 * Resource budget options accepted by `GError.fromJSON()` (clamped to hard caps).
 */
export interface ValidationOptions {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxBytes?: number
}
