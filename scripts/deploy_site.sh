#!/bin/sh
# Publish Portland in voxels on Cloudflare: the app (web/, ~2 MB) as a Worker's static assets on SITE, the map's data
# (web/public/data: ~1.1 GB, ~83,000 files, almost all tiles) in an R2 bucket served on DATA. Too many files for a
# Worker's assets (20,000 free / 100,000 paid) or GitHub Pages (1 GB); R2 has no egress fees, and with a custom domain
# Cloudflare's cache serves repeat requests without touching the bucket.
#
# usage: sh scripts/deploy_site.sh data   # sync the data to R2
#        sh scripts/deploy_site.sh app    # build + deploy the app
#        sh scripts/deploy_site.sh        # both, data first
# (SITE and DATA default to portland.ooo-yay.com and tiles.ooo-yay.com)
#
# The data sync uses rclone (brew install rclone) over R2's S3 API, with an R2 API token (Object Read & Write on the
# bucket), never from a file in the repo: from the environment if set, else from the macOS Keychain, where
# `sh scripts/deploy_site.sh keys` stores them once (hidden prompts). Wrangler can't do the sync itself (it puts one
# object at a time and can't list a bucket) and its login can't mint S3 keys, but it does give the account:
#   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   (dashboard: R2 > Manage API tokens; Keychain item "portland-voxel-r2")
#   CLOUDFLARE_ACCOUNT_ID                    (else the one account `npx wrangler whoami` is logged in to)
# `rclone sync` uploads only what changed and deletes what the build no longer makes (an old transit feed's files).
# One-time setup (bucket, its domain, CORS) is printed by `sh scripts/deploy_site.sh setup`.
set -e
cd "$(dirname "$0")/.."
SITE=${SITE:-portland.ooo-yay.com}  # the site (also the Worker's custom domain in web/wrangler.jsonc)
DATA=${DATA:-tiles.ooo-yay.com}     # the data: the R2 bucket's custom domain
BUCKET=${BUCKET:-portland-voxel-data}
what=${1:-all}
KC=portland-voxel-r2  # the Keychain item (service) holding the R2 keys, as accounts access-key-id and secret-access-key

if [ "$what" = keys ]; then  # one-time: the R2 keys into the Keychain, typed at hidden prompts (each asked twice)
  echo "R2 > Manage API tokens: first the Access Key ID (32 characters), then the Secret Access Key (64)"
  security add-generic-password -U -s "$KC" -l "$KC" -a access-key-id -w
  security add-generic-password -U -s "$KC" -l "$KC" -a secret-access-key -w
  echo "stored in the Keychain as \"$KC\""
  exit 0
fi

if [ "$what" = setup ]; then
  cat <<EOF
one-time setup (wrangler, logged in):
  npx wrangler r2 bucket create $BUCKET --location wnam
  npx wrangler r2 bucket domain add $BUCKET --domain $DATA --zone-id <the zone's id>
  npx wrangler r2 bucket cors set $BUCKET --file scripts/r2-cors.json   (after: SITE=$SITE sh scripts/deploy_site.sh cors)
EOF
  exit 0
fi

if [ "$what" = cors ]; then  # who may read the data from a browser: the site, and the dev server for testing
  cat > scripts/r2-cors.json <<EOF
{
  "rules": [
    { "allowed": { "origins": ["https://$SITE", "http://localhost:5179"], "methods": ["GET", "HEAD"] } }
  ]
}
EOF
  npx wrangler r2 bucket cors set "$BUCKET" --file scripts/r2-cors.json -y
  exit 0
fi

if [ "$what" = data ] || [ "$what" = all ]; then
  # rclone skips symlinks, and sync would then delete their files from the bucket: refuse a linked copy of the data
  # (a worktree's, borrowing the main checkout's tiles); deploy from the checkout that holds the real files
  if [ -n "$(find web/public/data -type l 2>/dev/null | head -1)" ]; then
    echo "web/public/data in $(pwd) has symlinks: deploy from the checkout that holds the real data"; exit 1
  fi
  kc() { security find-generic-password -s "$KC" -a "$1" -w 2>/dev/null || true; }
  R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID:-$(kc access-key-id)}
  R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY:-$(kc secret-access-key)}
  CLOUDFLARE_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID:-$( (cd web && npx wrangler whoami --json 2>/dev/null) | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const a = JSON.parse(s).accounts || []; if (a.length === 1) console.log(a[0].id); } catch {} });' || true)}
  : "${R2_ACCESS_KEY_ID:?no R2 keys: store them once with sh scripts/deploy_site.sh keys (or set R2_ACCESS_KEY_ID)}"
  : "${R2_SECRET_ACCESS_KEY:?no R2 secret: store it once with sh scripts/deploy_site.sh keys (or set R2_SECRET_ACCESS_KEY)}"
  : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID (wrangler is not logged in to exactly one account: npx wrangler login)}"
  export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_ACL=private \
    RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    RCLONE_CONFIG_R2_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
  # the token page shows three values: the S3 access key ID (32 characters) and secret (64), not the token value.
  # With wrong keys rclone 1.75 reports the destination as "a file not a directory": check them first instead.
  if [ ${#R2_ACCESS_KEY_ID} -ne 32 ] || [ ${#R2_SECRET_ACCESS_KEY} -ne 64 ]; then
    echo "R2_ACCESS_KEY_ID should be 32 characters (got ${#R2_ACCESS_KEY_ID}) and R2_SECRET_ACCESS_KEY 64 (got ${#R2_SECRET_ACCESS_KEY}):"
    echo "use the 'Access Key ID' and 'Secret Access Key' from R2 > Manage API tokens, not the token value"
    exit 1
  fi
  rclone lsf "r2:$BUCKET" --max-depth 1 >/dev/null 2>&1 || {
    echo "R2 refused these keys for bucket $BUCKET: check the token has Object Read & Write on it"; exit 1; }
  # tiles change only with a rebuild: a day in browsers; the rest (meta, places, streets, transit) an hour
  rclone sync web/public/data/tiles "r2:$BUCKET/tiles" --transfers 64 --checkers 64 --fast-list --progress \
    --header-upload "Cache-Control: public, max-age=86400" --header-upload "Content-Type: application/octet-stream"
  rclone sync web/public/data "r2:$BUCKET" --exclude "tiles/**" --transfers 16 --fast-list --progress \
    --header-upload "Cache-Control: public, max-age=3600"
fi

if [ "$what" = app ] || [ "$what" = all ]; then
  (cd web && VITE_DATA_URL="https://$DATA/" VITE_SITE_URL="https://$SITE/" pnpm build:site)
  (cd web && npx wrangler deploy)
fi
