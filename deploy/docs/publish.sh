#!/usr/bin/env bash
# Publish a built Docusaurus site (docs-site/build) to the docs bucket's site/
# prefix, invalidate CloudFront and verify a few routes over HTTPS.
#
# Usage: deploy/docs/publish.sh [BUILD_DIR]
# Needs: DOCS_BUCKET, DOCS_DISTRIBUTION_ID, DOCS_CLOUDFRONT_DOMAIN and an AWS
# session for the gizu-docs-deploy role (CI) or a reviewed operator session.
set -euo pipefail

BUILD="${1:-docs-site/build}"
: "${DOCS_BUCKET:?set DOCS_BUCKET}"
: "${DOCS_DISTRIBUTION_ID:?set DOCS_DISTRIBUTION_ID}"
: "${DOCS_CLOUDFRONT_DOMAIN:?set DOCS_CLOUDFRONT_DOMAIN}"
DEST="s3://${DOCS_BUCKET}/site"

for required in index.html 404.html sitemap.xml; do
  [[ -f "$BUILD/$required" ]] || { echo "missing $BUILD/$required; build the site first" >&2; exit 1; }
done
if find "$BUILD" -type l | grep -q .; then
  echo "refusing to publish symlinks from $BUILD" >&2
  exit 1
fi

# 1. Content-hashed bundles: cache for a year. Old ones are kept so pages
#    cached at the edge or in browsers keep working.
aws s3 sync "$BUILD/assets" "$DEST/assets" --only-show-errors \
  --cache-control "public, max-age=31536000, immutable"

# 2. Other static files (images, fonts, sitemap): five minutes.
aws s3 sync "$BUILD" "$DEST" --only-show-errors \
  --exclude "assets/*" --exclude "*.html" --exclude ".nojekyll" \
  --cache-control "public, max-age=300"

# 3. HTML last, so pages only point at bundles that already exist.
aws s3 sync "$BUILD" "$DEST" --only-show-errors \
  --exclude "*" --include "*.html" \
  --cache-control "public, max-age=60"

# 4. Remove pages and files that no longer exist (everything is already
#    uploaded above, so this only deletes). Versioning keeps them recoverable.
aws s3 sync "$BUILD" "$DEST" --only-show-errors --delete --size-only \
  --exclude "assets/*" --exclude ".nojekyll"

INVALIDATION=$(aws cloudfront create-invalidation --distribution-id "$DOCS_DISTRIBUTION_ID" \
  --paths "/*" --query Invalidation.Id --output text)
aws cloudfront wait invalidation-completed --distribution-id "$DOCS_DISTRIBUTION_ID" --id "$INVALIDATION"

check() {
  local path="$1" expected="$2" status
  status=$(curl -sS -o /dev/null -w '%{http_code}' --retry 3 --retry-all-errors "https://${DOCS_CLOUDFRONT_DOMAIN}${path}")
  if [[ "$status" != "$expected" ]]; then
    echo "GET $path returned $status, expected $expected" >&2
    return 1
  fi
  echo "GET $path -> $status"
}
check / 200
check /how-it-works 200
check /transaction-flows/ 200
check /img/chameleon.svg 200
check /this-page-does-not-exist 404
echo "Published $(git rev-parse --short HEAD 2>/dev/null || echo build) to https://${DOCS_CLOUDFRONT_DOMAIN}"
