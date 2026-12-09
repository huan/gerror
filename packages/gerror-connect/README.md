# gerror-connect

Bidirectional `GError` <-> `ConnectError` adapter for [ConnectRPC v2](https://connectrpc.com/).

## Installation

```bash
npm install gerror@next gerror-protobuf@next gerror-connect@next @connectrpc/connect @bufbuild/protobuf
```

## Quick Start

```ts
import { Code, GError } from 'gerror'
import { fromConnectError, toConnectError } from 'gerror-connect'

const err = new GError('Contact not found', {
  code: Code.NotFound,
  cause: new Error('Database returned 0 rows'),
})

const connectErr = toConnectError(err)
const restored = fromConnectError(connectErr)

console.log(restored.code === Code.NotFound) // true
console.log(restored.message) // 'Contact not found'
```

## Security & Semantics

- Preserves `ConnectError.rawMessage` (never the `[code]`-prefixed `message`).
- Maps canonical `Code` (1–16), typed Protobuf details via `gerror-protobuf`, and native `cause`.
- Never copies `ConnectError.metadata` (`Headers` such as `authorization` or `cookie`) into `GError.details`.
- Forwards unregistered `Any` details as raw `IncomingDetail` entries (`type` + `value` bytes). Note: ConnectRPC detail entries carry Protobuf type names without custom URL prefixes, so custom `typeUrl` prefixes normalize to `type.googleapis.com/<typeName>` across a Connect hop (use `gerror-protobuf` `toStatus()` if custom `typeUrl` prefixes must be preserved verbatim).
- `fromConnectError()` defaults to strict validation (`onInvalid: 'throw'`); opt into `{ onInvalid: 'fallback' }` for bounded client-side recovery. `toConnectError()` relays existing `ConnectError`s with `onInvalid: 'fallback'` under default `overflow: 'degrade'` (auditing gateways requiring strict intake with degraded outbound sizing should compose `toConnectError(fromConnectError(upstream))`).

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and examples.

## License

Apache-2.0
