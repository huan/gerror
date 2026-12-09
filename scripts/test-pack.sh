#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

TARBALL_DIR="${1:-$TMP_DIR/tarballs}"
mkdir -p "$TARBALL_DIR"

cd "$ROOT_DIR"
npm run build

npm pack --workspace gerror --pack-destination "$TARBALL_DIR" >/dev/null
npm pack --workspace gerror-protobuf --pack-destination "$TARBALL_DIR" >/dev/null
npm pack --workspace gerror-connect --pack-destination "$TARBALL_DIR" >/dev/null

bash "$ROOT_DIR/scripts/verify-tarballs.sh" "$TARBALL_DIR"
