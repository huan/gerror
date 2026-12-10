# Changelog

All notable changes to this project will be documented in this file.

## [2.7.0] - 2026-12-10

**Semver note:** this minor release contains breaking TypeScript and wire changes. It is a deliberate exception, approved in [#67](https://github.com/huan/gerror/issues/67), because gerror v2 has no external developers yet (Wechaty, its only consumer, upgrades in step). There is no 2.6.0. Mixed 2.x and 2.7 peers are unsupported: decoding serialized `google.rpc.Status` bytes across 2.5 and 2.7 can throw, **or it can succeed with silently changed data** (for example, a 2.7 `diagnostics.name` read by 2.5 decodes as `"\n\tTypeError"`). A successful decode therefore cannot tell you which schema the producer used. Upgrade every client and server together, and drain stored or replayed `Status` bytes (queues, caches, logs) written by older versions. `GErrorJSON` v1 is a separate format and is unchanged.

### Changed
- **Breaking (wire): `gerror.v1.ErrorContext` redesigned from scratch (`#67`):** It now maps one-to-one onto `GErrorJSON`: `ErrorContext { Diagnostics diagnostics = 1; oneof cause { google.rpc.Status error = 2; google.protobuf.Value value = 3; OmittedReason omitted = 4; } repeated google.rpc.Status errors = 5; }`, with `Diagnostics { optional string name; optional string stack; oneof original_code { double number; string text; } }` and a top-level `OmittedReason` enum. Numeric `originalCode` values travel as `double` and come back as numbers (previously non-`int32` numbers came back as strings).
- **Breaking (wire): stacks move into `ErrorContext.diagnostics`:** `toStatus()` no longer emits a `google.rpc.DebugInfo` tagged `"gerror.v1.stack"`. `fromStatus()` no longer reserves or rejects any `DebugInfo`; every `DebugInfo` (including one with the old tag) is an ordinary application detail.
- **`gerror-connect` forwards every detail as raw bytes:** `toConnectError()` sends each `Status` detail as `{ type, value }`, identical on the gRPC, gRPC-Web and Connect transports. `ConnectErrorOptions` is now `SerializationOptions`.
- **Malformed `ErrorContext` throws `TypeError`:** a detail whose bytes don't decode throws `TypeError('Malformed gerror.v1.ErrorContext detail', { cause })` (it was a `RangeError` or plain `Error` from the decoder), so `fromConnectError(..., { onInvalid: 'fallback' })` degrades it. A nonfinite `original_code.number` also throws `TypeError`.
- **Lockstep peers `^2.7.0`:** `gerror-protobuf` and `gerror-connect` require `gerror` (and `gerror-protobuf`) `^2.7.0`.

### Removed
- **Breaking: `createGErrorRegistry()` from `gerror-protobuf` and the `registry` option from `gerror-connect`:** Details no longer need a schema registry. For readable output use `fromStatus(status).toJSON()`; to read a typed detail use `unpackDetail(detail, Schema)`.
- **Breaking: `ErrorContextSchema`, `ErrorContext`, `OmittedCauseSchema`, `OmittedCause` and `OmittedCause_Reason` exports:** `ErrorContext` is an internal wire format. Non-TypeScript peers generate it from the BSR module `buf.build/wechaty/gerror` (label `v2.7.0`).
- **Breaking: `upgradeJSON()` from `gerror-protobuf`:** It migrated 2.1-era `GErrorJSON` with `google.rpc.ErrorInfo` in `details`; no such snapshots exist outside development.

### CI
- `buf breaking` is skipped only when the `.proto` tree matches `packages/gerror-protobuf/buf-breaking-approved.sha256` (one-shot approval of this schema; `buf lint` always runs). The file is removed after 2.7.0 is verified on the BSR.

## [2.5.0] - 2026-12-10

### Added
- `GError.hasCode(value, code)` matches a normalized failure code across package copies and realms. It returns a boolean without narrowing the input type. An invalid or missing code throws `TypeError`.

## [2.4.0] - 2026-12-10

### Removed
- **Breaking: `ErrorInfo` type alias from `gerror`:** Overrides the 2.3.0 note that `ErrorInfo` *"remains an alias of the same type until 3.0"*. Migration: replace `import type { ErrorInfo } from 'gerror'` with `import type { GErrorInfo } from 'gerror'`.
- **Breaking: `errorInfo()` helper from `gerror-protobuf`:** Migration: read `err.info` directly for `domain`/`reason`, pass `create(ErrorInfoSchema, err.info)` when a protobuf `ErrorInfo` message is needed (e.g., `toBinary(ErrorInfoSchema, ...)`), or scan `details` with `unpackDetail(d, ErrorInfoSchema)` for legacy/duplicate `ErrorInfo` details (and call `upgradeJSON()` for legacy `GErrorJSON`).

### Changed
- **Lockstep peers `^2.4.0`:** `gerror-protobuf` and `gerror-connect` require `gerror` (and `gerror-protobuf`) `^2.4.0` in lockstep.

## [2.3.0] - 2026-12-10

### Added
- **`GErrorInfo` type (`#57`):** `gerror` exports `GErrorInfo` (`{ domain, reason, metadata? }`) as the type of `err.info`, `GErrorOptions.info` and `GErrorJSON.info`, named like `GErrorJSON` / `GErrorOptions`. It can be imported next to `gerror-protobuf`'s generated `ErrorInfo` message without an alias. Type-only; no runtime change.

### Deprecated
- **`ErrorInfo` type from `gerror` (`#57`):** Use `GErrorInfo`. `ErrorInfo` remains an alias of the same type until 3.0; it collided with `gerror-protobuf`'s `ErrorInfo` (the protobuf message returned by the deprecated `errorInfo()`).

### Changed
- **Lockstep peers `^2.3.0`:** `gerror-protobuf` and `gerror-connect` require `gerror` (and `gerror-protobuf`) `^2.3.0`, because their declarations use `GErrorInfo`.

### Documentation
- `gerror-protobuf` and `gerror-connect` READMEs: `toStatus()` / `toConnectError()` fail closed on a `GError` from another installed copy; `GError.from()` bridges it, but also sends plain `Error` messages as `Code.Unknown`.

## [2.2.0] - 2026-12-10

### Added
- **Polyglot JSON Schema, Python conformance & `proto/` packaging (`#49`):** Published structural `GErrorJSON` v1 JSON Schema at `gerror/schema/gerror-json.v1.json` with bidirectional conformance tests against `validate.ts`, added `proto/` to `gerror-protobuf` `"files"` and `buf.build/huan/gerror` to `buf.yaml`, and added Python 3 ⇄ TypeScript conformance fixtures (`tests/fixtures/python/conformance.py`, `tests/interoperability/python-fixtures.test.ts`) plus `docs/python-interop.md`.
- **First-class `err.info` / `GErrorJSON.info` (`#45`):** Added optional bounded, immutable `info?: ErrorInfo` (`{ domain, reason, metadata? }`) to `GError`, `GErrorOptions`, and `GErrorJSON` (preserved across `overflow: 'degrade'`, rejecting simultaneous `info` + `google.rpc.ErrorInfo` detail with `TypeError`). Persisted `GErrorJSON` with `info` requires `gerror >= 2.2.0` to preserve identity; use `toStatus()` for mixed-version transport. In `gerror-protobuf`, `toStatus()` packs `info`, `fromStatus()` lifts a lone faithful canonical `type.googleapis.com/google.rpc.ErrorInfo` detail into `err.info` (leaving custom-prefix, 2+, or unrepresentable details in `details[]`), `upgradeJSON(json)` recursively upgrades legacy `GErrorJSON`, and `errorInfo()` is deprecated in favor of `err.info`.
- **Cross-copy `GError.from()` bridge (`#44`, Decision 11):** `GError.from()` now recognizes foreign-copy and cross-realm `GError` instances (including subclasses) via `Error.isError(value)` + callable `toJSON()` validated through `GError.fromJSON()`, preserving `code`, `details`, `errors`, `cause`, and `diagnostics` while keeping `GError.isGError()` strict to `#isGError`.
- **Constructor `options.errors` (`#48`):** `new GError(message?, { code, errors })` now accepts `errors?: Iterable<unknown>`, normalizing members under the same bounded aggregate rules as `GError.from(new AggregateError(...))` (omitting empty `errors: []`).
- **Standard `AbortError` & `TimeoutError` mapping (`#47`):** `GError.from()` now maps native `Error.isError` instances named `'AbortError'` to `Code.Cancelled` and `'TimeoutError'` to `Code.DeadlineExceeded` (covering `DOMException`, Node `timers/promises` / `events.once` aborts, and cross-realm errors while keeping the original error as `cause` with no `originalCode`, and preserving cross-realm `Error` causes in `toJSON()`). `Object.create(Error.prototype)` and `Proxy`-wrapped errors take the generic object path, and cross-realm `AggregateError`s remain on the plain-error path.

### Changed
- **Cyclic `GErrorJSON` rejection:** `GError.fromJSON()` now throws `TypeError` (`Cyclic reference in GErrorJSON...`) immediately on cyclic object graphs instead of exhausting the node/depth budget with `RangeError`.
- **Receivers lift identity out of `details` (`#45`):** `fromStatus()` and `fromConnectError()` now move a lone canonical `google.rpc.ErrorInfo` from `details` into `err.info` (2.1.0 left it in `details`). Code that scans `err.details` for it finds nothing; read `err.info`, or the deprecated `errorInfo()`, which handles both shapes.
- **Unified `detailPolicy`, own-property decoding & `upgradeJSON()` hardening (`#53`, `#55`, `#56`):**
  - `toJSON({ detailPolicy })` and `toStatus(..., { detailPolicy })` apply `detailPolicy` to `err.info` once per node before `maxBytes` sizing and `overflow: 'degrade'`: returning `undefined` omits `info`, returning the detail unchanged keeps `info`, and returning any other detail omits `info` and emits that replacement in `details[]`.
  - `GError.fromJSON()` now ignores inherited (prototype) properties, reading own properties only.
  - `upgradeJSON(json)` accepts an object only (not a JSON string), lifts only canonical `type.googleapis.com/google.rpc.ErrorInfo`, drops unknown root keys, and leaves malformed nodes (`>32` details, sparse arrays, extra wrapper/detail keys) unchanged so `fromJSON(upgradeJSON(bad))` matches `fromJSON(bad)`.
  - **Upgrade note:** Upgrade `gerror`, `gerror-protobuf`, and `gerror-connect` together (`^2.2.0` lockstep `peerDependencies`; mixed `2.1`/`2.2` installs fail peer resolution). Upgrade receiving services first, because a `2.1.0` JSON reader silently ignores `info`.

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
