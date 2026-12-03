#!/usr/bin/env bash
# Publish the assembled brand kit (deploy/brand/build.sh output) to the brand
# bucket's site/ prefix, invalidate CloudFront and verify a few paths over HTTPS.
#
# Usage: deploy/brand/publish.sh [BUILD_DIR]
# Needs: BRAND_BUCKET, BRAND_DISTRIBUTION_ID, BRAND_CLOUDFRONT_DOMAIN and an AWS
# session for the gizu-brand-deploy role (CI) or a reviewed operator session.
set -euo pipefail

BUILD="${1:-deploy/brand/dist}"
: "${BRAND_BUCKET:?set BRAND_BUCKET}"
: "${BRAND_DISTRIBUTION_ID:?set BRAND_DISTRIBUTION_ID}"
: "${BRAND_CLOUDFRONT_DOMAIN:?set BRAND_CLOUDFRONT_DOMAIN}"
DEST="s3://${BRAND_BUCKET}/site"

for required in index.html 404.html gizulogo.svg brand/gizu-mark-light.svg; do
  [[ -f "$BUILD/$required" ]] || { echo "missing $BUILD/$required; run deploy/brand/build.sh first" >&2; exit 1; }
done
if find "$BUILD" -type l | grep -q .; then
  echo "refusing to publish symlinks from $BUILD" >&2
  exit 1
fi

# 1. Content-hashed bundles: cache for a year. Old ones are kept so pages
#    cached at the edge or in browsers keep working.
aws s3 sync "$BUILD/assets" "$DEST/assets" --only-show-errors \
  --cache-control "public, max-age=31536000, immutable"

# 2. Other static files (logos, fonts): five minutes.
aws s3 sync "$BUILD" "$DEST" --only-show-errors \
  --exclude "assets/*" --exclude "*.html" \
  --cache-control "public, max-age=300"

# 3. HTML last, so pages only point at bundles that already exist.
aws s3 sync "$BUILD" "$DEST" --only-show-errors \
  --exclude "*" --include "*.html" \
  --cache-control "public, max-age=60"

# 4. Remove pages and files that no longer exist (everything is already
#    uploaded above, so this only deletes). Versioning keeps them recoverable.
aws s3 sync "$BUILD" "$DEST" --only-show-errors --delete --size-only \
  --exclude "assets/*"

INVALIDATION=$(aws cloudfront create-invalidation --distribution-id "$BRAND_DISTRIBUTION_ID" \
  --paths "/*" --query Invalidation.Id --output text)
aws cloudfront wait invalidation-completed --distribution-id "$BRAND_DISTRIBUTION_ID" --id "$INVALIDATION"

check() {
  local path="$1" expected="$2" status
  status=$(curl -sS -o /dev/null -w '%{http_code}' --retry 3 --retry-all-errors "https://${BRAND_CLOUDFRONT_DOMAIN}${path}")
  if [[ "$status" != "$expected" ]]; then
    echo "GET $path returned $status, expected $expected" >&2
    return 1
  fi
  echo "GET $path -> $status"
}
check / 200
check /gizulogo.svg 200
check /brand/gizu-mark-light.svg 200
check /brand 301
check /missing-file.png 404
echo "Published $(git rev-parse --short HEAD 2>/dev/null || echo build) to https://${BRAND_CLOUDFRONT_DOMAIN}"
