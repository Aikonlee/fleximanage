#!/usr/bin/env bash
# Read-only repository hygiene verification:
# 1. Validates .gitignore behavior with `git check-ignore` (including node_modules symlinks and .env.* vs !.env.example) and confirms zero tracked-but-ignored files.
# 2. Validates README.md fenced code blocks, relative links, anchor targets, and Quick local setup `cd` progression dry-run.
# 3. Verifies tools/check-deploy-tree.sh deliberate allow/deny behavior in an isolated temp dir under ${TMPDIR:-...}.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

TMP_BASE="${TMPDIR:-${HERMES_SCRATCH_DIR:-/tmp}}"
TMP_BASE="${TMP_BASE%/}"
[ -n "$TMP_BASE" ] || TMP_BASE="/tmp"
mkdir -p "$TMP_BASE"
export TMPDIR="$TMP_BASE"

tmp_root="$(mktemp -d "${TMP_BASE}/fleximanage-repo-hygiene.XXXXXX")"
trap 'rm -rf "$tmp_root"' EXIT

failures=0

pass() {
  printf 'PASS: %s\n' "$1"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}

assert_ignored() {
  local path="$1"
  if git -C "$REPO_DIR" check-ignore --no-index -q "$path"; then
    pass "ignored: $path"
  else
    fail "expected to be ignored by .gitignore: $path"
  fi
}

assert_not_ignored() {
  local path="$1"
  if git -C "$REPO_DIR" check-ignore --no-index -q "$path"; then
    local detail
    detail="$(git -C "$REPO_DIR" check-ignore --no-index -v "$path" || true)"
    fail "expected NOT to be ignored: $path ($detail)"
  else
    pass "not ignored: $path"
  fi
}

# 1. Tracked-but-ignored check
tracked_ignored="$(git -C "$REPO_DIR" ls-files -ci --exclude-standard)"
if [ -z "$tracked_ignored" ]; then
  pass "no tracked files are ignored by .gitignore"
else
  fail "tracked-but-ignored files found: $tracked_ignored"
fi

# 2. Broad-ignore regression checks (legitimate source/scripts/docs/tests must remain trackable)
for p in \
  "backend/scripts/verify-psk-key-generation.js" \
  "scripts/local-helper.js" \
  "docs/architecture.md" \
  "backend/docs/notes.md" \
  "tools/check-deploy-tree.sh" \
  "tools/check-repo-hygiene.sh" \
  "backend/tests/tunnel-psk-keys.test.js" \
  "deploy/fleximanage-nginx.conf" \
  "deploy/fleximanage-tls-hook" \
  "backend/audits/notes.md" \
  "backend/sbom/notes.md" \
  "frontend/src/App.jsx" \
  "README.md" \
  "PROVENANCE.md" \
  "SECURITY.md" \
  "DEVELOPMENT_BASELINE.md" \
  "backend/utils/build.js" \
  ".env.example" \
  "backend/.env.example" \
  "frontend/.env.example"; do
  assert_not_ignored "$p"
done

