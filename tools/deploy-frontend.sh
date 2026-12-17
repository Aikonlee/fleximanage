#!/usr/bin/env bash
# Canonical frontend release: build from a git ref, embed its short SHA in the
# bundle, swap the deployed build atomically, and verify the served asset.
#
# Usage (deploy; run as root):
#   sudo -n bash tools/deploy-frontend.sh [git-ref]
#
# Verify the currently served build without changing it:
#   bash tools/deploy-frontend.sh --verify-only
#
# Environment:
#   DEPLOY_DIR   default /opt/fleximanage-stage
#   DEPLOY_URL   default https://manage.miwide.com
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/fleximanage-stage}"
DEPLOY_URL="${DEPLOY_URL:-https://manage.miwide.com}"
MODE=deploy
REF="HEAD"
if [ "${1:-}" = "--verify-only" ]; then
  MODE=verify
else
  REF="${1:-HEAD}"
fi

SHORT="$(git -C "$REPO_DIR" rev-parse --short=8 "$REF")"
[ "${#SHORT}" -eq 8 ] || { echo "ERROR: expected an 8-character revision, got '$SHORT'" >&2; exit 2; }
case "$SHORT" in (*[!0-9a-f]*) echo "ERROR: revision is not hex: $SHORT" >&2; exit 2;; esac

if [ "$MODE" = deploy ] && [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: deploy mode must run as root (use sudo -n bash $0)" >&2
  exit 2
fi

verify_served() {
  local html asset served_sha disk_sha
  html="$(mktemp)"
  asset="$(mktemp)"
  trap 'rm -f "$html" "$asset"' RETURN
  for _ in 1 2 3 4 5; do
    if curl -fsS -A 'Mozilla/5.0' --max-time 15 "$DEPLOY_URL/" -o "$html"; then break; fi
    sleep 2
  done
  local asset_path
  asset_path="$(grep -oE 'static/index-[A-Za-z0-9_-]+\.js' "$html" | head -1)"
  [ -n "$asset_path" ] || { echo "ERROR: served HTML has no hashed JS asset" >&2; return 1; }
  curl -fsS -A 'Mozilla/5.0' --max-time 20 "$DEPLOY_URL/$asset_path" -o "$asset"
  served_sha="$(sha256sum "$asset" | awk '{print $1}')"
  disk_sha="$(sha256sum "$DEPLOY_DIR/frontend/build/$asset_path" | awk '{print $1}')"
  [ "$served_sha" = "$disk_sha" ] || {
    echo "ERROR: served asset $asset_path differs from deployed build" >&2
    echo "  served=$served_sha disk=$disk_sha" >&2
    return 1
  }
  grep -q "$SHORT" "$asset" || {
    echo "ERROR: served asset does not embed revision $SHORT" >&2
    return 1
  }
  echo "OK: $DEPLOY_URL serves $asset_path (sha256=$served_sha, rev=$SHORT)"
}

if [ "$MODE" = verify ]; then
  verify_served
  exit 0
fi

git -C "$REPO_DIR" diff --quiet && git -C "$REPO_DIR" diff --cached --quiet || {
  echo "ERROR: tracked worktree is dirty; commit or stash before release" >&2
  exit 2
}
[ -d "$DEPLOY_DIR/frontend/node_modules" ] || {
  echo "ERROR: missing $DEPLOY_DIR/frontend/node_modules" >&2
  exit 2
}

BUILD_ROOT="$(mktemp -d /var/tmp/fleximanage-frontend-build.XXXXXX)"
SNAP="/var/lib/fleximanage/frontend-deploy-${SHORT}-$(date -u +%Y%m%dT%H%M%SZ)"
cleanup() { rm -rf "$BUILD_ROOT"; }
trap cleanup EXIT

git -C "$REPO_DIR" archive "$REF" frontend | tar -x -C "$BUILD_ROOT"
VERSION="$(/usr/bin/node -e '
  const { version } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) {
    console.error("ERROR: missing or invalid version in frontend/package.json");
    process.exit(1);
  }
  process.stdout.write(version);
' "$BUILD_ROOT/frontend/package.json")" || exit 3
ln -s "$DEPLOY_DIR/frontend/node_modules" "$BUILD_ROOT/frontend/node_modules"
(cd "$BUILD_ROOT/frontend" && BUILD_REV="$SHORT" /usr/bin/node ./node_modules/vite/bin/vite.js build --configLoader runner --outDir "$BUILD_ROOT/newbuild")

BUNDLE="$(find "$BUILD_ROOT/newbuild/static" -maxdepth 1 -name 'index-*.js' -print -quit)"
[ -n "$BUNDLE" ] || { echo "ERROR: build produced no index JS bundle" >&2; exit 3; }
grep -q "$SHORT" "$BUNDLE" || { echo "ERROR: built bundle does not embed revision $SHORT" >&2; exit 3; }
FOOTER="All Rights Reserved · v$VERSION · Rev $SHORT"
grep -Fq "$FOOTER" "$BUNDLE" || { echo "ERROR: built bundle does not display '$FOOTER'" >&2; exit 3; }

install -d -m 0700 -o root -g root "$SNAP"
tar -C "$DEPLOY_DIR/frontend" -cf "$SNAP/frontend-build-before.tar" build
sha256sum "$SNAP/frontend-build-before.tar" > "$SNAP/SHA256SUMS"

install -d -m 0755 -o root -g root "$DEPLOY_DIR/frontend/build.new"
cp -a "$BUILD_ROOT/newbuild/." "$DEPLOY_DIR/frontend/build.new"/
rm -rf "$DEPLOY_DIR/frontend/build.old"
mv "$DEPLOY_DIR/frontend/build" "$DEPLOY_DIR/frontend/build.old"
mv "$DEPLOY_DIR/frontend/build.new" "$DEPLOY_DIR/frontend/build"
rm -rf "$DEPLOY_DIR/frontend/build.old"

if ! verify_served; then
  echo "ERROR: post-deploy verification failed; restoring snapshot $SNAP" >&2
  rm -rf "$DEPLOY_DIR/frontend/build"
  tar -C "$DEPLOY_DIR/frontend" -xf "$SNAP/frontend-build-before.tar"
  exit 4
fi

echo "DEPLOYED: ref=$REF rev=$SHORT snapshot=$SNAP"
