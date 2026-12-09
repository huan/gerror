# GError v2 Architecture

**Native by behavior. Standard by semantics. Portable by representation. Serializable by design.**

## 1. Three Canonical Representations

GError v2 models a single logical failure across three representations:

```text
Native Error ──(GError.from)──▶ GError (runtime) ◀──(toJSON / fromJSON)──▶ GErrorJSON (plain JSON)
                                                                                 ▲
                                                                   (toStatus / fromStatus)
                                                                                 ▼
                                                                    google.rpc.Status (Protobuf)
                                                                                 ▲
                                                               (toConnectError / fromConnectError)
                                                                                 ▼
                                                                     ConnectError (ConnectRPC v2)
```

1. **`GError` (Runtime):** Extends native ECMAScript `Error` (`instanceof Error`, `instanceof GError`), carries canonical `code: Code` (1–16) and immutable `details: readonly ErrorDetail[]`, and preserves native `cause`.
2. **`GErrorJSON` (Plain JSON / Redux / CQRS):** Versioned (`version: 1`) plain-object snapshot safe for `JSON.stringify`, Redux actions/state, and event-sourcing replay.
3. **`google.rpc.Status` (Protobuf Wire):** *Placement rule: use a Google standard detail where one exists (`Status`, `ErrorInfo` for `info` / `RetryInfo`, `DebugInfo` for opted-in stacks); use [`gerror.v1.ErrorContext`](../packages/gerror-protobuf/proto/gerror/v1/error_context.proto) only for what `google.rpc` cannot express (`name`, `originalCode`, `cause`, `errors`).*

   | `GErrorJSON` Field | Protobuf Wire Location | Notes |
   |---|---|---|
   | `code` | `google.rpc.Status.code` | Canonical `1..16`; incoming `0` (`OK`) throws `TypeError`, unknown nonzero maps to `Code.Unknown` + `original_rpc_code`. |
   | `message` | `google.rpc.Status.message` | UTF-8 capped (`8192` bytes). |
   | `info` | `google.rpc.ErrorInfo` in `Status.details[]` | A lone representable identity is lifted into core on decode. |
   | `details[]` | `google.rpc.Status.details[]` (`google.protobuf.Any`) | Standard `google.rpc.*` details and opaque third-party `Any` bytes pass through untouched. |
   | `diagnostics.stack` | `google.rpc.DebugInfo` (`detail: "gerror.v1.stack"`) | Reuses Google's standard `DebugInfo` (at most one tagged entry per node). |
   | `diagnostics.name` | `ErrorContext.name` | Omitted unless `{ diagnostics: 'include' }`. |
   | `diagnostics.originalCode` | `ErrorContext.original_rpc_code` / `original_error_code` | Splits `int32` RPC codes vs string/non-`int32` codes. |
   | `cause` | `ErrorContext.cause` (`oneof`) | `error_cause` (`Status`), `value_cause` (`Value`), or `omitted_cause` (`OmittedCause`). |
   | `errors[]` | `ErrorContext.errors` (`repeated google.rpc.Status`) | Recursive `AggregateError` members. |

## 2. Package Boundaries

```text
gerror-connect  ──▶  gerror-protobuf  ──▶  gerror (zero runtime deps)
```

- **`gerror`:** Zero runtime dependencies, universal ECMAScript + WinterTC (`TextEncoder`/`TextDecoder`, no `Buffer`, `process`, or `fs`). Exports `GError`, `Code`, and public TypeScript types only (`ErrorCause`, `ErrorDetail`, `ErrorDiagnostics`, `GErrorJSON`, `GErrorOptions`, `JsonValue`, `SerializationOptions`).
- **`gerror-protobuf`:** Depends on `gerror` and `@bufbuild/protobuf`. Maps `GError` / `GErrorJSON` <-> `google.rpc.Status` using Buf-generated schemas (`StatusSchema`, `ErrorContextSchema`, and standard `google.rpc.*` error details).
- **`gerror-connect`:** Depends on `gerror`, `gerror-protobuf`, and `@connectrpc/connect`. Maps `GError` <-> `ConnectError` using `rawMessage`, canonical `Code`, and registered details.

## 3. Canonical Codes & Identity

`Code` defines the 16 canonical Google RPC failure codes (`1..16`) and excludes `OK` (`0`). Decoding `Status` with `code === 0` throws `TypeError`; unknown nonzero `int32` codes normalize to `Code.Unknown` with `originalCode` recorded in `diagnostics` (note: fractional or out-of-`int32` numeric `originalCode` values are serialized in `original_error_code` and return as strings after an RPC round-trip). Application-specific identity belongs in `info` (`domain`, `reason`, `metadata`, sent on the wire as one `google.rpc.ErrorInfo`), not custom numeric codes.

## 4. Public Exception & Overflow Matrix ("What Throws, and When")

| API | Default `overflow` | On Budget / Limit Overflow | On Invalid Input / Schema / `detailPolicy` Throw |
|---|---|---|---|
| `new GError(msg, opts)` | — | N/A | `TypeError` (invalid `code` / `0` / `details`) |
| `err.toJSON(opts?)` | `'degrade'` | Degrades to minimal envelope (throws `RangeError` with `{ overflow: 'throw' }` or tiny `maxBytes`) | `TypeError` / caller error propagates |
| `toStatus(err, opts?)` | `'degrade'` | Maps non-`GError` inputs to `Internal` / `'internal error'`; degrades to minimal `Status` (throws `RangeError` only with `{ overflow: 'throw' }` or tiny `maxBytes`) | `TypeError` (manual `ErrorContext` or `gerror.v1.stack` `DebugInfo`) / caller error propagates |
| `toConnectError(err, opts?)` | `'degrade'` | Degrades via `toStatus()` (maps non-`GError`/non-`ConnectError` inputs to `Internal` / `'internal error'` with local `cause`; relays existing `ConnectError` wire state only, using `onInvalid: 'fallback'` under `'degrade'`; throws `TypeError`/`RangeError` under `{ overflow: 'throw' }`) | `TypeError` / caller error propagates |
| `GError.fromJSON(input, opts?)` | strict | Always throws `RangeError` | `TypeError` (schema/Base64/keys) or `SyntaxError` (invalid JSON string) |
| `fromStatus(status, opts?)` | strict | Always throws `RangeError` | `TypeError` (`code === 0`, duplicate `ErrorContext` or `gerror.v1.stack` `DebugInfo`) |
| `fromConnectError(err, opts?)` | strict (`'throw'`) | Always throws `RangeError` (or bounded `GError` with `details: []` under `{ onInvalid: 'fallback' }`) | `TypeError` (non-`ConnectError`, invalid options, or caller getter error) |

> **Note on degraded minimal envelopes (loss-marking scope):** Only `cause` receives an explicit `omitted` marker. When `overflow: 'degrade'` triggers, the emitted `GErrorJSON` preserves `version: 1` and `code`, sets `details: []`, drops `diagnostics` and aggregate `errors` without markers (pass `{ overflow: 'throw' }` for durable writes), fits `message` to `DEFAULT_MAX_MESSAGE_BYTES` and `maxBytes` (appending `'…'` only if truncated), and preserves any existing `omittedCause` (or emits `{ kind: 'omitted', reason: 'size-limit' }` only if a cause was present).
