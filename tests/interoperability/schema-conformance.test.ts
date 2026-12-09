/**
 * Bidirectional conformance test between `packages/gerror/schema/gerror-json.v1.json`
 * (validated with real `Ajv2020` Draft 2020-12) and `GError.fromJSON()`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import Ajv2020 from 'ajv/dist/2020.js'
import { Code, GError } from 'gerror'

const SCHEMA_PATH = resolve('packages/gerror/schema/gerror-json.v1.json')

describe('GErrorJSON v1 JSON Schema (Ajv2020) <-> GError.fromJSON() conformance', () => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>
  const ajv = new Ajv2020({ strict: false })
  const validateSchema = ajv.compile(schema)

  it('agrees with GError.fromJSON() on valid structural fixtures', () => {
    const validCases: readonly unknown[] = [
      { version: 1, code: Code.Unknown, message: 'minimal', details: [] },
      {
        version: 1,
        code: Code.FailedPrecondition,
        message: 'with info and detail',
        info: {
          domain: 'wechaty.dev',
          reason: 'PUPPET_NOT_READY',
          metadata: { puppetId: 'p1', region: 'us-east' },
        },
        details: [{ typeUrl: 'type.googleapis.com/acme.v1.Hint', value: 'AQID' }],
        diagnostics: { name: 'GError', stack: 'GError: x\n  at a.ts:1', originalCode: 'ECONNRESET' },
        futureRootField: 'forward-compatible',
      },
      {
        version: 1,
        code: Code.Internal,
        message: 'nested causes and aggregates',
        details: [],
        cause: {
          kind: 'error',
          error: {
            version: 1,
            code: Code.InvalidArgument,
            message: 'inner',
            details: [],
            cause: { kind: 'value', value: { nested: [1, true, null, 'ok'] } },
          },
        },
        errors: [
          {
            version: 1,
            code: Code.Unavailable,
            message: 'member',
            details: [],
            cause: { kind: 'omitted', reason: 'redacted' },
          },
        ],
      },
    ]

    for (const fixture of validCases) {
      assert.equal(validateSchema(fixture), true, ajv.errorsText(validateSchema.errors))
      assert.doesNotThrow(() => GError.fromJSON(fixture))
    }
  })

  it('agrees with GError.fromJSON() on structurally invalid fixtures (including pollution keys)', () => {
    const protoPollutedMeta = JSON.parse('{"__proto__":"bad"}') as Record<string, string>
    const protoPollutedVal = JSON.parse('{"constructor":"bad"}') as Record<string, string>

    const invalidCases: readonly unknown[] = [
      null,
      42,
      [],
      { version: 2, code: 1, message: 'bad version', details: [] },
      { version: 1, code: 0, message: 'OK code', details: [] },
      { version: 1, code: 17, message: 'out of range code', details: [] },
      { version: 1, code: 1.5, message: 'non-integer code', details: [] },
      { version: 1, code: 1, message: 'missing details' },
      { version: 1, code: 1, message: 'empty info domain', info: { domain: '', reason: 'R' }, details: [] },
      {
        version: 1,
        code: 1,
        message: 'extra info key',
        info: { domain: 'd', reason: 'r', extra: 1 },
        details: [],
      },
      {
        version: 1,
        code: 1,
        message: 'pollution key in info.metadata',
        info: { domain: 'd', reason: 'r', metadata: protoPollutedMeta },
        details: [],
      },
      {
        version: 1,
        code: 1,
        message: 'pollution key in JsonValue',
        details: [],
        cause: { kind: 'value', value: protoPollutedVal },
      },
      {
        version: 1,
        code: 1,
        message: 'extra detail key',
        details: [{ typeUrl: 't', value: '', extra: true }],
      },
      {
        version: 1,
        code: 1,
        message: 'extra diagnostics key',
        details: [],
        diagnostics: { extra: 'x' },
      },
      {
        version: 1,
        code: 1,
        message: 'bad omitted reason',
        details: [],
        cause: { kind: 'omitted', reason: 'unknown-reason' },
      },
      {
        version: 1,
        code: 1,
        message: 'extra cause key',
        details: [],
        cause: { kind: 'value', value: 1, extra: 2 },
      },
    ]

    for (const fixture of invalidCases) {
      assert.equal(validateSchema(fixture), false)
      assert.throws(() => GError.fromJSON(fixture), TypeError)
    }
  })

  it('documents expected differences: structural schema accepts budget, Base64, info-cap, and conflict cases rejected by GError.fromJSON()', () => {
    const deepCause = Array.from({ length: 10 }).reduce<Record<string, unknown>>(
      (inner) => ({
        version: 1,
        code: Code.Internal,
        message: 'deep',
        details: [],
        cause: { kind: 'error', error: inner },
      }),
      { version: 1, code: Code.Internal, message: 'leaf', details: [] },
    )

    const tooManyMeta: Record<string, string> = {}
    for (let i = 0; i < 33; i += 1) {
      tooManyMeta[`k${i}`] = 'v'
    }

    const expectedDifferences: ReadonlyArray<{ label: string; fixture: unknown }> = [
      { label: 'depth limit (> 8)', fixture: deepCause },
      {
        label: 'node limit (> 128)',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'wide',
          details: [],
          cause: { kind: 'value', value: Array.from({ length: 130 }, (_, i) => i) },
        },
      },
      {
        label: 'UTF-8 message byte limit (> 8192)',
        fixture: { version: 1, code: Code.Internal, message: 'm'.repeat(8193), details: [] },
      },
      {
        label: 'total maxBytes limit (> 65536)',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'huge-details',
          details: Array.from({ length: 5 }, (_, i) => ({
            typeUrl: `type.googleapis.com/acme.v1.Big${i}`,
            value: Buffer.alloc(12_000, 1).toString('base64'),
          })),
        },
      },
      {
        label: 'non-canonical Base64 padding',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'bad base64',
          details: [{ typeUrl: 'type.googleapis.com/acme.v1.Bad', value: 'AQ' }],
        },
      },
      {
        label: 'info domain byte cap (> 256)',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'long domain',
          info: { domain: 'd'.repeat(257), reason: 'R' },
          details: [],
        },
      },
      {
        label: 'info metadata entry cap (> 32)',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'too many info meta',
          info: { domain: 'd', reason: 'r', metadata: tooManyMeta },
          details: [],
        },
      },
      {
        label: 'info + google.rpc.ErrorInfo detail conflict',
        fixture: {
          version: 1,
          code: Code.Internal,
          message: 'conflict',
          info: { domain: 'd', reason: 'r' },
          details: [{ typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: '' }],
        },
      },
    ]

    for (const { label, fixture } of expectedDifferences) {
      assert.equal(validateSchema(fixture), true, `Expected schema to accept: ${label}`)
      assert.throws(
        () => GError.fromJSON(fixture),
        (err: unknown) => err instanceof TypeError || err instanceof RangeError,
        `Expected GError.fromJSON() to reject: ${label}`,
      )
    }
  })
})
