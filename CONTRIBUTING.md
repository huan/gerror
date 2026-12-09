# Contributing to GError

Thank you for your interest in contributing to GError!

## Prerequisites

- **Node.js** `>=26` and **npm** `>=10`
- Optional for full verification: **Deno** `2.x`, **Go** `1.22+`, **Playwright Chromium**

## Development Workflow

```bash
npm ci
npm run build
npm test
```

Additional verification suites:

```bash
npm run coverage:node
npm run coverage:deno
npm run test:examples
npm run test:pack
npm run test:interop
npm run test:browser
```

## Architecture & Guidelines

- **Zero runtime dependencies in `gerror` core:** Do not use Node-only APIs (`Buffer`, `process`, `fs`) in `packages/gerror`.
- **Coverage floors:** Lines `>=95%`, branches `>=90%`, functions `>=95%`.
- **Native ESM & TypeScript:** Use explicit `.ts` relative import extensions (`rewriteRelativeImportExtensions` + `erasableSyntaxOnly`).
- **Security:** All untrusted decoding (`fromData`, `parse`, `statusToData`, `fromConnectError`) must enforce strict schema/own-key checks, finite numbers, valid Base64, and resource budgets.