# 3. Narrowly scoped ignore checks (caches, backups, builds, coverage, artifacts, secrets, node_modules)
for p in \
  "node_modules" \
  "backend/node_modules" \
  "frontend/node_modules" \
  "node_modules/pkg/index.js" \
  "backend/node_modules/pkg/index.js" \
  "frontend/node_modules/pkg/index.js" \
  ".npm/_cacache/index" \
  "frontend/.npm/_cacache/index" \
  "backend/.npm/_cacache/index" \
  ".cache/tool.json" \
  ".eslintcache" \
  "frontend/.vite/deps/chunk.js" \
  "frontend/.vitest/cache.json" \
  "frontend/build/index.html" \
  "build/output.txt" \
  "backend/public/index.html" \
  "backend/public_backup/index.html" \
  "coverage/lcov.info" \
  "backend/coverage/lcov.info" \
  "frontend/coverage/lcov.info" \
  "dist/bundle.js" \
  "backend/dist/bundle.js" \
  "frontend/dist/bundle.js" \
  "logs/app.log" \
  "backend/logs/app.log" \
  "tmp/work.tmp" \
  "backend/tmp/openvpn_pki" \
  "backend/audit-all.json" \
  "backend/audit-production.json" \
  "frontend/audit-all.json" \
  "frontend/e2e/fixture-state.json" \
  "frontend/e2e/fixture-state.json.bak" \
  "frontend/e2e/results.json" \
  "playwright-report/index.html" \
  "test-results/report.xml" \
  "debug.log" \
  "server.pid" \
  "scratch.tmp" \
  "configs.js.bak" \
  "configs.js.backup" \
  "bundle.tar.gz" \
  ".env" \
  ".env.local" \
  ".env.production" \
  ".env.staging" \
  ".env.test" \
  ".env.production.local" \
  ".env.example.local" \
  "backend/.env" \
  "backend/.env.production" \
  "backend/.env.staging" \
  "backend/.env.test" \
  "frontend/.env" \
  "frontend/.env.production" \
  "frontend/.env.staging" \
  "frontend/.env.test" \
  "backend/bin/tls/domain.key" \
  "backend/bin/cert.example/fullchain.pem" \
  "cert.example/privkey.pem" \
  "private.key" \
  "server.pem" \
  ".DS_Store" \
  ".vscode/settings.json" \
  ".idea/workspace.xml" \
  "audits/codex-trusted-line-vs-deploy.md" \
  "sbom/backend.cdx.json" \
  "security-fixes.patch"; do
  assert_ignored "$p"
done

# 3b. Real filesystem symlink-to-directory node_modules and .env.* vs !.env.example check
sym_target="$tmp_root/symlink-target"
sym_repo="$tmp_root/gitignore-fs-check"
mkdir -p "$sym_target" "$sym_repo/backend" "$sym_repo/frontend"
git -C "$sym_repo" init -q
cp "$REPO_DIR/.gitignore" "$sym_repo/.gitignore"
ln -s "$sym_target" "$sym_repo/node_modules"
ln -s "$sym_target" "$sym_repo/backend/node_modules"
ln -s "$sym_target" "$sym_repo/frontend/node_modules"

for sym_path in "node_modules" "backend/node_modules" "frontend/node_modules"; do
  if git -C "$sym_repo" check-ignore -q "$sym_path" && [ -z "$(git -C "$sym_repo" status --porcelain -- "$sym_path")" ]; then
    pass "symlink-to-directory ignored by .gitignore: $sym_path"
  else
    fail "symlink-to-directory NOT ignored by .gitignore: $sym_path"
  fi
done

: > "$sym_repo/.env.production"
: > "$sym_repo/backend/.env.staging"
: > "$sym_repo/frontend/.env.test"
: > "$sym_repo/.env.example"
: > "$sym_repo/backend/.env.example"
: > "$sym_repo/frontend/.env.example"

for env_secret in ".env.production" "backend/.env.staging" "frontend/.env.test"; do
  if git -C "$sym_repo" check-ignore -q "$env_secret" && [ -z "$(git -C "$sym_repo" status --porcelain -- "$env_secret")" ]; then
    pass "filesystem env file ignored by .gitignore: $env_secret"
  else
    fail "filesystem env file NOT ignored by .gitignore: $env_secret"
  fi
done

for env_example in ".env.example" "backend/.env.example" "frontend/.env.example"; do
  if ! git -C "$sym_repo" check-ignore -q "$env_example" && [ -n "$(git -C "$sym_repo" status --porcelain -- "$env_example")" ]; then
    pass "filesystem env example remains trackable: $env_example"
  else
    fail "filesystem env example unexpectedly ignored: $env_example"
  fi
done

