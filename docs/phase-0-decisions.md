# Phase 0 — Prior-Art Audit and Design Decisions

> References: `huan/gerror#5` (Architectural RFC), `huan/gerror#6` (Extended Technical Reference)
> Status: Approved · Baseline branch: `main` (`103258a`, `gerror@1.0.16`)

## 1. v1 Audit Summary (`main`)

- **Public exports (`src/mod.ts`):** `GError`, `isEcmaError`, `isGError`, `isGrpcStatus`, `timeoutPromise`, `TimeoutPromiseGError`, `VERSION`, `wrapAsyncError`, and types `WrapAsync`, `WrapAsyncErrorCallback`, `EcmaError`, `GrpcStatus`.
- **Constructor (`src/gerror/gerror.ts`):** `new GError(payload: GrpcStatus | EcmaError)`, differing from v2's `new GError(message: string, options?: GErrorOptions)`.
- **Code enum (`src/gerror/grpc.ts`):** TypeScript `enum Code` with `SCREAMING_SNAKE_CASE` keys including `OK = 0`. v2 replaces this with a `const` object + literal union using `PascalCase` keys and excludes `OK`.
- **Details & Puppet coupling:** v1 stores `details?: string` (first detail or stack string) and unwraps `PuppetEventErrorPayload` (`{ data: string }`) inside `GError.from()`. v2 removes Wechaty/Puppet coupling from core and uses `readonly ErrorDetail[]` (`{ typeUrl, value }` in RFC 4648 Base64).
- **Serialization:** v1 `toJSON()` returns `{ code, details, message, name, stack }`. v2 separates runtime `GError` from plain JSON-safe `GErrorJSON` (`version: 1`) with explicit diagnostic disclosure (`omit` by default).

## 2. Registry & Dependency Verification

- **`gerror`:** Published on npm at `1.0.16` (maintainer `zixia <zixia@zixia.net>`).
- **`gerror-protobuf` & `gerror-connect`:** Available on npm (404).
- **Planned adapter dependencies:**
  - `@bufbuild/protobuf@2.17.0` — `(Apache-2.0 AND BSD-3-Clause)`
  - `@connectrpc/connect@2.3.0` — `Apache-2.0`
- **Prior art reference:** `serialize-error@13.1.0` — `MIT` (zero runtime dependencies in `gerror` core).

## 3. Approved Phase 0 Design Decisions

1. **Validation exceptions:** Throw standard `TypeError` (invalid types, schema, version, Base64, or `Code`), `RangeError` (budget/limit exceeded), and `SyntaxError` (from `JSON.parse` in `fromJSON()`). Core exports only `GError`, `Code`, and public types.
2. **Aggregate & per-detail limits:** `maxErrors = 32` (aggregate members per node, also bounded by shared `maxNodes = 128`), `maxDetailBytes = 16384` (decoded bytes per detail), `maxTypeUrlBytes = 512` (UTF-8 bytes), alongside `maxDepth = 8`, `maxBytes = 65536`, `message` 8192B, `stack` 16384B, and `32` details.
3. **Caller-supplied `SerializationOptions` limits:** Allow lowering limits; clamp values above hard caps (`maxDepth <= 32`, `maxNodes <= 1024`, `maxBytes <= 1048576`) and reject non-positive, non-integer, or non-finite values.
4. **Strict schema keys (`#24` Row 9 amendment):** Reject unexpected own keys on `ErrorDiagnostics`, `ErrorDetail`, and `ErrorCause` when decoding `version: 1`; ignore unknown root keys on `GErrorJSON` (`version: 1`) so `2.1` readers remain forward-compatible with additive `2.2` fields.
5. **Cause, sparse arrays, and truncation:**
   - Absent `cause` or explicit `cause: undefined` omits `cause`; explicit `cause: null` maps to `{ kind: 'value', value: null }`.
   - Sparse arrays in `value` causes normalize holes to `null` (matching `JSON.stringify`).
   - `cause` hitting depth/node/size limits emits `{ kind: 'omitted', reason: 'depth-limit' | 'size-limit' }`. Unrepresentable budget exhaustion throws `RangeError` rather than silently dropping data.
