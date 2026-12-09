/**
 * Bidirectional structural conformance test between `schema/gerror-json.v1.json`
 * and `validateGErrorJSON()` (`GError.fromJSON()`).
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { Code } from './code.ts'
import { GError } from './gerror.ts'

interface SchemaNode {
  readonly $ref?: string
  readonly $defs?: Readonly<Record<string, SchemaNode>>
  readonly const?: unknown
  readonly enum?: readonly unknown[]
  readonly type?: string | readonly string[]
  readonly minimum?: number
  readonly maximum?: number
  readonly minLength?: number
  readonly required?: readonly string[]
  readonly properties?: Readonly<Record<string, SchemaNode>>
  readonly additionalProperties?: boolean | SchemaNode
  readonly items?: SchemaNode
  readonly oneOf?: readonly SchemaNode[]
}

function matchesSchema(value: unknown, node: SchemaNode, root: SchemaNode): boolean {
  if (node.$ref !== undefined) {
    if (node.$ref === '#') {
      return matchesSchema(value, root, root)
    }
    if (node.$ref.startsWith('#/$defs/')) {
      const defName = node.$ref.slice('#/$defs/'.length)
      const target = root.$defs?.[defName]
      return target !== undefined && matchesSchema(value, target, root)
    }
    return false
  }

  if (node.oneOf !== undefined) {
    let matches = 0
    for (const branch of node.oneOf) {
      if (matchesSchema(value, branch, root)) {
        matches += 1
      }
    }
    return matches === 1
  }

  if ('const' in node && node.const !== undefined) {
    return value === node.const
  }

  if (node.enum !== undefined) {
    return node.enum.includes(value)
  }

  if (node.type !== undefined) {
    const allowed = Array.isArray(node.type) ? node.type : [node.type]
    const actualType =
      value === null
        ? 'null'
        : Array.isArray(value)
          ? 'array'
          : typeof value === 'number'
            ? Number.isInteger(value)
              ? 'integer'
              : 'number'
            : typeof value
    const typeMatches = allowed.some(
      (t) => t === actualType || (t === 'number' && actualType === 'integer'),
    )
    if (!typeMatches) {
      return false
    }
  }

  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) {
      return false
    }
    if (node.maximum !== undefined && value > node.maximum) {
      return false
    }
  }

  if (typeof value === 'string' && node.minLength !== undefined && value.length < node.minLength) {
    return false
  }

  if (Array.isArray(value) && node.items !== undefined) {
    return value.every((item) => matchesSchema(item, node.items!, root))
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (node.required !== undefined) {
      for (const req of node.required) {
        if (!(req in record) || record[req] === undefined) {
          return false
        }
      }
    }
    for (const key of Object.keys(record)) {
      const propSchema = node.properties?.[key]
      if (propSchema !== undefined) {
        if (!matchesSchema(record[key], propSchema, root)) {
          return false
        }
      } else if (node.additionalProperties === false) {
        return false
      } else if (
        typeof node.additionalProperties === 'object' &&
        node.additionalProperties !== null
      ) {
        if (!matchesSchema(record[key], node.additionalProperties, root)) {
          return false
        }
      }
    }
  }

  return true
}

describe('GErrorJSON v1 JSON Schema bidirectional conformance', () => {
  const schema = JSON.parse(
    readFileSync(new URL('../schema/gerror-json.v1.json', import.meta.url), 'utf8'),
  ) as SchemaNode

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
          metadata: { puppetId: 'p1' },
        },
        details: [{ typeUrl: 'type.googleapis.com/acme.v1.Hint', value: 'AQID' }],
        diagnostics: {
          name: 'GError',
          stack: 'GError: x\n  at a.ts:1',
          originalCode: 'ECONNRESET',
        },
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
      assert.equal(matchesSchema(fixture, schema, schema), true)
      assert.doesNotThrow(() => GError.fromJSON(fixture))
    }
  })

  it('agrees with GError.fromJSON() on structurally invalid fixtures', () => {
    const invalidCases: readonly unknown[] = [
      null,
      42,
      [],
      { version: 2, code: 1, message: 'bad version', details: [] },
      { version: 1, code: 0, message: 'OK code', details: [] },
      { version: 1, code: 17, message: 'out of range code', details: [] },
      { version: 1, code: 1.5, message: 'non-integer code', details: [] },
      { version: 1, code: 1, message: 'missing details' },
      {
        version: 1,
        code: 1,
        message: 'empty info domain',
        info: { domain: '', reason: 'R' },
        details: [],
      },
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
      assert.equal(matchesSchema(fixture, schema, schema), false)
      assert.throws(() => GError.fromJSON(fixture), TypeError)
    }
  })
})
