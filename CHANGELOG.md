# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **`gerror/limits` subpath export:** Semver-covered subpath exporting the 12 core resource budget defaults (`DEFAULT_MAX_*`) and hard caps (`HARD_CAP_*`), shared by `gerror-protobuf`.
- **Connect receive fallback (`#26`):** Added `fromConnectError(error, { onInvalid: 'fallback' })` (keeping strict `'throw'` as the default) for bounded client-side recovery on malformed wire metadata.
- **Connect relay fallback (`#28`, Decision 14):** `toConnectError(error, options)` forwards `onInvalid: 'fallback'` when relaying an existing `ConnectError` under default `overflow: 'degrade'` (preserving upstream code/message with empty details).

### Changed
- **Minimalist core & adapter API:** Optional `message` in `new GError(message?, options?)`; renamed `GErrorData` → `GErrorJSON`, `dataToStatus()` → `jsonToStatus()`, `statusToData()` → `statusToJSON()`; unified `toJSON(options?)` + `GError.fromJSON(jsonOrString)` and removed `toData()`, `fromData()`, `parse()`, and `stringify()`.
- **Default wire `cause` redaction (`#24` Row 16):** `toStatus()` and `toConnectError()` now default `cause` to `'redact'` (emitting `{ kind: 'omitted', reason: 'redacted' }` during serialization without charging redacted causes to wire budgets or reading cause getters), while `toJSON()` keeps `cause: 'include'` and `jsonToStatus()` remains a low-level no-policy converter.
- **`toStatus()` & `toConnectError()` non-`GError` privacy default & wire-only relay (`#24` Row 11):** Non-`GError` (and non-`ConnectError` for `toConnectError()`) inputs now map to `Code.Internal` / `'internal error'` (origin-free, no stack/cause leak even under `{ diagnostics: 'include' }`); `toConnectError()` keeps the original value locally on `connectError.cause` and relays existing `ConnectError` wire state only (never sending process-local `ConnectError.cause` over the wire).
- **Strict `toConnectError()` options validation (`#28`):** Passing `null` or non-object `options` to `toConnectError()` now throws `TypeError`, matching `fromConnectError()` and core serialization options.
- **Eager Base64 validation (`#24` Row 2):** `new GError(..., { details })` now validates `detail.value` as strict padded RFC 4648 Base64 at construction time.
- **Read-only `code`, `details`, and frozen `Code` (`#24` Rows 3 & 17):** `err.code` and `err.details` are defined as `{ writable: false, configurable: true }` own properties (class-field overrides on subclasses are allowed but writable; prefer `super(msg, { code, details })`; invalid subclass `code` overrides throw `TypeError` on serialization even under `overflow: 'degrade'`), and `Code` is frozen via `Object.freeze(Code)`.
- **Forward-compatible `GErrorJSON` v1 decoding (`#24` Row 9):** Unknown root keys on `version: 1` `GErrorJSON` are ignored on decode while sub-objects (`ErrorDetail`, `ErrorDiagnostics`, `ErrorCause`) remain strictly checked.
- **Native `Error` wrapping in `GError.from()` (`#24` Row 10):** Non-aggregate native `Error` instances are wrapped directly via `cause: original` (preserving `instanceof` and throw-site stacks as a live `cause` object, adding 1 node and 1 depth level); static factories (`from`, `fromJSON`) return base `GError` instances (`#24` Row 18).

## [2.1.0-alpha.0] - 2026-11-27

### Added
- Clean-slate GError v2 monorepo with three packages: `gerror`, `gerror-protobuf`, and `gerror-connect`.
- Canonical `Code` (`1..16`, `PascalCase`, `OK = 0` excluded) and `GError extends Error` with unforgeable `#isGError` branding.
- Versioned plain JSON snapshot `GErrorJSON` (`version: 1`) with `toJSON()`, `toJSON()`, `fromJSON()`, `fromJSON()`, `fromJSON()`, and `JSON.stringify()`.
- Bounded traversal, `WeakSet` cycle detection, `detailPolicy` hook, and explicit `diagnostics` disclosure (`omit` by default).
- `gerror-protobuf`: bidirectional `GError` / `GErrorJSON` <-> `google.rpc.Status` mapping with `gerror.v1.ErrorContext` and Go interoperability fixtures.
- `gerror-connect`: bidirectional `GError` <-> `ConnectError` mapping for ConnectRPC v2 with transport metadata isolation.

### Breaking Changes (from 1.0.x)
- Replaced `new GError(payload)` with `new GError(message, options?)`.
- Removed `Code.OK` (`0`) and switched `Code` keys to `PascalCase`.
- Removed v1 Wechaty/Puppet coupling and utilities (`timeoutPromise`, `TimeoutPromiseGError`, `wrapAsyncError`, `isEcmaError`, `isGrpcStatus`, `VERSION`).
- Switched to native ESM-only and Node.js `>=26` / Deno / WinterTC baseline.
