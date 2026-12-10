# gerror-connect

Bidirectional `GError` <-> `ConnectError` adapter for [ConnectRPC v2](https://connectrpc.com/).

## Installation

```bash
npm install gerror gerror-protobuf gerror-connect @connectrpc/connect @bufbuild/protobuf
```

## Public API Overview

| API | Role | Notes |
|---|---|---|
| `toConnectError(error, options?)` | `GError` / unknown / `ConnectError` -> `ConnectError` | Defaults `cause: 'redact'`, `overflow: 'degrade'`; non-`GError` maps to `Code.Internal` / `'internal error'` |
| `fromConnectError(error, options?)` | `ConnectError` -> `GError` | Defaults to `onInvalid: 'throw'`; pass `{ onInvalid: 'fallback' }` for bounded recovery |

## Quick Start

### 1. Basic Server / Client Round-Trip

```ts
import { Code, GError } from 'gerror'
import { fromConnectError, toConnectError } from 'gerror-connect'

const err = new GError('Contact not found', {
  code: Code.NotFound,
  cause: new Error('Database returned 0 rows'),
})

// Defaults to cause: 'redact' on the wire, while preserving err locally on connectErr.cause
const connectErr = toConnectError(err)
const restored = fromConnectError(connectErr)

console.log(restored.code === Code.NotFound) // true
console.log(restored.message) // 'Contact not found'
```

### 2. Typed Details & Client Recovery (`onInvalid: 'fallback'`)

```ts
import { Code, GError } from 'gerror'
import { fromConnectError, toConnectError } from 'gerror-connect'

const err = new GError('Token expired', {
  code: Code.Unauthenticated,
  info: { domain: 'auth.example.com', reason: 'TOKEN_EXPIRED', metadata: { userId: 'u_123' } },
})

const restored = fromConnectError(toConnectError(err), { onInvalid: 'fallback' })
console.log(restored.info?.reason) // 'TOKEN_EXPIRED'
```

## Security & Semantics

- Preserves `ConnectError.rawMessage` (never the `[code]`-prefixed `message`).
- Maps canonical `Code` (1–16), typed Protobuf details via `gerror-protobuf`, and local `cause` without leaking `ConnectError.cause` when relaying an existing `ConnectError` across hops.
- A `GError` from another installed `gerror` copy is not `GError.isGError()`, so it fails closed like any non-`GError`. `toConnectError(GError.from(error))` bridges such copies and keeps their `code` and `info`, but `GError.from()` also turns a plain `Error` into `Code.Unknown` with its message, which then goes on the wire: use it only where sending those messages is acceptable.
- Never copies `ConnectError.metadata` (`Headers` such as `authorization` or `cookie`) into `GError.details`.
- Forwards every `Status` detail (including gerror's own `ErrorContext`) as a raw `{ type, value }` entry, so no schema registry is needed and the encoding is the same on the Connect, gRPC and gRPC-Web transports. ConnectRPC normalizes custom `typeUrl` prefixes to `type.googleapis.com/<typeName>`; use `gerror-protobuf` `toStatus()` if custom `typeUrl` prefixes must be preserved verbatim.

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and examples.

## License

Apache-2.0
