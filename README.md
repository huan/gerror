# GError

**Native by behavior. Standard by semantics. Portable by representation. Serializable by design.**

[![NPM](https://github.com/huan/gerror/actions/workflows/npm.yml/badge.svg)](https://github.com/huan/gerror/actions/workflows/npm.yml)
[![npm version](https://img.shields.io/npm/v/gerror.svg)](https://www.npmjs.com/package/gerror)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

GError v2 is a universal error architecture bridging native ECMAScript `Error`, plain JSON data (`GErrorJSON`) for Redux/CQRS/event sourcing, `google.rpc.Status` (`gerror-protobuf`), and ConnectRPC (`gerror-connect`).

## Packages

| Package | Description | Runtime Dependencies | Compatibility |
|---|---|---|---|
| [`gerror`](packages/gerror) | Core `GError`, `Code`, `GErrorJSON`, normalization & bounded serialization | Zero | Node.js `>=24`, Deno `2.x`, Browsers (WinterTC), native ESM |
| [`gerror-protobuf`](packages/gerror-protobuf) | Bidirectional `GError` / `GErrorJSON` <-> `google.rpc.Status` adapter using Protobuf-ES v2 & `gerror.v1.ErrorContext` | `gerror`, `@bufbuild/protobuf` | Node.js `>=24`, Deno `2.x`, Browsers |
| [`gerror-connect`](packages/gerror-connect) | Bidirectional `GError` <-> `ConnectError` adapter for ConnectRPC v2 | `gerror`, `gerror-protobuf`, `@connectrpc/connect`, `@bufbuild/protobuf` | Node.js `>=24`, Deno `2.x`, Browsers |

## Installation

```bash
# Core only (zero runtime dependencies)
npm install gerror

# With Protobuf google.rpc.Status support
npm install gerror gerror-protobuf @bufbuild/protobuf

# With ConnectRPC v2 support
npm install gerror gerror-protobuf gerror-connect @connectrpc/connect @bufbuild/protobuf
```

Upgrading from `1.0.x`? See the [v1 to v2 Migration Guide](docs/migration-v1.md).

---

## Public API Overview

The entire `gerror` core runtime API consists of **6 pieces** (`import { Code, GError } from 'gerror'`):

| API | Role | Notes |
|---|---|---|
| `Code` | Frozen enum (`1..16`) of Google RPC failure codes | `OK` (`0`) is excluded and rejected |
| `new GError(message?, options?)` | Native `Error` subclass with `code`, `info`, `details`, `cause` | `message` is optional (same as `new Error()`) |
| `GError.isGError(value)` | Unforgeable `#isGError` brand check | Rejects spoofed `{ name: 'GError' }` objects |
| `GError.hasCode(value, code)` | Checks the normalized failure code across copies and realms | Returns a boolean. An unreadable value yields `false` if normalization or code access throws. An invalid or missing code throws `TypeError`. |
| `GError.from(value)` | Normalizes any `unknown` thrown value into `GError` | Defaults to `Code.Unknown`; idempotent on `GError` |
| `err.toJSON(options?)` / `GError.fromJSON(jsonOrString, options?)` | Plain `GErrorJSON` snapshot & untrusted restoration | `fromJSON()` accepts both `GErrorJSON` objects and JSON strings |

Use `GError.hasCode(err, Code.Unimplemented)` to check whether a provider reported an unsupported operation. Use `GError.isGError(err)` when you need to narrow a value to this package’s own `GError` type.

**Save vs. Send:** Persist or replay locally with `err.toJSON()` / `GError.fromJSON()` (keeps `cause` by default; pass `{ overflow: 'throw' }` for durable writes), or send across RPC boundaries with `toStatus()` / `fromStatus()` (`gerror-protobuf`) and `toConnectError()` / `fromConnectError()` (`gerror-connect`). Both paths omit `diagnostics` by default, and RPC adapters redact `cause` on send. Only `cause` receives an `omitted` marker (see [Architecture](docs/architecture.md) for degradation details).

## Drop-In Native ECMAScript `Error`

`GError` is a direct subclass of standard ECMAScript `Error` (`class GError extends Error`). Any library, framework, logger, or test runner that expects a standard `Error` works with `GError` out of the box—you can adopt `GError` gradually without rewriting existing `catch` blocks:

- **Full native compatibility:** `err instanceof Error`, `Error.isError(err)`, `util.types.isNativeError(err)`, `err.message`, `err.stack`, and `err.cause` (including explicit `cause: undefined` / `null`) all behave identically to built-in `Error` subclasses (`TypeError`, `RangeError`).
- **Seamless subclassing:** Extend `GError` just like `Error` (`class AuthError extends GError { ... }`) to create domain error hierarchies (`fromJSON()`, `fromStatus()`, and `fromConnectError()` always restore a base `GError` instance; put application identity in `err.info.reason`).
- **Structured upgrades without breaking `Error` consumers:** Standard `Error` handlers continue to read `err.message`, `err.stack`, and `err.cause`, while GError-aware code and wire adapters (`JSON.stringify`, `gerror-protobuf`, `gerror-connect`) also read `err.code`, `err.details`, and `toJSON()`.

---

## Usage Scenarios & Examples

### 1. Creating, Throwing & Subclassing `GError`

```ts
import { Code, GError } from 'gerror'

// Zero-argument parity with native Error()
const empty = new GError() // message: '', code: Code.Unknown

// Standard failure with canonical Code and causal Error
const err = new GError('Contact not found', {
  code: Code.NotFound,
  cause: new Error('Database returned 0 rows'),
})

console.log(err instanceof Error) // true
console.log(GError.isGError(err)) // true
console.log(err.code) // Code.NotFound (5), read-only
console.log(err.details) // [], frozen

// Typed subclass: prefer passing code/details through super() to keep them read-only
class ContactNotFoundError extends GError {
  constructor(contactId: string, cause?: unknown) {
    super(`Contact ${contactId} not found`, { code: Code.NotFound, cause })
  }
}
```

### 2. Catching & Normalizing `unknown` Errors (`GError.from()`)

Use `GError.from(value)` at `catch (err: unknown)` boundaries:

```ts
import { Code, GError } from 'gerror'

try {
  await riskyOperation()
} catch (thrown: unknown) {
  const err = GError.from(thrown)
  // - Existing GError: returned unchanged (idempotent)
  // - Native Error: wrapped with `cause: thrown` (preserves `instanceof` & stack)
  // - AggregateError (e.g. Promise.any): exposes `err.errors`
  // - Primitives / plain objects / cycles: safely wrapped as Code.Unknown
  console.error(err.code, err.message, err.cause)
}
```

> **Important:** Use `GError.from(thrown)` for arbitrary thrown values (`Code.Unknown` by default). To restore a serialized `GErrorJSON` snapshot *with* its `Code`, always use `GError.fromJSON(json)`.
>
> **Standard `GError.from()` inferences (two rules only):**
>
> | Input (`Error.isError(val)`) | Mapped `Code` | Preserved `cause` |
> |---|---|---|
> | `name === 'AbortError'` (`DOMException`, Node `AbortError`) | `Code.Cancelled` (`1`) | Original error |
> | `name === 'TimeoutError'` (`AbortSignal.timeout()`) | `Code.DeadlineExceeded` (`4`) | Original error |
>
> **Aggregate construction:** Pass `errors` directly to `new GError('batch failed', { code: Code.Internal, errors })` alongside any `Iterable<unknown>`.

### 3. Plain JSON Snapshots (`Redux` / `CQRS` / Event Sourcing / Logging)

```ts
import { Code, GError, type GErrorJSON } from 'gerror'

const err = new GError('Order rejected', {
  code: Code.FailedPrecondition,
  cause: new Error('Insufficient balance'),
})

// 1. Snapshot (defaults: diagnostics: 'omit', cause: 'include', overflow: 'degrade')
const snapshot: GErrorJSON = err.toJSON()
const strictSnapshot: GErrorJSON = err.toJSON({ overflow: 'throw' })

// 2. Restore from either a GErrorJSON object OR a raw JSON string (1 MiB pre-parse guard)
const fromObj = GError.fromJSON(snapshot)
const fromStr = GError.fromJSON(JSON.stringify(snapshot))

// 3. Logging with JSON.stringify() automatically uses overflow: 'degrade' on size-limit overflows (caller detailPolicy errors still propagate)
console.log(JSON.stringify({ err }))
```

See [examples/redux-cqrs.ts](examples/redux-cqrs.ts) for a full runnable example.

### 4. Error Identity (`info`: `domain`, `reason`, `metadata`)

Give an error a stable, machine-readable identity with `info` (the fields of
`google.rpc.ErrorInfo`). Callers branch on `err.info?.reason` instead of
parsing messages:

```ts
import { Code, GError } from 'gerror'

const err = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  info: {
    domain: 'wechaty.dev',
    reason: 'PUPPET_NOT_READY',
    metadata: { puppetId: 'p1', attempt: '1' },
  },
})

err.info // { domain: 'wechaty.dev', reason: 'PUPPET_NOT_READY', metadata: { puppetId: 'p1', attempt: '1' } } (frozen)
```

- `err.info` has type `GErrorInfo` (`import type { GErrorInfo } from 'gerror'`),
  distinct from `gerror-protobuf`'s `ErrorInfo` (the generated protobuf
  message type).

- `domain` and `reason` are non-empty strings of up to 256 UTF-8 bytes each.
  Optional `metadata` accepts up to 32 string entries (128 bytes per key,
  512 per value). The combined identity fields have a 12 KiB limit.
- `info` counts toward `maxBytes`. Degradation shortens the message first
  and retains identity when it fits.
- On the wire, `toStatus()` / `toConnectError()` send `info` as one
  `google.rpc.ErrorInfo` detail, so Go, Java and other gRPC peers read it
  natively. The receivers lift a lone representable detail. Ambiguous or
  unrepresentable identities stay in `details` with their original bytes.
- Identity has one home: passing `info` together with a `google.rpc.ErrorInfo`
  entry in `details` throws `TypeError`.

**Migrating from `ErrorInfo` in `details` (2.1 and earlier).** A lone
`ErrorInfo` detail without `info` is still accepted. Prefer `info` for new
code. Receivers changed in 2.2.0: `fromStatus()` and `fromConnectError()`
move a lone canonical `ErrorInfo` out of `details` into `info`, so code that
scans `err.details` for it finds nothing; read `err.info` (or use
`unpackDetail(detail, ErrorInfoSchema)` when 2+ `ErrorInfo` details are present).
For stored `GErrorJSON`, parse the JSON and run `upgradeJSON()` from
`gerror-protobuf` (which takes a parsed `GErrorJSON` object) before
`GError.fromJSON()` to move a lone representable legacy detail into `info` on each
node. A 2.1.0 JSON reader accepts the new snapshot but ignores `info`.

```ts
import { GError } from 'gerror'
import { upgradeJSON } from 'gerror-protobuf'

const err = GError.fromJSON(upgradeJSON(JSON.parse(storedJson)))
err.info?.reason
```

### 5. Protobuf `google.rpc.Status` & ConnectRPC v2

```ts
import { fromBinary, toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { fromConnectError, toConnectError } from 'gerror-connect'
import { fromStatus, StatusSchema, toStatus } from 'gerror-protobuf'

const err = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  cause: new Error('Puppet not started'),
})

// Protobuf Status round trip (causes are redacted on the wire by default; pass { cause: 'include' } to forward)
const status = toStatus(err, { cause: 'include' })
const wireBytes = toBinary(StatusSchema, status)
const decoded = fromStatus(fromBinary(StatusSchema, wireBytes))

// ConnectRPC v2 round trip (non-GError inputs fail closed to Code.Internal / 'internal error')
const connectErr = toConnectError(err)
const fromConnect = fromConnectError(connectErr)
```

See [examples/protobuf-connect.ts](examples/protobuf-connect.ts) for a runnable example with `google.rpc.ErrorInfo`.

### 6. Options & Redaction (`SerializationOptions` / `ValidationOptions`)

| Option | Default (`toJSON()`) | Default (`toStatus()` / `toConnectError()`) | Purpose |
|---|---|---|---|
| `diagnostics` | `'omit'` | `'omit'` | `'include'` attaches `name`, `stack`, `originalCode` recursively |
| `cause` | `'include'` | `'redact'` | `'redact'` emits `{ kind: 'omitted', reason: 'redacted' }` without reading cause getters or charging budgets |
| `overflow` | `'degrade'` | `'degrade'` | `'degrade'` bounds oversized payloads to a minimal envelope instead of throwing `RangeError` (pass `{ overflow: 'throw' }` for strict failure) |
| `detailPolicy` | `undefined` | `undefined` | Filter or transform each `ErrorDetail` before serialization |
| `maxDepth` / `maxNodes` / `maxBytes` | `8` / `128` / `65536` | `8` / `128` / `65536` | Bounded traversal & size budgets (hard caps: `32` / `1024` / `1048576`) |

```ts
const safe = err.toJSON({
  diagnostics: 'omit',
  detailPolicy: (detail) =>
    detail.typeUrl === 'type.googleapis.com/google.rpc.DebugInfo' ? undefined : detail,
})
```

---

## Canonical Codes

`Code` defines the 16 canonical Google RPC failure codes (`1..16`, `PascalCase`) and excludes `OK` (`0`).

| Code | Value | Code | Value |
|---|---:|---|---:|
| `Code.Cancelled` | 1 | `Code.FailedPrecondition` | 9 |
| `Code.Unknown` | 2 | `Code.Aborted` | 10 |
| `Code.InvalidArgument` | 3 | `Code.OutOfRange` | 11 |
| `Code.DeadlineExceeded` | 4 | `Code.Unimplemented` | 12 |
| `Code.NotFound` | 5 | `Code.Internal` | 13 |
| `Code.AlreadyExists` | 6 | `Code.Unavailable` | 14 |
| `Code.PermissionDenied` | 7 | `Code.DataLoss` | 15 |
| `Code.ResourceExhausted` | 8 | `Code.Unauthenticated` | 16 |

For application-specific identity, attach `google.rpc.ErrorInfo` (`domain`, `reason`, `metadata`) rather than inventing custom numeric codes.

## Documentation

- [Architecture](docs/architecture.md) — Three canonical representations, package boundaries, and `ErrorContext` schema
- [Security & Resource Policy](docs/security.md) — Disclosure defaults, resource budgets, and untrusted input validation
- [Migrating from v1 to v2](docs/migration-v1.md) — Breaking changes and symbol-by-symbol migration guide
- [Phase 0 Design Decisions](docs/phase-0-decisions.md) — Prior-art audit and ADR summary
- [Changelog](CHANGELOG.md) & [Contributing](CONTRIBUTING.md)

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
