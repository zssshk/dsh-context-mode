#!/bin/sh
# 用法: scripts/vendor-engine.sh <context-mode release-out 目录>
set -eu
src="${1:?release-out dir required}"
cd "$(dirname "$0")/.."
cp "$src/server.mjs" "$src/hook.mjs" "$src/run.mjs" "$src/search.mjs" vendor/
cp "$src/LICENSE" vendor/LICENSE-context-mode
ls -la vendor/