# 4. README.md code block and relative link/anchor checks
if node - "$REPO_DIR" <<'EOF'
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const repoDir = process.argv[2];
const readmePath = path.join(repoDir, 'README.md');
const content = fs.readFileSync(readmePath, 'utf8');
const lines = content.split(/\r?\n/);

let inFence = false;
let fenceMarker = '';
let fenceLine = 0;
const headings = new Map();
const nonCodeLines = [];

function slugify(text) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-');
  const count = headings.get(base) || 0;
  headings.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

const anchors = new Set();

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
  if (fenceMatch) {
    const marker = fenceMatch[1][0];
    if (!inFence) {
      inFence = true;
      fenceMarker = marker;
      fenceLine = i + 1;
    } else if (marker === fenceMarker && line.trim().replace(new RegExp(`^\\${marker}+`), '').trim() === '') {
      inFence = false;
      fenceMarker = '';
    }
    continue;
  }
  if (!inFence) {
    nonCodeLines.push({ num: i + 1, text: line });
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (h) {
      anchors.add(slugify(h[1]));
    }
  }
}

const errors = [];
if (inFence) {
  errors.push(`Unclosed fenced code block starting at line ${fenceLine}`);
}

const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
let linkCount = 0;
for (const { num, text } of nonCodeLines) {
  let match;
  while ((match = linkRe.exec(text)) !== null) {
    const rawTarget = match[1].trim().split(/\s+/)[0];
    if (/^(https?:|mailto:|#)/i.test(rawTarget)) {
      if (rawTarget.startsWith('#')) {
        linkCount++;
        const anchor = rawTarget.slice(1).toLowerCase();
        if (!anchors.has(anchor)) {
          errors.push(`README.md:${num}: broken internal anchor ${rawTarget}`);
        }
      }
      continue;
    }
    linkCount++;
    const [relPath] = rawTarget.split('#');
    const resolved = path.resolve(repoDir, relPath);
    if (!fs.existsSync(resolved)) {
      errors.push(`README.md:${num}: broken relative link ${rawTarget}`);
    } else {
      const relFromRepo = path.relative(repoDir, resolved);
      const ig = spawnSync('git', ['-C', repoDir, 'check-ignore', '--no-index', '-q', relFromRepo]);
      if (ig.status === 0) {
        errors.push(`README.md:${num}: relative link targets gitignored path ${rawTarget}`);
      }
    }
  }
}

// Guard against known stale/private leaks reappearing in README.md
const forbiddenPatterns = [
  { label: 'internal root mongo credential path', re: /\/root\/\.mongo-admin\.cnf/i },
  { label: 'stale PM2 active service instruction', re: /pm2\s+(start|restart|logs)\s+fleximanage-backend/i },
  { label: 'stale direct-Node no-nginx claim', re: /nginx is not in the request path/i },
  { label: 'stale 6.4.32 ISO download link', re: /flexiEdge\.focal\.6\.4\.32\.iso\.zip/i }
];
for (const { label, re } of forbiddenPatterns) {
  if (re.test(content)) {
    errors.push(`README.md contains forbidden stale/private pattern (${label})`);
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(err);
  process.exit(1);
}
console.log(`README checks OK (${linkCount} local/anchor links verified, code fences balanced)`);
EOF
then
  pass "README.md code fences, relative links, anchors, and stale-claim guards"
else
  fail "README.md verification failed"
fi

# 4b. README.md Quick local setup shell dry-run check (validates `cd` progression from repo root)
quick_setup_script="$tmp_root/readme-quick-setup.sh"
if node - "$REPO_DIR" "$quick_setup_script" <<'EOF'
const fs = require('fs');
const path = require('path');

const repoDir = process.argv[2];
const outPath = process.argv[3];
const lines = fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8').split(/\r?\n/);

let inSection = false;
let inBlock = false;
let blockLines = [];

for (const line of lines) {
  if (!inSection) {
    if (/^###\s+Quick local setup\b/i.test(line)) {
      inSection = true;
    }
    continue;
  }
  if (!inBlock) {
    if (/^#{1,3}\s+/.test(line)) break;
    if (/^\s*```(?:bash|sh)\s*$/i.test(line)) {
      inBlock = true;
    }
    continue;
  }
  if (/^\s*```\s*$/.test(line)) {
    break;
  }
  blockLines.push(line);
}

if (blockLines.length === 0) {
  console.error('Could not locate Quick local setup bash block in README.md');
  process.exit(1);
}
fs.writeFileSync(outPath, blockLines.join('\n') + '\n', 'utf8');
EOF
then
  if bash -n "$quick_setup_script"; then
    dry_run_trace="$tmp_root/quick-setup-trace.txt"
    if (
      set -euo pipefail
      cd "$REPO_DIR"
      : > "$dry_run_trace"
      npm() {
        if [ ! -f "$PWD/package.json" ]; then
          printf 'ERROR: npm invoked without package.json in %s\n' "$PWD" >&2
          return 1
        fi
        printf '%s|%s\n' "$PWD" "$*" >> "$dry_run_trace"
      }
      PATH=""
      # shellcheck disable=SC1090
      source "$quick_setup_script"
    ); then
      if grep -Fqx "${REPO_DIR}/backend|ci" "$dry_run_trace" &&
         grep -Fqx "${REPO_DIR}/frontend|ci" "$dry_run_trace" &&
         grep -Fqx "${REPO_DIR}/frontend|run build" "$dry_run_trace" &&
         grep -Fqx "${REPO_DIR}/backend|start" "$dry_run_trace"; then
        pass "README.md Quick local setup shell dry-run (cd progression verified from repo root)"
      else
        fail "README.md Quick local setup dry-run did not exercise expected backend/frontend commands"
      fi
    else
      fail "README.md Quick local setup shell dry-run failed (invalid cd progression)"
    fi
  else
    fail "README.md Quick local setup code block failed bash -n syntax check"
  fi
else
  fail "Failed to extract README.md Quick local setup code block"
fi

# 5. tools/check-deploy-tree.sh deliberate allow/deny check (isolated temp dir)
tmp_deploy="$tmp_root/deploy-check"
mkdir -p "$tmp_deploy"

# Seed temp dir with tracked HEAD files + expected runtime/build artifacts
git -C "$REPO_DIR" archive HEAD | tar -x -C "$tmp_deploy"
mkdir -p "$tmp_deploy/backend/bin/tls" "$tmp_deploy/backend/logs" "$tmp_deploy/frontend/build" "$tmp_deploy/backend/.npm"
: > "$tmp_deploy/backend/bin/tls/certificate.pem"
: > "$tmp_deploy/backend/logs/app.log"
: > "$tmp_deploy/backend/.env"
: > "$tmp_deploy/frontend/build/index.html"
: > "$tmp_deploy/backend/audit-production.json"

if "$REPO_DIR/tools/check-deploy-tree.sh" "$tmp_deploy" HEAD >/dev/null 2>&1; then
  pass "check-deploy-tree.sh allows expected runtime/build artifacts"
else
  fail "check-deploy-tree.sh unexpectedly rejected expected runtime/build artifacts"
fi

# Introduce a local backup artifact that .gitignore ignores in dev worktrees,
# confirming check-deploy-tree.sh still catches it as deployment drift.
: > "$tmp_deploy/backend/stray.bak"
if "$REPO_DIR/tools/check-deploy-tree.sh" "$tmp_deploy" HEAD >/dev/null 2>&1; then
  fail "check-deploy-tree.sh failed to flag stray .bak file as drift"
else
  pass "check-deploy-tree.sh deliberately flags stray .bak file as drift"
fi

if [ "$failures" -ne 0 ]; then
  printf 'HYGIENE CHECK FAILED (%d failure(s))\n' "$failures" >&2
  exit 1
fi

printf 'ALL REPO HYGIENE CHECKS PASSED\n'
