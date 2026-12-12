#!/bin/sh
# Rebuilds vendor/anthropic-sdk.js from Anthropic's official @anthropic-ai/sdk package.
#
# The extension loads with no install or build step, so the SDK is kept as one
# bundled file. This script installs the package in a temporary folder outside
# the extension (so no node_modules ends up inside it), bundles it with esbuild,
# and copies the single file in.
#
# Usage: sh tools/update-sdk.sh [version]   (default: latest)

set -eu

ext_dir="$(cd "$(dirname "$0")/.." && pwd)"
version="${1:-latest}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$work"
npm init -y >/dev/null
npm install --no-audit --no-fund --silent "@anthropic-ai/sdk@$version" esbuild
installed="$(node -p 'JSON.parse(require("fs").readFileSync("node_modules/@anthropic-ai/sdk/package.json", "utf8")).version')"

printf 'export { default } from "@anthropic-ai/sdk";\n' > entry.js
npx esbuild entry.js \
  --bundle \
  --format=esm \
  --platform=browser \
  --target=chrome111 \
  --minify \
  --legal-comments=inline \
  --banner:js="// @anthropic-ai/sdk $installed (Apache-2.0, see anthropic-sdk.LICENSE), bundled by tools/update-sdk.sh. Do not edit by hand." \
  --log-level=warning \
  --outfile="$ext_dir/vendor/anthropic-sdk.js"

cp node_modules/@anthropic-ai/sdk/LICENSE "$ext_dir/vendor/anthropic-sdk.LICENSE"
echo "vendor/anthropic-sdk.js is now @anthropic-ai/sdk $installed"
