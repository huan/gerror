/**
 * Cross-language Python 3 <-> TypeScript conformance tests for `GErrorJSON` v1
 * and `google.rpc.Status` wire payloads.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { toBinary } from '@bufbuild/protobuf'
import { Code, GError } from 'gerror'
import { StatusSchema, toStatus } from 'gerror-protobuf'

const PY_FIXTURE = resolve('tests/fixtures/python/conformance.py')

describe('Python <-> TypeScript GErrorJSON & Status interoperability', () => {
  it('decodes Python-emitted GErrorJSON v1 (with info, details, diagnostics, cause, and errors)', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gerror-py-interop-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const pyJsonPath = join(dir, 'py-gerror.json')
    execFileSync('python3', [PY_FIXTURE, 'emit', pyJsonPath], { stdio: 'inherit' })

    const err = GError.fromJSON(readFileSync(pyJsonPath, 'utf8'))
    assert.equal(err.code, Code.FailedPrecondition)
    assert.equal(err.message, 'python puppet not ready')
    assert.deepEqual(err.info, {
      domain: 'wechaty.dev',
      reason: 'PUPPET_NOT_READY',
      metadata: { puppetId: 'py-1', region: 'eu-west' },
    })
    assert.equal(err.details[0]?.typeUrl, 'type.googleapis.com/acme.v1.PyOpaque')
    assert.equal(err.diagnostics?.originalCode, 'E_PY_NOT_READY')
    assert.deepEqual(err.cause, { attempt: 2, retriable: true })
    assert.equal(err.errors?.length, 1)
    assert.equal((err.errors?.[0] as GError).code, Code.Unavailable)
  })

  it('emits TypeScript GErrorJSON v1 and binary Status readable by Python', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gerror-ts-py-interop-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const err = new GError('ts status wire', {
      code: Code.FailedPrecondition,
      info: { domain: 'wechaty.dev', reason: 'TS_REASON', metadata: { hop: '1' } },
      cause: new GError('inner', { code: Code.Internal }),
    })

    const tsJsonPath = join(dir, 'ts-gerror.json')
    writeFileSync(tsJsonPath, JSON.stringify(err.toJSON({ diagnostics: 'include' })))
    execFileSync('python3', [PY_FIXTURE, 'verify-json', tsJsonPath], { stdio: 'inherit' })

    const tsBinPath = join(dir, 'ts-status.bin')
    writeFileSync(tsBinPath, toBinary(StatusSchema, toStatus(err, { cause: 'include' })))
    execFileSync('python3', [PY_FIXTURE, 'verify-status-wire', tsBinPath], { stdio: 'inherit' })
  })
})
