# gerror

**Native by behavior. Standard by semantics. Portable by representation. Serializable by design.**

Zero-dependency universal error core for ECMAScript and WinterTC runtimes (Node.js >= 24, Deno, and modern browsers).

## Installation

```bash
npm install gerror
```

## Public API Overview

`import { Code, GError } from 'gerror'` exports:

| API | Role | Notes |
|---|---|---|
| `Code` | Frozen enum (`1..16`) of Google RPC failure codes | `OK` (`0`) is excluded and rejected |
| `new GError(message?, options?)` | Native `Error` subclass with `code`, `details`, `cause` | `message` is optional (same as `new Error()`) |
| `GError.isGError(value)` | Unforgeable `#isGError` brand check | Rejects spoofed `{ name: 'GError' }` objects |
| `GError.hasCode(value, code)` | Checks the normalized failure code across copies and realms | Returns a boolean. An unreadable value yields `false` if normalization or code access throws. An invalid or missing code throws `TypeError`. |
| `GError.from(value)` | Normalizes any `unknown` thrown value into `GError` | Defaults to `Code.Unknown`; idempotent on `GError` |
| `err.toJSON(options?)` / `GError.fromJSON(jsonOrString, options?)` | Plain `GErrorJSON` snapshot & untrusted restoration | `fromJSON()` accepts both `GErrorJSON` objects and JSON strings |

Use `GError.hasCode(err, Code.Unimplemented)` to check whether a provider reported an unsupported operation. Use `GError.isGError(err)` when you need to narrow a value to this package’s own `GError` type.

## Drop-In Native ECMAScript `Error`

`GError` is a direct subclass of standard ECMAScript `Error` (`class GError extends Error`). Any library, framework, logger, or test runner that expects a standard `Error` works with `GError` out of the box—you can adopt `GError` gradually without rewriting existing `catch` blocks:

- **Full native compatibility:** `err instanceof Error`, `Error.isError(err)`, `util.types.isNativeError(err)`, `err.message`, `err.stack`, and `err.cause` (including explicit `cause: undefined` / `null`) all behave identically to built-in `Error` subclasses (`TypeError`, `RangeError`).
- **Seamless subclassing:** Extend `GError` just like `Error` (`class AuthError extends GError { ... }`) to create domain error hierarchies (`fromJSON()`, `fromStatus()`, and `fromConnectError()` always restore a base `GError` instance; put application identity in `info.reason`).
- **Structured upgrades without breaking `Error` consumers:** Standard `Error` handlers continue to read `err.message`, `err.stack`, and `err.cause`, while GError-aware code and wire adapters (`JSON.stringify`, `gerror-protobuf`, `gerror-connect`) also read `err.code`, `err.details`, and `toJSON()`.

---

## Usage Scenarios & Examples

### 1. Creating, Throwing & Subclassing `GError`

```ts
import { Code, GError } from 'gerror'

const empty = new GError() // message: '', code: Code.Unknown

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

```ts
import { GError } from 'gerror'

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

> **Important:** Use `GError.from(thrown)` for arbitrary thrown values (`Code.Unknown` by default). To restore a serialized `GErrorJSON` snapshot *with* its `Code`, use `GError.fromJSON(json)`.
>
> **Standard `GError.from()` inferences (two rules only):**
>
> | Input (`Error.isError(val)`) | Mapped `Code` | Preserved `cause` |
> |---|---|---|
> | `name === 'AbortError'` (`DOMException`, Node `AbortError`) | `Code.Cancelled` (`1`) | Original error |
> | `name === 'TimeoutError'` (`AbortSignal.timeout()`) | `Code.DeadlineExceeded` (`4`) | Original error |
>
> **Aggregate construction:** Pass `errors` directly to `new GError('batch failed', { code: Code.Internal, errors })` alongside any `Iterable<unknown>`.
>
> **Dual-copy / cross-realm bridging:** `GError.isGError()` remains strict to the local `#isGError` brand, while `GError.from(err)` bridges foreign `GError` copies (duplicate installs or `vm` realms) via a single bounded `toJSON()` snapshot. Only the receiving copy gains this bridge — older copies without it (such as `2.1.0`) will still wrap foreign `GError` instances as `Code.Unknown`.

### 3. Plain JSON Snapshots (`toJSON` / `fromJSON` / `JSON.stringify`)

```ts
import { Code, GError, type GErrorJSON } from 'gerror'

const err = new GError('Order rejected', {
  code: Code.FailedPrecondition,
  cause: new Error('Insufficient balance'),
})

// Snapshot (defaults: diagnostics: 'omit', cause: 'include', overflow: 'degrade')
const snapshot: GErrorJSON = err.toJSON()

// Restore from either a GErrorJSON object OR a JSON string (1 MiB pre-parse guard)
const fromObj = GError.fromJSON(snapshot)
const fromStr = GError.fromJSON(JSON.stringify(snapshot))

// JSON.stringify() automatically uses overflow: 'degrade' on size-limit overflows (caller detailPolicy errors still propagate)
console.log(JSON.stringify({ err }))
```

### 4. Serialization & Validation Options

- `diagnostics?: 'omit' | 'include'` (default `'omit'`)
- `cause?: 'redact' | 'include'` (default `'include'` in `toJSON()`, `'redact'` in RPC adapters)
- `overflow?: 'throw' | 'degrade'` (default `'degrade'`; pass `{ overflow: 'throw' }` for strict failure)
- `detailPolicy?: (detail: ErrorDetail) => ErrorDetail | undefined`
- `maxDepth` (8 / cap 32), `maxNodes` (128 / cap 1024), `maxBytes` (65536 / cap 1048576)

## Subpath Exports

- **`gerror/limits`** (semver-covered): Exports the 12 default resource budget constants (`DEFAULT_MAX_DEPTH`, `DEFAULT_MAX_NODES`, `DEFAULT_MAX_BYTES`, `DEFAULT_MAX_MESSAGE_BYTES`, `DEFAULT_MAX_STACK_BYTES`, `DEFAULT_MAX_DETAILS`, `DEFAULT_MAX_DETAIL_BYTES`, `DEFAULT_MAX_TYPE_URL_BYTES`, `DEFAULT_MAX_ERRORS`) and hard caps (`HARD_CAP_MAX_DEPTH`, `HARD_CAP_MAX_NODES`, `HARD_CAP_MAX_BYTES`) without expanding `Object.keys(import('gerror'))`.
- **`gerror/schema/gerror-json.v1.json`**: Structural JSON Schema (Draft 2020-12) for `GErrorJSON` v1 (resource budgets, Base64 padding, finite numbers, and `info` vs `ErrorInfo` mutual exclusion are enforced by implementations). See [Python Interoperability Guide](../../docs/python-interop.md) for cross-language usage.

## Ecosystem

- [`gerror-protobuf`](https://www.npmjs.com/package/gerror-protobuf) — Bidirectional `GError` / `GErrorJSON` <-> `google.rpc.Status` adapter.
- [`gerror-connect`](https://www.npmjs.com/package/gerror-connect) — Bidirectional `GError` <-> `ConnectError` adapter for ConnectRPC v2.

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and v1 migration guides.

## License

Apache-2.0
