# gerror-protobuf

Bidirectional `GError` / `GErrorData` <-> `google.rpc.Status` adapter using [Protobuf-ES v2](https://github.com/bufbuild/protobuf-es) and `gerror.v1.ErrorContext`.

## Installation

```bash
npm install gerror@next gerror-protobuf@next @bufbuild/protobuf
```

## Quick Start

```ts
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import {
  ErrorInfoSchema,
  fromStatus,
  StatusSchema,
  toStatus,
} from 'gerror-protobuf'

const err = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  cause: new Error('Puppet not started'),
})

// Encode to google.rpc.Status
const status = toStatus(err)
const wireBytes = toBinary(StatusSchema, status)

// Decode back to GError
const decoded = fromStatus(fromBinary(StatusSchema, wireBytes))
console.log(decoded.code === Code.FailedPrecondition) // true
console.log(decoded.cause) // GError: Puppet not started (or undefined when cause is redacted)
```

## API

- `toStatus(error: unknown, options?: SerializationOptions): Status`
- `fromStatus(status: Status): GError`
- `dataToStatus(data: GErrorData): Status`
- `statusToData(status: Status): GErrorData`
- `createGErrorRegistry(...extraFiles): Registry`
- Re-exported schemas: `StatusSchema`, `ErrorContextSchema`, `OmittedCauseSchema`, and standard `google.rpc.*` error details (`ErrorInfoSchema`, `RetryInfoSchema`, `DebugInfoSchema`, `BadRequestSchema`, `PreconditionFailureSchema`, `QuotaFailureSchema`, `ResourceInfoSchema`, `RequestInfoSchema`, `LocalizedMessageSchema`, `HelpSchema`).

## Documentation

See the [root repository](https://github.com/huan/gerror#readme) for full architecture, security policy, and examples.

## License

Apache-2.0
