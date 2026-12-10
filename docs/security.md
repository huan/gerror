# GError v2 Security & Resource Policy

## 1. Default Disclosure Policy

- `toJSON()` defaults to `{ diagnostics: 'omit', cause: 'include' }`.
- `toStatus()` and `toConnectError()` default to `{ diagnostics: 'omit', cause: 'redact' }`, emitting `{ kind: 'omitted', reason: 'redacted' }` on the wire unless `{ cause: 'include' }` is explicitly passed.
- `ErrorDiagnostics` (`name`, `stack`, `originalCode`) are omitted recursively across `cause` and `errors` unless `{ diagnostics: 'include' }` is explicitly passed.
- **Important:** Default diagnostic/cause redaction does not sanitize `message`, `errors[].message` (which follows the same caller-owned rule as `message`), or opaque `details` (nor `value` causes when opted in). Applications must still sanitize or apply `detailPolicy` before crossing trust boundaries.
- **Non-`GError` inputs at RPC boundaries:** Both `toStatus()` and `toConnectError()` fail closed for non-`GError` (non-`ConnectError`) inputs—mapping them to `Code.Internal` / `'internal error'` (origin-free, zero wire details; `toConnectError()` also attaches the original value locally as `connectError.cause`).

### Redacting `details` with `detailPolicy`

```ts
const safeData = err.toJSON({
  diagnostics: 'omit',
  detailPolicy: (detail) => {
    // Strip internal DebugInfo or custom internal details before sending to clients
    if (detail.typeUrl === 'type.googleapis.com/google.rpc.DebugInfo') {
      return undefined
    }
    return detail
  },
})
```

## 2. Resource Budgets & Hard Caps

| Parameter | Default | Hard Cap |
|---|---:|---:|
| `maxDepth` | 8 | 32 |
| `maxNodes` | 128 | 1024 |
| `maxBytes` | 65536 | 1048576 |
| `message` UTF-8 bytes | 8192 | 8192 |
| `stack` UTF-8 bytes | 16384 | 16384 |
| `details` count | 32 | 32 |
| `detail` decoded bytes | 16384 | 16384 |
| `typeUrl` UTF-8 bytes | 512 | 512 |
| `errors` (aggregate) count | 32 | 32 |

- **Cycles:** Active-path `WeakSet` tracking distinguishes cycles (`{ kind: 'omitted', reason: 'cycle' }`) from shared non-cyclic references.
- **Mutation isolation:** `GError` copies and freezes `options.details`; `toJSON()` returns detached snapshots; `detailPolicy` receives a detached copy; `fromJSON()` clones `value` causes.
- **Untrusted input:** `fromJSON()` and `fromStatus()` enforce strict own-key checks on `ErrorDetail`, `ErrorDiagnostics`, and `ErrorCause` (ignoring unknown root keys on `version: 1` `GErrorJSON` for forward compatibility), and reject `version !== 1`, `code === 0`, nonfinite numbers, sparse arrays, invalid RFC 4648 standard Base64, and `__proto__` / `constructor` / `prototype` keys. `fromStatus()` additionally rejects a duplicate or malformed `ErrorContext` (malformed bytes throw `TypeError`, with the decoder error as `cause`) and a nonfinite `original_code.number`, while `toStatus()` reserves `ErrorContext` on send. `google.rpc.DebugInfo` is an ordinary application detail that gerror never reads or reserves.
- **Remote stacks & constructors:** `fromJSON()` never instantiates remote named constructors and never overwrites locally generated `stack` with `diagnostics.stack`. *Diagnostics on a rehydrated `GError` describe the origin, never the hop*: when incoming `GErrorJSON` omits `diagnostics`, re-serializing it with `{ diagnostics: 'include' }` preserves that absence instead of leaking the receiver's local stack.
- **Transport metadata:** `fromConnectError()` never copies `ConnectError.metadata` (`Headers` such as `authorization` or `cookie`) into `GError.details`.
