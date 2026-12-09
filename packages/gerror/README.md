# gerror

**Native by behavior. Standard by semantics. Portable by representation. Serializable by design.**

Zero-dependency universal error core for ECMAScript and WinterTC runtimes (Node.js >= 24, Deno, and modern browsers).

## Installation

```bash
npm install gerror@next
```

## Quick Start

```ts
import { Code, GError } from 'gerror'

const err = new GError('Contact not found', {
  code: Code.NotFound,
  cause: new Error('Database returned 0 rows'),
})

// Native ECMAScript Error behavior
console.log(err instanceof Error) // true
console.log(err instanceof GError) // true
console.log(GError.isGError(err)) // true

// Plain JSON-safe snapshot for Redux, CQRS, and event sourcing
// (diagnostics such as name/stack are omitted by default)
const data = err.toData()
const json = JSON.stringify(data)
const restored = GError.parse(json)
```

## Features

- **Native `Error` inheritance:** `GError extends Error` with unforgeable `#isGError` branding (`GError.isGError()`).
- **Canonical Google RPC `Code`:** All 16 failure codes (`1..16`, `PascalCase`); `OK` (`0`) is excluded and rejected.
- **Plain JSON-safe `GErrorData`:** Versioned (`version: 1`) snapshot via three symmetric pairs: `toData()` ↔ `GError.fromData()`, `toJSON()` ↔ `GError.fromJSON()`, and `GError.stringify()` ↔ `GError.parse()`.
- **Loss-aware normalization:** `GError.from(value)` safely wraps arbitrary thrown values, `AggregateError`s, and causes without inferring RPC codes from arbitrary `.code` fields.
- **Security & resource budgets:** Active-path `WeakSet` cycle detection, bounded depth/nodes/UTF-8 bytes, strict RFC 4648 Base64 validation, and prototype-pollution guards.
- **Zero runtime dependencies:** Uses only standard ECMAScript + `TextEncoder`/`TextDecoder` (no `Buffer`, `process`, or `fs`).

## Subpath Exports

- **`gerror/limits`** (semver-covered): Exports the 12 default resource budget constants (`DEFAULT_MAX_DEPTH`, `DEFAULT_MAX_NODES`, `DEFAULT_MAX_BYTES`, `DEFAULT_MAX_MESSAGE_BYTES`, `DEFAULT_MAX_STACK_BYTES`, `DEFAULT_MAX_DETAILS`, `DEFAULT_MAX_DETAIL_BYTES`, `DEFAULT_MAX_TYPE_URL_BYTES`, `DEFAULT_MAX_ERRORS`) and hard caps (`HARD_CAP_MAX_DEPTH`, `HARD_CAP_MAX_NODES`, `HARD_CAP_MAX_BYTES`) without expanding `Object.keys(import('gerror'))`.

## Ecosystem

- [`gerror-protobuf`](https://www.npmjs.com/package/gerror-protobuf) — Bidirectional `GError` / `GErrorData` <-> `google.rpc.Status` adapter.
- [`gerror-connect`](https://www.npmjs.com/package/gerror-connect) — Bidirectional `GError` <-> `ConnectError` adapter for ConnectRPC v2.

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and v1 migration guides.

## License

Apache-2.0
