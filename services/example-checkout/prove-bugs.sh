#!/usr/bin/env bash
# Applies each seeded cross-service bug patch in turn, runs `vgate gate --journey example-checkout`, verifies the
# journey gate FAILS (catches the bug), tears down the journey environment, and reverts the patch.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUGS_DIR="$ROOT_DIR/services/example-checkout/bugs"
APPLIED_PATCH=""

cleanup() {
  if [ -n "$APPLIED_PATCH" ]; then
    (cd "$ROOT_DIR" && pnpm vgate down --journey example-checkout >/dev/null 2>&1 || true)
    (cd "$ROOT_DIR" && git apply -R "$APPLIED_PATCH" >/dev/null 2>&1 || true)
    APPLIED_PATCH=""
  fi
}
trap cleanup EXIT INT TERM

cd "$ROOT_DIR"

shopt -s nullglob
patches=("$BUGS_DIR"/*.patch)
if [ "${#patches[@]}" -eq 0 ]; then
  echo "No bug patches found in $BUGS_DIR" >&2
  exit 1
fi

failed=0
for patch in "${patches[@]}"; do
  name="$(basename "$patch")"
  echo "=== Proving seeded bug: $name ==="
  git apply "$patch"
  APPLIED_PATCH="$patch"

  if pnpm vgate up --journey example-checkout && pnpm vgate gate --journey example-checkout; then
    echo "UNCAUGHT BUG ($name): journey gate unexpectedly PASSED" >&2
    failed=1
  else
    echo "CAUGHT ($name): journey gate turned RED as expected"
  fi

  pnpm vgate down --journey example-checkout || true
  git apply -R "$patch"
  APPLIED_PATCH=""
done

if [ "$failed" -ne 0 ]; then
  echo "One or more seeded bugs were NOT caught by example-checkout." >&2
  exit 1
fi

echo "All ${#patches[@]} seeded cross-service bugs caught by example-checkout."
