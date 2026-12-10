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
 * Structured machine-readable error identity: the fields of
 * `google.rpc.ErrorInfo` as plain data, the type of `GError#info`.
 *
 * Named `GErrorInfo` (like `GErrorJSON` / `GErrorOptions`) so it never collides
 * with `gerror-protobuf`'s `ErrorInfo`, which is the generated protobuf
 * message (with `$typeName`) returned by the deprecated `errorInfo()`.
 */
export interface GErrorInfo {
  readonly domain: string
  readonly reason: string
  readonly metadata?: Readonly<Record<string, string>>
}

/**
 * @deprecated Use `GErrorInfo`. Same type; kept for 2.2.0 imports until 3.0.
 * The name collides with `gerror-protobuf`'s generated `ErrorInfo` message.
 */
export type ErrorInfo = GErrorInfo

/**
 * Optional diagnostic metadata excluded by default for privacy.
 */
export interface ErrorDiagnostics {
  readonly name?: string
  readonly stack?: string
  readonly originalCode?: string | number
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
  readonly info?: GErrorInfo
  readonly details: readonly ErrorDetail[]
  readonly diagnostics?: ErrorDiagnostics
  readonly cause?: ErrorCause
  readonly errors?: readonly GErrorJSON[]
}

/**
 * Options accepted by `new GError(message, options)`.
 */
export interface GErrorOptions extends ErrorOptions {
  readonly code?: Code
  readonly info?: GErrorInfo
  readonly details?: readonly ErrorDetail[]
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
