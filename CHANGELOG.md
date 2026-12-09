# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **Error identity in core (`#45`, supersedes Decision 12):** `new GError(message, { info: { domain, reason, metadata? } })` and the frozen `err.info` / optional `GErrorJSON.info` carry `google.rpc.ErrorInfo` fields without protobuf. `info` is validated with UTF-8 byte limits (new `DEFAULT_MAX_INFO_*` in `gerror/limits`), counts toward `maxBytes`, and survives `overflow: 'degrade'`. Combining `info` with a `google.rpc.ErrorInfo` entry in `details` throws `TypeError`; a lone legacy `ErrorInfo` detail without `info` remains valid.
- **Wire mapping for `info` (`gerror-protobuf`, `gerror-connect`):** `toStatus()` / `toConnectError()` pack `info` as the first `google.rpc.ErrorInfo` detail; `fromStatus()` / `fromConnectError()` lift exactly one valid `ErrorInfo` into `info` (two or more, or one core rejects, stay in `details`). The packed `ErrorInfo` does not count against the 32-detail budget on decode.
- **`upgradeJSON(json)` (`gerror-protobuf`):** Returns a copy of pre-`info` `GErrorJSON` with each node's lone valid `ErrorInfo` detail moved into `info` (including `cause.error` and `errors[]`), for use before `GError.fromJSON()`.
- **Cross-copy `GError.from()` bridge (`#44`, Decision 11):** `GError.from()` now recognizes foreign-copy and cross-realm `GError` instances (including subclasses) via `Error.isError(value)` + callable `toJSON()` validated through `GError.fromJSON()`, preserving `code`, `details`, `errors`, `cause`, and `diagnostics` while keeping `GError.isGError()` strict to `#isGError`.
- **Constructor `options.errors` (`#48`):** `new GError(message?, { code, errors })` now accepts `errors?: Iterable<unknown>`, normalizing members under the same bounded aggregate rules as `GError.from(new AggregateError(...))` (omitting empty `errors: []`).
- **Standard `AbortError` & `TimeoutError` mapping (`#47`):** `GError.from()` now maps native `Error.isError` instances named `'AbortError'` to `Code.Cancelled` and `'TimeoutError'` to `Code.DeadlineExceeded` (covering `DOMException`, Node `timers/promises` / `events.once` aborts, and cross-realm errors while keeping the original error as `cause` with no `originalCode`, and preserving cross-realm `Error` causes in `toJSON()`). `Object.create(Error.prototype)` and `Proxy`-wrapped errors take the generic object path, and cross-realm `AggregateError`s remain on the plain-error path.

### Changed
- **Lone `ErrorInfo` decodes into `info`:** A `Status` or `ConnectError` carrying exactly one valid `google.rpc.ErrorInfo` now decodes with that entry in `info` instead of `details` (other details keep their order). Code that read it from `details` should read `err.info` (or the deprecated `errorInfo(err)`, which handles both).
- **Forward compatibility:** `GErrorJSON` containing `info` is rejected by gerror ≤ 2.1 readers (strict own keys). Wire `Status` remains readable by every version.
- **Cyclic `GErrorJSON` rejection:** `GError.fromJSON()` now throws `TypeError` (`Cyclic reference in GErrorJSON...`) immediately on cyclic object graphs instead of exhausting the node/depth budget with `RangeError`.

### Deprecated
- **`errorInfo(err)` (`gerror-protobuf`):** Read `err.info` instead. It now returns `err.info` when set (as an `ErrorInfo` message) and otherwise keeps the 2.1 first-detail fallback.

## [2.1.0] - 2026-12-09

### Added
- **`gerror/limits` subpath export:** Semver-covered subpath exporting the 12 core resource budget defaults (`DEFAULT_MAX_*`) and hard caps (`HARD_CAP_*`), shared by `gerror-protobuf`.
- **Overflow degrade policy (`#19`, Decision 10, `#39`):** Added `SerializationOptions.overflow?: 'throw' | 'degrade'` (defaulting to `'degrade'` across `toJSON()`, `toStatus()`, and `toConnectError()`, with `{ overflow: 'throw' }` opt-in).
- **Connect receive fallback (`#26`):** Added `fromConnectError(error, { onInvalid: 'fallback' })` (keeping strict `'throw'` as the default) for bounded client-side recovery on malformed wire metadata.
- **Connect relay fallback (`#28`, Decision 14):** `toConnectError(error, options)` forwards `onInvalid: 'fallback'` when relaying an existing `ConnectError` under default `overflow: 'degrade'` (preserving upstream code/message with empty details).

