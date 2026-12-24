#!/usr/bin/env bash
# Assemble the Libris desktop app: copies the upstream Folio static frontend and pins MyGo.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
git clone --depth 1 https://github.com/proclus381/folio "$TMP/folio"
mkdir -p "$ROOT/frontend/app"
cp -R "$TMP/folio/index.html" "$TMP/folio/css" "$TMP/folio/fonts" "$TMP/folio/icons" "$TMP/folio/js" "$TMP/folio/vendor" "$ROOT/frontend/app/"
rm -f "$ROOT/frontend/app/js/sw.js"
cd "$ROOT" && go mod tidy
echo "Frontend copied to frontend/app. Next: bunx mygo-cli init (verify layout), then mygo dev."
