/**
 * Real-browser Chromium verification for `gerror` native ESM module.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { chromium } from 'playwright'

const GERROR_DIST = resolve('packages/gerror/dist')
const PROTO_DIST = resolve('packages/gerror-protobuf/dist')
const BUFBUILD_ESM = resolve('node_modules/@bufbuild/protobuf/dist/esm')

describe('Chromium browser compatibility', () => {
  it('executes gerror ESM in real headless Chromium', async (t) => {
    const server = createServer((req, res) => {
      const urlPath = req.url ?? '/'
      if (urlPath === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
<html>
  <head>
    <script type="importmap">
      {
        "imports": {
          "gerror": "/dist/mod.js",
          "gerror/limits": "/dist/limits-export.js",
          "gerror-protobuf": "/proto-dist/mod.js",
          "@bufbuild/protobuf": "/bufbuild/index.js",
          "@bufbuild/protobuf/wkt": "/bufbuild/wkt/index.js",
          "@bufbuild/protobuf/codegenv2": "/bufbuild/codegenv2/index.js",
          "@bufbuild/protobuf/wire": "/bufbuild/wire/index.js",
          "@bufbuild/protobuf/reflect": "/bufbuild/reflect/index.js"
        }
      }
    </script>
  </head>
  <body>
    <script type="module">
      import { fromBinary, toBinary } from '@bufbuild/protobuf'
      import { Code, GError } from 'gerror'
      import { ErrorInfoSchema, fromStatus, packDetail, StatusSchema, toStatus, unpackDetail } from 'gerror-protobuf'
      try {
        const detail = packDetail(ErrorInfoSchema, {
          domain: 'wechaty.dev',
          reason: 'BROWSER_TEST',
          metadata: { runtime: 'chromium' },
        })
        const err = new GError('browser failure', {
          code: Code.NotFound,
          details: [detail],
          cause: { item: 'contact-1' },
        })
        if (!(err instanceof Error) || !(err instanceof GError)) {
          throw new Error('instanceof failed')
        }
        if (!GError.isGError(err)) {
          throw new Error('isGError failed')
        }
        const data = err.toJSON()
        if (data.diagnostics !== undefined) {
          throw new Error('diagnostics should be omitted by default')
        }
        const restored = GError.fromJSON(JSON.stringify(err))
        if (restored.code !== Code.NotFound || restored.message !== 'browser failure') {
          throw new Error('round-trip mismatch')
        }
        const status = toStatus(restored)
        const fromProto = fromStatus(fromBinary(StatusSchema, toBinary(StatusSchema, status)))
        if (fromProto.code !== Code.NotFound || unpackDetail(fromProto.details[0], ErrorInfoSchema)?.reason !== 'BROWSER_TEST') {
          throw new Error('protobuf browser round-trip mismatch')
        }
        const normalized = GError.from(new AggregateError([new Error('a')], 'agg'))
        if (normalized.toJSON().errors?.length !== 1) {
          throw new Error('aggregate mismatch')
        }
        window.__GERROR_RESULT__ = { ok: true, code: fromProto.code }
      } catch (e) {
        window.__GERROR_RESULT__ = { ok: false, error: String(e) }
      }
    </script>
  </body>
</html>`)
        return
      }

      if (urlPath.startsWith('/dist/') && urlPath.endsWith('.js')) {
        const filePath = join(GERROR_DIST, urlPath.slice('/dist/'.length))
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(readFileSync(filePath))
        return
      }

      if (urlPath.startsWith('/proto-dist/') && urlPath.endsWith('.js')) {
        const filePath = join(PROTO_DIST, urlPath.slice('/proto-dist/'.length))
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(readFileSync(filePath))
        return
      }

      if (urlPath.startsWith('/bufbuild/') && urlPath.endsWith('.js')) {
        const filePath = join(BUFBUILD_ESM, urlPath.slice('/bufbuild/'.length))
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(readFileSync(filePath))
        return
      }

      res.writeHead(404)
      res.end('Not found')
    })

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    t.after(() => server.close())

    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const url = `http://127.0.0.1:${addr.port}/`

    const browser = await chromium.launch()
    t.after(() => browser.close())

    const page = await browser.newPage()
    await page.goto(url)
    await page.waitForFunction(() => Boolean((window as unknown as { __GERROR_RESULT__?: unknown }).__GERROR_RESULT__))

    const result = await page.evaluate(
      () => (window as unknown as { __GERROR_RESULT__: { ok: boolean; code?: number; error?: string } }).__GERROR_RESULT__,
    )
    assert.equal(result.ok, true, result.error)
    assert.equal(result.code, 5)
  })
})
