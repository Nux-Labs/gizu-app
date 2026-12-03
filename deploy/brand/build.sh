#!/usr/bin/env bash
# Build the landing app and assemble only the brand kit page into a static
# site for brand.gizu.io (index.html at the root).
#
# Usage: deploy/brand/build.sh [OUT_DIR]   (default: deploy/brand/dist)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/deploy/brand/dist}"
LANDING="$ROOT/landing"

npm --prefix "$LANDING" run build >/dev/null
DIST="$LANDING/dist"
[[ -f "$DIST/brand/index.html" ]] || { echo "landing build has no brand/index.html" >&2; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT/assets"

# The brand entry HTML, served at the root.
cp "$DIST/brand/index.html" "$OUT/index.html"

# Only the bundles the brand page loads (entry script, its chunks and CSS).
# Vite references them with absolute /assets/ paths.
copy_asset() {
  local name="$1"
  if [[ -f "$OUT/assets/$name" ]]; then return 0; fi
  cp "$DIST/assets/$name" "$OUT/assets/$name"
  # Follow imports between chunks.
  if [[ "$name" == *.js ]]; then
    { grep -oE '\./[A-Za-z0-9_.-]+\.(js|css)' "$DIST/assets/$name" || true; } | sed 's#^\./##' | sort -u | while read -r dep; do
      if [[ -f "$DIST/assets/$dep" ]]; then copy_asset "$dep"; fi
    done
  fi
  if [[ "$name" == *.css ]]; then
    { grep -oE '/assets/[A-Za-z0-9_.-]+' "$DIST/assets/$name" || true; } | sed 's#^/assets/##' | sort -u | while read -r dep; do
      if [[ -f "$DIST/assets/$dep" ]]; then copy_asset "$dep"; fi
    done
  fi
}
for name in $(grep -oE '/assets/[A-Za-z0-9_.-]+' "$OUT/index.html" | sed 's#^/assets/##' | sort -u); do
  copy_asset "$name"
done

# Static files the page references: logo kit, favicon, fonts.
cp -R "$DIST/brand/." "$OUT/brand/" 2>/dev/null || true
rm -f "$OUT/brand/index.html"
cp "$DIST/gizulogo.svg" "$OUT/gizulogo.svg"
if [[ -d "$DIST/fonts" ]]; then cp -R "$DIST/fonts" "$OUT/fonts"; fi

# Every root-relative URL in the bundles must resolve inside the site.
missing=0
for ref in $(cat "$OUT/index.html" "$OUT"/assets/* 2>/dev/null | grep -aoE '"/(brand|fonts|assets)/[A-Za-z0-9_./-]+"|"/gizulogo\.svg"' | tr -d '"' | sort -u); do
  [[ -e "$OUT$ref" ]] || { echo "missing $ref" >&2; missing=1; }
done
[[ "$missing" == 0 ]] || exit 1

cat > "$OUT/404.html" <<'HTML'
<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found · Gizu Brand Kit</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#04060a;color:#f1f4f8;font:15px/1.5 system-ui,sans-serif}a{color:#9cf}</style>
</head><body><p>Not found. <a href="/">Go to the Gizu brand kit</a></p></body></html>
HTML

echo "Brand site assembled in $OUT:"
(cd "$OUT" && find . -type f | sort)
