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
- **Security:** All untrusted decoding (`fromJSON`, `parse`, `statusToJSON`, `fromConnectError`) must enforce strict schema/own-key checks on nested objects (`ErrorDetail`, `ErrorDiagnostics`, `ErrorCause`)—ignoring unknown root keys on `version: 1` `GErrorJSON` for forward compatibility—alongside finite numbers, valid Base64, and resource budgets.

## Releasing

Merging a version bump to `main` triggers CI npm Trusted Publishing (`--tag next` for prereleases, `--tag latest` for stable versions). GitHub Releases are created manually after verifying all three packages share the same `gitHead`:

```bash
V=2.1.0
for p in gerror gerror-protobuf gerror-connect; do npm view "$p@$V" gitHead; done
gh release create "v$V" --target "$(npm view "gerror@$V" gitHead)" --title "v$V" --generate-notes # add --prerelease for prereleases
```