### Changed
- **Reserved `gerror.v1.stack` `DebugInfo` (`#41`, `#42`):** `toStatus()` / `toConnectError()` reject user `details` containing a `gerror.v1.stack`-tagged `google.rpc.DebugInfo` (like `ErrorContext`), and `fromStatus()` rejects more than one per `Status` with `TypeError`. Ordinary `DebugInfo` entries are unaffected.
- **Minimalist core & adapter API (`#39`, `#40`):** Optional `message` in `new GError(message?, options?)`; renamed `GErrorData` → `GErrorJSON`; unified `toJSON(options?)` + `GError.fromJSON(jsonOrString)` and removed `toData()`, `fromData()`, `parse()`, `stringify()`, `jsonToStatus()`, and `statusToJSON()` from public exports.
- **Node.js `>=24` baseline & `es2024` target (`#21`, `#24` Row 15):** Lowered package `engines.node` to `>=24` and pinned `tsconfig.base.json` `"target"` to `"es2024"`.
- **Default wire `cause` redaction (`#24` Row 16):** `toStatus()` and `toConnectError()` now default `cause` to `'redact'` (emitting `{ kind: 'omitted', reason: 'redacted' }` during serialization without charging redacted causes to wire budgets or reading cause getters), while `toJSON()` keeps `cause: 'include'`.
- **`toStatus()` & `toConnectError()` non-`GError` privacy default & wire-only relay (`#24` Row 11, `#38`):** Non-`GError` (and non-`ConnectError` for `toConnectError()`) inputs now map to `Code.Internal` / `'internal error'` (origin-free, no stack/cause leak even under `{ diagnostics: 'include' }`); `toConnectError()` keeps the original value locally on `connectError.cause` and relays existing `ConnectError` wire state only (never sending process-local `ConnectError.cause` over the wire).
- **Strict `toConnectError()` options validation (`#28`):** Passing `null` or non-object `options` to `toConnectError()` now throws `TypeError`, matching `fromConnectError()` and core serialization options.
- **Eager Base64 validation (`#24` Row 2):** `new GError(..., { details })` now validates `detail.value` as strict padded RFC 4648 Base64 at construction time.
- **Read-only `code`, `details`, and frozen `Code` (`#24` Rows 3 & 17):** `err.code` and `err.details` are defined as `{ writable: false, configurable: true }` own properties (class-field overrides on subclasses are allowed but writable; prefer `super(msg, { code, details })`; invalid subclass `code` overrides throw `TypeError` on serialization even under `overflow: 'degrade'`), and `Code` is frozen via `Object.freeze(Code)`.
- **Forward-compatible `GErrorJSON` v1 decoding (`#24` Row 9):** Unknown root keys on `version: 1` `GErrorJSON` are ignored on decode while sub-objects (`ErrorDetail`, `ErrorDiagnostics`, `ErrorCause`) remain strictly checked.
- **Native `Error` wrapping in `GError.from()` (`#24` Row 10):** Non-aggregate native `Error` instances are wrapped directly via `cause: original` (preserving `instanceof` and throw-site stacks as a live `cause` object, adding 1 node and 1 depth level); static factories (`from`, `fromJSON`) return base `GError` instances (`#24` Row 18).

## [2.1.0-alpha.0] - 2026-11-27

### Added
- Clean-slate GError v2 monorepo with three packages: `gerror`, `gerror-protobuf`, and `gerror-connect`.
- Canonical `Code` (`1..16`, `PascalCase`, `OK = 0` excluded) and `GError extends Error` with unforgeable `#isGError` branding.
- Versioned plain JSON snapshot `GErrorData` (`version: 1`) with `toData()`, `toJSON()`, `fromData()`, `fromJSON()`, `parse()`, and `stringify()`.
- Bounded traversal, `WeakSet` cycle detection, `detailPolicy` hook, and explicit `diagnostics` disclosure (`omit` by default).
- `gerror-protobuf`: bidirectional `GError` / `GErrorData` <-> `google.rpc.Status` mapping with `gerror.v1.ErrorContext` and Go interoperability fixtures.
- `gerror-connect`: bidirectional `GError` <-> `ConnectError` mapping for ConnectRPC v2 with transport metadata isolation.

### Breaking Changes (from 1.0.x)
- Replaced `new GError(payload)` with `new GError(message, options?)`.
- Removed `Code.OK` (`0`) and switched `Code` keys to `PascalCase`.
- Removed v1 Wechaty/Puppet coupling and utilities (`timeoutPromise`, `TimeoutPromiseGError`, `wrapAsyncError`, `isEcmaError`, `isGrpcStatus`, `VERSION`).
- Switched to native ESM-only and Node.js `>=26` / Deno / WinterTC baseline.
