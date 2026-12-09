# Migrating from GError v1 to v2

GError v2 is a clean-slate redesign. Key breaking changes from v1 (`1.0.x`) to v2 (`2.0.x` / `2.1.x`):

## 1. Constructor & Codes

- **v1:** `new GError(payload: GrpcStatus | EcmaError)` with `enum Code` (`Code.OK`, `Code.NOT_FOUND`, `SCREAMING_SNAKE_CASE`).
- **v2:** `new GError(message: string, options?: GErrorOptions)` with `Code` const object (`Code.NotFound`, `PascalCase`, `1..16`; `OK = 0` is excluded and rejected).

```ts
// v1
throw new GError({ code: Code.NOT_FOUND, message: 'Missing' })

// v2
throw new GError('Missing', { code: Code.NotFound })
```

## 2. Plain Data & JSON Serialization

- **v1:** `toJSON()` returned `{ code, details, message, name, stack }`; `GError.fromJSON()` accepted `string | object`.
- **v2:**
  - `toJSON(options?)` / `toJSON()` return `GErrorJSON` (`{ version: 1, code, message, details, ... }`) with `diagnostics` omitted by default.
  - `GError.fromJSON(data)` / `GError.fromJSON(data)` accept validated `GErrorJSON` objects; use `GError.fromJSON(jsonString)` for JSON strings.
  - `details` is `readonly ErrorDetail[]` (`{ typeUrl, value }` in RFC 4648 Base64) instead of `string | undefined`.

## 3. Symbol-by-Symbol Migration

| v1 Export / Method | v2 Replacement |
|---|---|
| `new GError({ code, message, details })` | `new GError(message, { code, details, cause })` |
| `GError.from(err)` | `GError.from(err)` (returns `GError` unchanged or wraps as `Code.Unknown`) |
| `GError.fromJSON(strOrObj)` | `GError.fromJSON(str)` for JSON strings, `GError.fromJSON(obj)` for objects |
| `err.toJSON()` | `err.toJSON(options?)` / `err.toJSON()` (returns `GErrorJSON`) |
| `err.toGrpcStatus()` / `toEcmaError()` | `toStatus()` / `fromStatus()` in `gerror-protobuf`; `toConnectError()` / `fromConnectError()` in `gerror-connect` |
| `isGError(v)` | `GError.isGError(v)` |
| `isEcmaError`, `isGrpcStatus`, `PuppetEventErrorPayload` | Removed from core |
| `timeoutPromise`, `TimeoutPromiseGError`, `wrapAsyncError`, `VERSION` | Removed from core |

## 4. Runtime & Module System

- **v2 baseline:** Native ESM (`"type": "module"`), Node.js `>=24`, Deno `2.x`, and WinterTC browsers. CommonJS `require()` is no longer shipped.