6. **Reserved-detail ownership & `DebugInfo`:** Match `type.googleapis.com/gerror.v1.ErrorContext` and `gerror.v1.stack`-tagged `google.rpc.DebugInfo` as reserved details rejected on `toStatus()`; allow at most one `ErrorContext` and at most one `gerror.v1.stack`-tagged `DebugInfo` on `fromStatus()` (rejecting duplicates with `TypeError`). Preserve ordinary/third-party `google.rpc.DebugInfo` entries.
7. **Empty `AggregateError`:** Omit `errors` when empty so `GErrorJSON` and proto3 `repeated google.rpc.Status errors = 5` remain 1:1.
8. **Original unknown RPC code:** Stored in `diagnostics.originalCode`, omitted by default when `diagnostics: 'omit'` and preserved when `diagnostics: 'include'`.
9. **Protobuf `Value` numbers:** Reject `NaN`, `Infinity`, and `-Infinity`; normalize `-0` to `0`.
10. **Overflow policy (`#19` / A1):** `SerializationOptions.overflow?: 'throw' | 'degrade'` defaults to `'degrade'` across `toJSON()`, `JSON.stringify(err)`, `toStatus()`, and `toConnectError()` (pass `{ overflow: 'throw' }` for strict persistence). Only branded library budget `RangeError`s degrade (to a minimal envelope with `details: []`, dropped `errors`/`diagnostics`, UTF-8-safe truncated `message` + `'…'`, and preserved `omittedCause` or `'size-limit'` if a cause existed); throwing `detailPolicy` callbacks and user getters always propagate. Decoding always rejects.
11. **Adapter peer dependencies & cross-copy bridge (`#8` / A2, `#44`):** `gerror-protobuf` declares `gerror` and `@bufbuild/protobuf` as `peerDependencies`; `gerror-connect` declares `gerror`, `gerror-protobuf`, and `@bufbuild/protobuf` as `peerDependencies`. `GError.isGError()` stays strict to `#isGError`, while `GError.from()` recognizes foreign-copy / cross-realm `GError`s (including subclasses) via `Error.isError(value)` + callable `toJSON()` validated through `GError.fromJSON()` (no `Symbol.for` brand needed).
12. **Application identity (updated by #45):** Core stores optional `info` in `GError` and `GErrorJSON` v1. RPC adapters encode it as `google.rpc.ErrorInfo` and lift a lone representable detail on decode. Legacy JSON details remain readable and can be migrated with `upgradeJSON()`. Published 2.1.0 JSON readers ignore the new field.
13. **Rehydrated diagnostics rule (`#10` / A4):** *Diagnostics on a rehydrated `GError` describe the origin, never the hop.* When `GError.fromJSON()` receives `GErrorJSON` without `diagnostics`, `diagnostics: {}` is preserved internally (normalized to `undefined` on `err.diagnostics`) so re-serialization never leaks the receiver's local stack.
14. **Connect relay fallback (`#22` / PR 2c, amending `#19` / Decision 10):** *When `toConnectError(error, options)` relays an existing `ConnectError` under default `overflow: 'degrade'`, its inbound `fromConnectError()` step uses `onInvalid: 'fallback'` so malformed upstream metadata degrades to a bounded `GError` that preserves the upstream code and message, instead of failing the relay (which connect-es servers surface as `Internal` / `"internal error"`, losing the upstream code; callers that wrap with `ConnectError.from()` would also expose the local validation message).* Under `{ overflow: 'throw' }`, inbound decode stays strict (`onInvalid: 'throw'`). Direct `fromConnectError()` keeps its strict `'throw'` default, and auditing gateways that require strict intake with degraded outbound size compose `toConnectError(fromConnectError(upstream), options)`.
15. **Non-`GError` privacy default at RPC boundaries (`#24` Row 11 / PR #33 & `toStatus` alignment):** Non-`GError` (and non-`ConnectError` for `toConnectError()`) inputs map to `Code.Internal` / `'internal error'` (origin-free via `GError.fromJSON`, zero wire details). `toConnectError()` attaches the original value locally as `connectError.cause`; existing `ConnectError` inputs take the relay branch first and forward wire state only (keeping process-local `ConnectError.cause` off the wire).
16. **Wire `cause` redaction at RPC boundaries (`#24` Row 16 / PR #35):** `SerializationOptions.cause?: 'redact' | 'include'` defaults to `'include'` in `toJSON()` and to `'redact'` in RPC adapters (`toStatus()`, `toConnectError()`). Redaction happens during serialization so redacted causes never consume wire budgets or trigger cause-property getters.
17. **Aggregate member messages (`#24`):** `AggregateError` member messages (`errors[].message`) follow the same caller-owned rule as root `err.message` (kept as-is at RPC boundaries; unhandled `AggregateError`s passed directly to `toStatus()` or `toConnectError()` fail closed to `Code.Internal` / `'internal error'` via Decision 15).
18. **Minimalist 5-piece API (`#39`, superseding #24 rows 1/7 and amending Decision 10):** Made `message` optional in `new GError(message?, options?)`; renamed `GErrorData` → `GErrorJSON`; unified `toJSON(options?)` (defaulting `overflow` to `'degrade'`) + `GError.fromJSON(jsonOrString, options?)` and removed `toData()`, `fromData()`, `parse()`, and `stringify()`.
19. **Minimalist `gerror-protobuf` public API:** Removed `jsonToStatus()` and `statusToJSON()` from `gerror-protobuf`'s public exports (keeping them internal for `toStatus()` / `fromStatus()`), leaving `GError <-> google.rpc.Status` (`toStatus`, `fromStatus`), typed detail helpers (`packDetail`, `unpackDetail`, `upgradeJSON`), `createGErrorRegistry`, and generated schemas.
20. **Code matching (#61, amends Decision 18):** `GError.hasCode(value, code)` compares the normalized top-level failure code across copies. `GError.isGError(value)` remains the local type guard.
