#!/usr/bin/env bash
# Reject AI attribution in tracked content and in the history reachable from HEAD.
# This intentionally does NOT reject ordinary policy prose or dependency names.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_DIR"

AI_NAMES='Copilot|Claude|ChatGPT|OpenAI|Anthropic|Gemini|Hermes|Codex|Cursor|Devin|Aider'
failures=0

fail() {
  printf 'AI-SIGNATURE: %s\n' "$1" >&2
  failures=$((failures + 1))
}

# Scan text files, excluding lockfiles and vendored dependency trees.
while IFS= read -r -d '' file; do
  case "$file" in
    *package-lock.json|*yarn.lock|*pnpm-lock.yaml|*npm-shrinkwrap.json|*node_modules/*)
      continue
      ;;
  esac
  if git grep -I -n -i -E "(Co-Authored-By|Co-authored-by|Generated-by|AI-generated|AI generated).*($AI_NAMES)|($AI_NAMES).*(Co-Authored-By|Generated-by|AI-generated)" -- "$file" 2>/dev/null; then
    fail "attribution found in $file"
  fi
done < <(git ls-files -z)

# Scan all commit metadata and messages reachable from HEAD.
authors="$(git log --format='%an <%ae>%n%cn <%ce>' HEAD | grep -iE "^(GitHub Copilot|Copilot|Hermes Agent|Hermes|Claude|ChatGPT|OpenAI|Anthropic|Gemini|Codex|Cursor|Devin|Aider)( <|$)" || true)"
if [[ -n "$authors" ]]; then
  printf 'AI-SIGNATURE: AI author/committer identity in history:\n%s\n' "$authors" >&2
  failures=$((failures + 1))
fi

trailers="$(git log --format='%B' HEAD | grep -iE "^(Co-Authored-By|Co-authored-by|Generated-by|AI-generated|AI generated):.*($AI_NAMES)" || true)"
if [[ -n "$trailers" ]]; then
  printf 'AI-SIGNATURE: AI attribution in commit messages:\n%s\n' "$trailers" >&2
  failures=$((failures + 1))
fi

if (( failures > 0 )); then
  printf 'AI-SIGNATURE CHECK FAILED (%d finding group(s))\n' "$failures" >&2
  exit 1
fi

printf 'PASS: no AI attribution signatures in tracked content or HEAD history\n'
