#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <tarball-dir>" >&2
  exit 1
fi

TARBALL_DIR="$(cd "$1" && pwd)"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The consumer type-checks the shipped .d.ts with the repo's TypeScript range.
TS_RANGE="$(node -p "require('$ROOT_DIR/package.json').devDependencies.typescript")"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

find_tarball() {
  local prefix="$1"
  local matches=()
  while IFS= read -r line; do
    [[ -n $line ]] && matches+=("$line")
  done < <(find "$TARBALL_DIR" -maxdepth 1 -type f -name "${prefix}-[0-9]*.tgz" | sort)

  if [[ ${#matches[@]} -ne 1 ]]; then
    echo "Expected exactly 1 tarball for $prefix in $TARBALL_DIR, found ${#matches[@]}" >&2
    exit 1
  fi
  echo "${matches[0]}"
}

GERROR_TGZ="$(find_tarball "gerror")"
PROTO_TGZ="$(find_tarball "gerror-protobuf")"
CONNECT_TGZ="$(find_tarball "gerror-connect")"

mkdir -p "$TMP_DIR/consumer"
cat > "$TMP_DIR/consumer/package.json" <<EOF
{
  "name": "gerror-pack-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "gerror": "file:$GERROR_TGZ",
    "gerror-protobuf": "file:$PROTO_TGZ",
    "gerror-connect": "file:$CONNECT_TGZ"
  },
  "devDependencies": {
    "typescript": "$TS_RANGE"
  }
}
EOF

cd "$TMP_DIR/consumer"
npm install --no-audit --no-fund
for pkg in gerror gerror-protobuf gerror-connect; do
  count="$(find node_modules -name package.json -path "*/$pkg/package.json" | wc -l)"
  if [[ "$count" -ne 1 ]]; then
    echo "Expected exactly 1 installed copy of $pkg, found $count" >&2
    exit 1
  fi
done

node --input-type=module <<'EOF'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import * as gerrorMod from 'gerror'
import { Code, GError } from 'gerror'
import * as limitsMod from 'gerror/limits'
import { fromStatus, toStatus } from 'gerror-protobuf'
import { fromConnectError, toConnectError } from 'gerror-connect'

const manifests = Object.fromEntries(
  ['gerror', 'gerror-protobuf', 'gerror-connect'].map((pkg) => [
    pkg,
    JSON.parse(readFileSync(`node_modules/${pkg}/package.json`, 'utf8')),
  ]),
)
const expectedRange = `^${manifests.gerror.version}`
assert.equal(manifests['gerror-protobuf'].peerDependencies.gerror, expectedRange)
assert.equal(manifests['gerror-connect'].peerDependencies.gerror, expectedRange)
assert.equal(manifests['gerror-connect'].peerDependencies['gerror-protobuf'], expectedRange)

assert.deepEqual(Object.keys(gerrorMod).sort(), ['Code', 'GError'])
assert.deepEqual(Object.keys(limitsMod).sort(), [
  'DEFAULT_MAX_BYTES',
  'DEFAULT_MAX_DEPTH',
  'DEFAULT_MAX_DETAILS',
  'DEFAULT_MAX_DETAIL_BYTES',
  'DEFAULT_MAX_ERRORS',
  'DEFAULT_MAX_MESSAGE_BYTES',
  'DEFAULT_MAX_NODES',
  'DEFAULT_MAX_STACK_BYTES',
  'DEFAULT_MAX_TYPE_URL_BYTES',
  'HARD_CAP_MAX_BYTES',
  'HARD_CAP_MAX_DEPTH',
  'HARD_CAP_MAX_NODES',
])
assert.equal(existsSync('node_modules/gerror/dist/limits-export.d.ts'), true, 'gerror missing dist/limits-export.d.ts')
for (const pkg of ['gerror', 'gerror-protobuf', 'gerror-connect']) {
  assert.equal(existsSync(`node_modules/${pkg}/dist/mod.d.ts`), true, `${pkg} missing dist/mod.d.ts`)
  assert.equal(existsSync(`node_modules/${pkg}/README.md`), true, `${pkg} missing README.md`)
  assert.equal(existsSync(`node_modules/${pkg}/LICENSE`), true, `${pkg} missing LICENSE`)
  assert.equal(existsSync(`node_modules/${pkg}/NOTICE`), true, `${pkg} missing NOTICE`)
}

const info = { domain: 'gerror.dev', reason: 'PACKED', metadata: { k: 'v' } }
const err = new GError('packed test', { code: Code.NotFound, info, cause: { id: 42 } })
const parsed = GError.fromJSON(JSON.stringify(err))
const fromProto = fromStatus(toStatus(parsed, { cause: 'include' }))
const fromConnect = fromConnectError(toConnectError(fromProto, { cause: 'include' }))

assert.equal(fromConnect.code, Code.NotFound)
assert.equal(fromConnect.message, 'packed test')
assert.deepEqual(fromConnect.cause, { id: 42 })
assert.deepEqual(fromConnect.info, info)
const protobufMod = await import('gerror-protobuf')
const connectMod = await import('gerror-connect')
assert.equal('errorInfo' in protobufMod, false)
// 2.7.0 (RFC #67): the public surface is Status codec + standard google.rpc details only.
assert.deepEqual(Object.keys(protobufMod).sort(), [
  'BadRequestSchema',
  'DebugInfoSchema',
  'ErrorInfoSchema',
  'HelpSchema',
  'LocalizedMessageSchema',
  'PreconditionFailureSchema',
  'QuotaFailureSchema',
  'RequestInfoSchema',
  'ResourceInfoSchema',
  'RetryInfoSchema',
  'StatusSchema',
  'fromStatus',
  'packDetail',
  'toStatus',
  'unpackDetail',
])
for (const removed of ['createGErrorRegistry', 'upgradeJSON', 'ErrorContextSchema', 'OmittedCauseSchema', 'OmittedCause_Reason']) {
  assert.equal(removed in protobufMod, false, `gerror-protobuf must not export ${removed}`)
}
assert.deepEqual(Object.keys(connectMod).sort(), ['fromConnectError', 'toConnectError'])
console.log(`pack-testing passed on Node ${process.version}`)
EOF

# Type-level contract of the shipped declarations: compiled, never run.
cat > types-check.ts <<'TS'
import { Code, GError, type GErrorInfo } from 'gerror'
// @ts-expect-error removed in 2.4.0
import type { ErrorInfo as Removed } from 'gerror'
import type { ErrorInfo } from 'gerror-protobuf'
// @ts-expect-error removed in 2.7.0 (RFC #67)
import type { ErrorContext } from 'gerror-protobuf'
import { type ConnectErrorOptions, toConnectError } from 'gerror-connect'

const err = new GError('typed', { code: Code.NotFound, info: { domain: 'd', reason: 'R' } })
// `GErrorInfo` is the type of `err.info`, and imports next to gerror-protobuf's
// `ErrorInfo` without an alias.
const info: GErrorInfo | undefined = err.info
// gerror-protobuf's `ErrorInfo` is the generated message, a different type:
// plain identity data is not one.
// @ts-expect-error GErrorInfo has no protobuf `$typeName`
const message: ErrorInfo = { domain: 'd', reason: 'R', metadata: {} } as GErrorInfo
// The connect `registry` option was removed in 2.7.0: details always travel as raw bytes.
// @ts-expect-error unknown option
const connectOptions: ConnectErrorOptions = { registry: undefined }
toConnectError(err, connectOptions)
export { info, message, type Removed, type ErrorContext }
TS
cat > tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "target": "es2024",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "types": []
  },
  "files": ["types-check.ts"]
}
JSON
npx --no-install tsc -p tsconfig.json
echo "type-checking passed with $(npx --no-install tsc --version)"
