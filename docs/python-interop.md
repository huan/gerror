# Python Interoperability Guide

`gerror` exposes two language-neutral interchange formats that Python services and clients can produce or consume directly:

## 1. `GErrorJSON` v1 (`gerror/schema/gerror-json.v1.json`)

Use `GErrorJSON` v1 for HTTP/JSON APIs, logs, queues, and database persistence:

- **Structural JSON Schema:** Published inside the `gerror` npm package at `gerror/schema/gerror-json.v1.json` (Draft 2020-12).
  - Note: The JSON Schema covers **structural** constraints only. Implementations enforce resource budgets (`maxDepth`, `maxNodes`, `maxBytes`, UTF-8 byte caps), strict RFC 4648 Base64 padding on `details[].value`, finite-number checks, prototype-pollution guards, and the mutual exclusion between `info` and `google.rpc.ErrorInfo` entries in `details`.
- **Canonical fields:**
  - `version`: `1`
  - `code`: integer `1..16` (canonical Google RPC failure codes; `0` / `OK` is forbidden)
  - `message`: UTF-8 string
  - `info` *(optional)*: `{ "domain": string, "reason": string, "metadata"?: { [key]: string } }` (non-empty `domain` and `reason`)
  - `details`: array of `{ "typeUrl": string, "value": base64String }`
  - `diagnostics` *(optional)*: `{ "name"?: string, "stack"?: string, "originalCode"?: string | number }`
  - `cause` *(optional)*: `{ "kind": "error", "error": GErrorJSON }` | `{ "kind": "value", "value": JsonValue }` | `{ "kind": "omitted", "reason": "cycle" | "depth-limit" | "size-limit" | "unsupported-value" | "redacted" }`
  - `errors` *(optional)*: array of `GErrorJSON`

## 2. Protobuf `google.rpc.Status` + `gerror.v1.ErrorContext`

Use `google.rpc.Status` for gRPC / ConnectRPC wire transport:

- **Proto source:** Shipped in `gerror-protobuf/proto/gerror/v1/error_context.proto` and published to the BSR module `buf.build/wechaty/gerror` from `main`. Each release is labelled `v<version>` (e.g. `buf.build/wechaty/gerror:v2.7.0`).
- **Wire mapping:**
  - `Status.code` = `1..16` (`0` is rejected; unknown nonzero codes decode as `Code.Unknown` with `diagnostics.originalCode`).
  - `Status.message` = `GError.message`.
  - `GError.info` is packed as a standard `google.rpc.ErrorInfo` `Any` in `Status.details` (and a lone faithful `ErrorInfo` is lifted back into `err.info` on decode).
  - `diagnostics`, `cause`, and `errors` are packed in one `gerror.v1.ErrorContext` `Any` per node:
    - `diagnostics` (`Diagnostics`: `name`, `stack`, `oneof original_code { double number; string text; }`) is present only with `{ diagnostics: 'include' }`.
    - `oneof cause { google.rpc.Status error; google.protobuf.Value value; OmittedReason omitted; }`.
    - `repeated google.rpc.Status errors` holds `AggregateError` members.
  - Any other detail (`RetryInfo`, `DebugInfo`, third-party `Any`) passes through untouched in `Status.details`.

See [tests/fixtures/python/conformance.py](../tests/fixtures/python/conformance.py) and [tests/interoperability/python-fixtures.test.ts](../tests/interoperability/python-fixtures.test.ts) for runnable bidirectional examples.
