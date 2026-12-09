/**
 * Real two-copy interoperability test between published `gerror@2.1.0` and the
 * local workspace `gerror` build.
 *
 * Verifies end-to-end Wechaty-style handoff where an upstream dependency emits
 * a `2.1.0` aggregate `GError` (with classified child + opted-in diagnostics)
 * and the receiving workspace copy bridges it via `GError.from()`, while the
 * older `2.1.0` copy does not gain the bridge in reverse.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { Code, GError } from 'gerror'

describe('Published gerror@2.1.0 <-> workspace GError cross-copy bridge', () => {
  it('bridges a real gerror@2.1.0 aggregate with classified child and diagnostics', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gerror-210-interop-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    execFileSync(
      'npm',
      ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir, 'gerror@2.1.0'],
      { stdio: 'pipe' },
    )

    const legacyModUrl = pathToFileURL(join(dir, 'node_modules/gerror/dist/mod.js')).href
    const legacy = (await import(legacyModUrl)) as {
      Code: typeof Code
      GError: typeof GError
    }

    const legacyChild = new legacy.GError('invalid token', {
      code: legacy.Code.Unauthenticated,
      details: [
        {
          typeUrl: 'type.googleapis.com/acme.v1.AuthHint',
          value: 'AQID',
        },
      ],
    })
    const legacyAggregate = legacy.GError.from(
      new AggregateError([legacyChild], 'batch failed', { cause: new RangeError('boom') }),
    )

    assert.equal(GError.isGError(legacyAggregate), false)

    const bridged = GError.from(legacyAggregate)
    assert.equal(GError.isGError(bridged), true)
    assert.equal(bridged.code, Code.Unknown)
    assert.equal(bridged.message, 'batch failed')
    assert.equal(bridged.errors?.length, 1)

    const bridgedChild = bridged.errors?.[0] as GError
    assert.equal(GError.isGError(bridgedChild), true)
    assert.equal(bridgedChild.code, Code.Unauthenticated)
    assert.equal(bridgedChild.message, 'invalid token')
    assert.equal(bridgedChild.details[0]?.typeUrl, 'type.googleapis.com/acme.v1.AuthHint')
    assert.equal(bridgedChild.details[0]?.value, 'AQID')

    const snap = bridged.toJSON({ diagnostics: 'include' })
    assert.equal(snap.diagnostics?.name, 'AggregateError')
    assert.equal(typeof snap.diagnostics?.stack, 'string')
    assert.equal(snap.cause?.kind, 'error')
    assert.equal(snap.cause?.kind === 'error' ? snap.cause.error.message : undefined, 'boom')

    // Only the receiving copy gains the bridge; published 2.1.0 wraps newer GError as Unknown
    const localClassified = new GError('local denied', { code: Code.PermissionDenied })
    const reverseWrapped = legacy.GError.from(localClassified)
    assert.equal(legacy.GError.isGError(reverseWrapped), true)
    assert.equal(reverseWrapped.code, legacy.Code.Unknown)
  })
})
