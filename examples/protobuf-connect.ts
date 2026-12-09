/**
 * Executable example: Protobuf `google.rpc.Status` and ConnectRPC interoperability.
 *
 * Uses WinterTC-portable `Uint8Array` + standard `btoa` (no Node `Buffer`).
 */

import assert from 'node:assert/strict'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { fromConnectError, toConnectError } from 'gerror-connect'
import { ErrorInfoSchema, fromStatus, StatusSchema, toStatus, upgradeJSON } from 'gerror-protobuf'

function toBase64 (bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) {
    binary += String.fromCharCode(b)
  }
  return btoa(binary)
}

// Identity lives in `info` (packed as google.rpc.ErrorInfo on the wire).
const original = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  info: {
    domain: 'wechaty.dev',
    reason: 'PUPPET_NOT_READY',
    metadata: { puppetId: 'p1', attempt: '1' },
  },
})

// 1. Protobuf Status binary round trip
const status = toStatus(original)
const wireBytes = toBinary(StatusSchema, status)
const decoded = fromStatus(fromBinary(StatusSchema, wireBytes))
assert.equal(decoded.code, Code.FailedPrecondition)
assert.deepEqual(decoded.info, original.info)

// 2. ConnectRPC ConnectError round trip
const connectErr = toConnectError(original)
const fromConnect = fromConnectError(connectErr)
assert.equal(fromConnect.code, Code.FailedPrecondition)
assert.equal(fromConnect.message, 'Puppet not ready')
assert.equal(fromConnect.info?.reason, 'PUPPET_NOT_READY')

// 3. Pre-`info` JSON that carried identity as a lone ErrorInfo detail
const legacy = new GError('Puppet not ready', {
  code: Code.FailedPrecondition,
  details: [
    {
      typeUrl: `type.googleapis.com/${ErrorInfoSchema.typeName}`,
      value: toBase64(
        toBinary(
          ErrorInfoSchema,
          create(ErrorInfoSchema, { domain: 'wechaty.dev', reason: 'PUPPET_NOT_READY' }),
        ),
      ),
    },
  ],
}).toJSON()
const upgraded = GError.fromJSON(upgradeJSON(legacy))
assert.equal(upgraded.info?.reason, 'PUPPET_NOT_READY')
assert.equal(upgraded.details.length, 0)

console.log('protobuf-connect example passed')
