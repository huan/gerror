/**
 * Cross-language Python 3 <-> TypeScript conformance tests for `google.rpc.Status`
 * (`googleapis-common-protos` + `grpcio-tools` compiled `error_context.proto`)
 * and `GErrorJSON` v1 (`jsonschema.Draft202012Validator`).
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { fromBinary, toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import {
  fromStatus,
  packDetail,
  RetryInfoSchema,
  StatusSchema,
  toStatus,
} from 'gerror-protobuf'

const PY_FIXTURE = resolve('tests/fixtures/python/conformance.py')
const HAS_PYTHON_DEPS =
  spawnSync('python3', ['-c', 'import google.rpc.status_pb2, grpc_tools.protoc, jsonschema'], {
    stdio: 'ignore',
  }).status === 0

describe('Python <-> TypeScript google.rpc.Status & GErrorJSON interoperability', () => {
  it('decodes Python-emitted google.rpc.Status and verifies TS-emitted Status & GErrorJSON in Python', (t) => {
    if (!HAS_PYTHON_DEPS && process.env['REQUIRE_PYTHON_INTEROP'] !== 'true') {
      t.skip(
        'Python conformance deps (googleapis-common-protos, grpcio-tools, jsonschema) not installed locally',
      )
      return
    }

    const dir = mkdtempSync(join(tmpdir(), 'gerror-py-interop-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    // 1. Python emits Status(FailedPrecondition, [ErrorInfo, RetryInfo, PyOpaque, ErrorContext(cause)]) -> TS fromStatus()
    const pyBinPath = join(dir, 'py-status.bin')
    execFileSync('python3', [PY_FIXTURE, 'emit-status', pyBinPath], { stdio: 'inherit' })

    const fromPy = fromStatus(fromBinary(StatusSchema, readFileSync(pyBinPath)))
    assert.equal(fromPy.code, Code.FailedPrecondition)
    assert.equal(fromPy.message, 'python puppet not ready')
    assert.deepEqual(fromPy.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'py-1', region: 'eu-west' },
    })
    assert.deepEqual(
      fromPy.details.map((d) => d.typeUrl),
      ['type.googleapis.com/google.rpc.RetryInfo', 'type.googleapis.com/acme.v1.PyOpaque'],
    )
    assert.equal(fromPy.diagnostics?.originalCode, 'E_PY_NOT_READY')
    assert.equal(GError.isGError(fromPy.cause), true)
    assert.equal((fromPy.cause as GError).code, Code.Unavailable)
    assert.equal((fromPy.cause as GError).message, 'gateway offline')

    // 2. TS emits Status -> Python decodes & verifies ErrorInfo, RetryInfo.retry_delay, and ErrorContext.error (diagnostics omitted by default)
    const tsErr = new GError('ts status wire', {
      code: Code.FailedPrecondition,
      info: {
        domain: 'wechaty.dev',
        reason: 'PUPPET_NOT_READY',
        metadata: { puppetId: 'ts-1', region: 'us-east' },
      },
      details: [packDetail(RetryInfoSchema, { retryDelay: { seconds: 7n, nanos: 0 } })],
      cause: new GError('upstream closed', { code: Code.Unavailable }),
    })
    const tsBinPath = join(dir, 'ts-status.bin')
    writeFileSync(tsBinPath, toBinary(StatusSchema, toStatus(tsErr, { cause: 'include' })))
    execFileSync('python3', [PY_FIXTURE, 'verify-status', tsBinPath], { stdio: 'inherit' })

    // 3. Python <-> TS GErrorJSON v1 validated by Python jsonschema.Draft202012Validator
    const pyJsonPath = join(dir, 'py-gerror.json')
    execFileSync('python3', [PY_FIXTURE, 'emit-json', pyJsonPath], { stdio: 'inherit' })
    const fromPyJson = GError.fromJSON(readFileSync(pyJsonPath, 'utf8'))
    assert.equal(fromPyJson.code, Code.FailedPrecondition)
    assert.equal(fromPyJson.info?.reason, 'PUPPET_NOT_READY')

    const tsJsonPath = join(dir, 'ts-gerror.json')
    writeFileSync(tsJsonPath, JSON.stringify(tsErr.toJSON({ diagnostics: 'include' })))
    execFileSync('python3', [PY_FIXTURE, 'verify-json', tsJsonPath], { stdio: 'inherit' })
  })
})
