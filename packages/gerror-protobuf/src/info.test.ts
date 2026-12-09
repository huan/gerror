/**
 * Contract tests for identity (`GError#info`) on the protobuf boundary:
 * `toStatus` packing, `fromStatus` lifting a lone valid `ErrorInfo`,
 * `upgradeJSON` for stored pre-`info` JSON, and the deprecated `errorInfo()`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt'
import { Code, GError, type GErrorJSON } from 'gerror'

import {
  ErrorInfoSchema,
  errorInfo,
  fromStatus,
  packDetail,
  StatusSchema,
  toStatus,
  upgradeJSON,
} from './mod.ts'

const INFO = { domain: 'wechaty.js.org', reason: 'LIFECYCLE_STOPPED', metadata: { id: 'p1' } }
const custom = { typeUrl: 'type.googleapis.com/acme.v1.Custom', value: 'AQI=' }

function legacyInfo(reason: string): { typeUrl: string; value: string } {
  return packDetail(ErrorInfoSchema, { domain: 'wechaty.js.org', reason })
}

describe('gerror-protobuf info', () => {
  it('packs info as the first ErrorInfo detail and lifts it back on decode', () => {
    const err = new GError('stopped', {
      code: Code.FailedPrecondition,
      info: INFO,
      details: [custom],
    })
    const status = fromBinary(StatusSchema, toBinary(StatusSchema, toStatus(err)))

    assert.equal(status.details.length, 2)
    const packed = anyUnpack(status.details[0]!, ErrorInfoSchema)
    assert.equal(packed?.reason, 'LIFECYCLE_STOPPED')
    assert.deepEqual(packed?.metadata, { id: 'p1' })

    const restored = fromStatus(status)
    assert.deepEqual(restored.info, INFO)
    assert.deepEqual(restored.details, [custom])
  })

  it('leaves two or more ErrorInfo details in details and sets no info', () => {
    const status = create(StatusSchema, {
      code: Code.Aborted,
      message: 'ambiguous',
      details: [
        anyPack(ErrorInfoSchema, create(ErrorInfoSchema, { domain: 'a', reason: 'FIRST' })),
        anyPack(ErrorInfoSchema, create(ErrorInfoSchema, { domain: 'b', reason: 'SECOND' })),
      ],
    })
    const restored = fromStatus(status)
    assert.equal(restored.info, undefined)
    assert.equal(restored.details.length, 2)
    // The deprecated reader still returns the first, as in 2.1.
    assert.equal(errorInfo(restored)?.reason, 'FIRST')
  })

  it('keeps a lone ErrorInfo that core would reject as info in details, without failing', () => {
    const status = create(StatusSchema, {
      code: Code.Internal,
      message: 'foreign',
      details: [anyPack(ErrorInfoSchema, create(ErrorInfoSchema, { domain: 'd', reason: '' }))],
    })
    const restored = fromStatus(status)
    assert.equal(restored.info, undefined)
    assert.equal(restored.details.length, 1)
  })

  it('does not count packed info against the details budget (32 details + info + stack + context)', () => {
    const details = Array.from({ length: 32 }, () => custom)
    const err = new GError('full', { info: INFO, details, cause: new GError('inner') })
    const status = toStatus(err, { cause: 'include', diagnostics: 'include' })
    assert.equal(status.details.length, 35)
    const restored = fromStatus(status)
    assert.deepEqual(restored.info, INFO)
    assert.equal(restored.details.length, 32)
  })

  it('errorInfo() reads info first and still decodes a legacy detail', () => {
    const fromInfo = errorInfo(new GError('x', { info: INFO }))
    assert.equal(fromInfo?.domain, 'wechaty.js.org')
    assert.deepEqual(fromInfo?.metadata, { id: 'p1' })
    assert.equal(errorInfo(new GError('x', { details: [legacyInfo('OLD')] }))?.reason, 'OLD')
    assert.equal(errorInfo(new GError('x')), undefined)
  })

  it('upgradeJSON() lifts lone legacy identity on every node and never mutates input', () => {
    const json: GErrorJSON = {
      version: 1,
      code: Code.Unavailable,
      message: 'root',
      details: [custom, legacyInfo('ROOT')],
      cause: {
        kind: 'error',
        error: {
          version: 1,
          code: Code.NotFound,
          message: 'cause',
          details: [legacyInfo('CAUSE')],
        },
      },
      errors: [
        { version: 1, code: Code.Internal, message: 'member', details: [legacyInfo('MEMBER')] },
        {
          version: 1,
          code: Code.Internal,
          message: 'two',
          details: [legacyInfo('A'), legacyInfo('B')],
        },
      ],
    }
    const before = structuredClone(json)
    const upgraded = upgradeJSON(json)
    assert.deepEqual(json, before)

    assert.equal(upgraded.info?.reason, 'ROOT')
    assert.deepEqual(upgraded.details, [custom])
    assert.equal(
      upgraded.cause?.kind === 'error' ? upgraded.cause.error.info?.reason : undefined,
      'CAUSE',
    )
    assert.equal(upgraded.errors?.[0]?.info?.reason, 'MEMBER')
    assert.equal(upgraded.errors?.[1]?.info, undefined)
    assert.equal(upgraded.errors?.[1]?.details.length, 2)

    const restored = GError.fromJSON(upgraded)
    assert.equal(restored.info?.reason, 'ROOT')
  })

  it('upgradeJSON() leaves a node that already has info unchanged', () => {
    const json: GErrorJSON = {
      version: 1,
      code: Code.Unknown,
      message: 'new',
      details: [custom],
      info: INFO,
    }
    assert.deepEqual(upgradeJSON(json), json)
  })

  it('upgradeJSON() rejects trees beyond the hard depth cap', () => {
    let node: GErrorJSON = { version: 1, code: Code.Unknown, message: 'leaf', details: [] }
    for (let i = 0; i < 64; i += 1) {
      node = { ...node, message: `n${i}`, cause: { kind: 'error', error: node } }
    }
    assert.throws(() => upgradeJSON(node), RangeError)
  })
})
