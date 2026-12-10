# gerror-protobuf

Bidirectional `GError` <-> `google.rpc.Status` adapter using [Protobuf-ES v2](https://github.com/bufbuild/protobuf-es) and `gerror.v1.ErrorContext`.

## Installation

```bash
npm install gerror gerror-protobuf @bufbuild/protobuf
```

## Public API Overview

`gerror-protobuf` exposes the following functions plus generated Protobuf-ES v2 schemas and types:

| API | Role | Notes |
|---|---|---|
| `toStatus(error, options?)` | Encode `GError` -> `google.rpc.Status` | Defaults `cause: 'redact'`, `overflow: 'degrade'`; non-`GError` maps to `Code.Internal` / `'internal error'` |
| `fromStatus(status, options?)` | Decode `google.rpc.Status` -> `GError` | Enforces `ValidationOptions` budgets & rejects `OK` (`0`) or duplicate `ErrorContext` |
| `packDetail(schema, value)` | Pack a Protobuf detail -> `{ typeUrl, value }` | Use in `new GError(..., { details: [...] })` |
| `unpackDetail(detail, schema)` | Unpack a single `ErrorDetail` -> typed message | Returns `undefined` when `typeUrl` doesn't match `schema.typeName` |
| `upgradeJSON(json)` | Upgrade legacy `GErrorJSON` snapshots | Lifts a lone `google.rpc.ErrorInfo` detail into `json.info` (leaves 2+ in `details`) |
| `createGErrorRegistry(...extraFiles)` | Create a Protobuf-ES v2 `Registry` | Preloaded with `gerror.v1.ErrorContext` + 10 standard `google.rpc.*` detail schemas |

**Migrating from `errorInfo()` (removed in 2.4.0):** Read `err.info` directly for `domain`/`reason`. If you need a generated protobuf `ErrorInfo` message (e.g., for `toBinary(ErrorInfoSchema, ...)`), construct `create(ErrorInfoSchema, err.info)` when `err.info !== undefined`; if `err.info` is absent (e.g., a legacy `GError` constructed with a packed `ErrorInfo` detail or 2+ duplicates), scan `err.details` with `unpackDetail(detail, ErrorInfoSchema)`.

**Foreign copies:** A `GError` from another installed `gerror` copy is not `GError.isGError()`, so it fails closed like any non-`GError`. `toStatus(GError.from(error))` bridges such copies and keeps their `code` and `info`, but `GError.from()` also turns a plain `Error` into `Code.Unknown` with its message, which then goes on the wire: use it only where sending those messages is acceptable.

Re-exported schemas & types: `StatusSchema`, `ErrorContextSchema`, `OmittedCauseSchema`, `OmittedCause_Reason`, and standard `google.rpc.*` error details (`ErrorInfoSchema`, `RetryInfoSchema`, `DebugInfoSchema`, `BadRequestSchema`, `PreconditionFailureSchema`, `QuotaFailureSchema`, `ResourceInfoSchema`, `RequestInfoSchema`, `HelpSchema`, `LocalizedMessageSchema`).

## Quick Start

### 1. Binary `google.rpc.Status` Round-Trip

```ts
import { fromBinary, toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { fromStatus, StatusSchema, toStatus } from 'gerror-protobuf'

const err = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  cause: new Error('db connection refused'),
})

// Wire causes are redacted by default ({ kind: 'omitted', reason: 'redacted' });
// pass { cause: 'include' } only for trusted internal hops.
const status = toStatus(err, { cause: 'include' })
const wireBytes = toBinary(StatusSchema, status)

const restored = fromStatus(fromBinary(StatusSchema, wireBytes))
console.log(restored.code === Code.FailedPrecondition) // true
console.log(restored.cause) // GError: db connection refused
```

### 2. Typed Details & `err.info` (`ErrorInfo`, `RetryInfo`, etc.)

```ts
import { Code, GError } from 'gerror'
import { fromStatus, toStatus } from 'gerror-protobuf'

const err = new GError('Rate limit exceeded', {
  code: Code.ResourceExhausted,
  info: {
    domain: 'api.example.com',
    reason: 'QUOTA_EXCEEDED',
    metadata: { tier: 'free' },
  },
  cause: new Error('redis quota bucket key:user:42 exhausted'),
})

// Save (persistence): keeps cause and info by default, omits diagnostics by default
const saved = GError.fromJSON(err.toJSON())
console.log(saved.info?.reason, saved.info?.metadata) // 'QUOTA_EXCEEDED' { tier: 'free' }
console.log((saved.cause as Error).message) // 'redis quota bucket key:user:42 exhausted'
console.log(saved.diagnostics) // undefined

// Send (RPC wire): redacts cause and omits diagnostics by default, while keeping err.info
const restored = fromStatus(toStatus(err))
console.log(restored.info?.reason, restored.info?.metadata) // 'QUOTA_EXCEEDED' { tier: 'free' }
console.log(restored.toJSON().cause) // { kind: 'omitted', reason: 'redacted' }
console.log(restored.diagnostics) // undefined
```

### 3. ProtoJSON Serialization with `createGErrorRegistry()`

```ts
import { fromJson, toJson } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { createGErrorRegistry, fromStatus, StatusSchema, toStatus } from 'gerror-protobuf'

const registry = createGErrorRegistry()
const status = toStatus(new GError('Forbidden', { code: Code.PermissionDenied }))

const json = toJson(StatusSchema, status, { registry })
const restored = fromStatus(fromJson(StatusSchema, json, { registry }))
console.log(restored.code === Code.PermissionDenied) // true
```

### 4. Encoding from an Existing `GErrorJSON` Snapshot

If you have a persisted `GErrorJSON` snapshot, restore it with `GError.fromJSON()` first and opt in explicitly if you want verbatim cause, diagnostics, and strict overflow behavior:

```ts
const status = toStatus(GError.fromJSON(snapshot), {
  cause: 'include',
  diagnostics: 'include',
  overflow: 'throw',
})
```

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and examples.

## License

Apache-2.0
