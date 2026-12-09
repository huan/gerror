# GError

**Native by behavior. Standard by semantics. Portable by representation. Serializable by design.**

[![NPM](https://github.com/huan/gerror/actions/workflows/npm.yml/badge.svg)](https://github.com/huan/gerror/actions/workflows/npm.yml)
[![npm version](https://img.shields.io/npm/v/gerror/next.svg)](https://www.npmjs.com/package/gerror)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

GError v2 is a universal error architecture bridging native ECMAScript `Error`, plain JSON data (`GErrorData`) for Redux/CQRS/event sourcing, `google.rpc.Status` (`gerror-protobuf`), and ConnectRPC (`gerror-connect`).

## Packages

| Package | Description | Runtime Dependencies | Compatibility |
|---|---|---|---|
| [`gerror`](packages/gerror) | Core `GError`, `Code`, `GErrorData`, normalization & bounded serialization | Zero | Node.js `>=24`, Deno `2.x`, Browsers (WinterTC), native ESM |
| [`gerror-protobuf`](packages/gerror-protobuf) | Bidirectional `GError` / `GErrorData` <-> `google.rpc.Status` adapter using Protobuf-ES v2 & `gerror.v1.ErrorContext` | `gerror`, `@bufbuild/protobuf` | Node.js `>=24`, Deno `2.x`, Browsers |
| [`gerror-connect`](packages/gerror-connect) | Bidirectional `GError` <-> `ConnectError` adapter for ConnectRPC v2 | `gerror`, `gerror-protobuf`, `@connectrpc/connect`, `@bufbuild/protobuf` | Node.js `>=24`, Deno `2.x`, Browsers |

## Installation

```bash
# Core only (zero runtime dependencies)
npm install gerror@next

# With Protobuf google.rpc.Status support
npm install gerror@next gerror-protobuf@next @bufbuild/protobuf

# With ConnectRPC v2 support
npm install gerror@next gerror-protobuf@next gerror-connect@next @connectrpc/connect @bufbuild/protobuf
```

## Quick Start

### 1. Core `GError` & Plain JSON (`Redux` / `CQRS` / Event Sourcing)

```ts
import { Code, GError } from 'gerror'

const err = new GError('Contact not found', {
  code: Code.NotFound,
  cause: new Error('Database returned 0 rows'),
})

// Native Error behavior
console.log(err instanceof Error) // true
console.log(GError.isGError(err)) // true

// Plain JSON-safe snapshot (diagnostics like name/stack are omitted by default)
// Three symmetric pairs: toData() <-> fromData(), toJSON() <-> fromJSON(), stringify() <-> parse()
// Use GError.from(value) to wrap arbitrary thrown values (defaults to Code.Unknown);
// use GError.fromData(data) / GError.fromJSON(data) / GError.parse(json) to restore snapshots with Code.
const data = err.toData()
const restored = GError.parse(JSON.stringify(data))
```

See [examples/redux-cqrs.ts](examples/redux-cqrs.ts) for a full runnable example.

### 2. Protobuf `google.rpc.Status` & ConnectRPC v2

```ts
import { toBinary, fromBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { fromStatus, StatusSchema, toStatus } from 'gerror-protobuf'
import { fromConnectError, toConnectError } from 'gerror-connect'

const err = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  cause: new Error('Puppet not started'),
})

// Protobuf Status round trip
const status = toStatus(err)
const wireBytes = toBinary(StatusSchema, status)
const decoded = fromStatus(fromBinary(StatusSchema, wireBytes))

// ConnectRPC v2 round trip
const connectErr = toConnectError(err)
const fromConnect = fromConnectError(connectErr)
```

See [examples/protobuf-connect.ts](examples/protobuf-connect.ts) for a runnable example with `google.rpc.ErrorInfo`.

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
