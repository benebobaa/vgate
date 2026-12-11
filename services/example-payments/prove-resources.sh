#!/usr/bin/env bash
# Proves that `vgate resources` catches a regression no API test sees: a list endpoint that answers exactly the same JSON
# but now runs one statement per row (an N+1), and says which operation did it.
#
#   1. The patch in bugs/ is applied to the working tree, uncommitted, on top of a committed base (HEAD, or PROVE_BASE).
#   2. `vgate resources --service example-payments --base HEAD --rounds 3` runs the merge base's tests against both
#      sides, side by side in sealed environments (Postgres with pg_stat_statements, Kafka, the acquirer stub).
#   3. It must exit 1 with verdict "breach", and `reports/resources.json` must hold a blocking `queries` regression
#      for `GET /charges`. The patch is reverted and the environments are brought down on every path (trap).
#
#   1  n-plus-one-list: GET /charges re-reads each listed row with its own SELECT. The tests (every functional
#      assertion passes) list twenty seeded rows, so the head runs 21 statements where the base ran 1.
#
# Heavy: two sealed environments with Kafka at once (a few GB of Docker memory) and several minutes. Not part of CI.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVICE=example-payments
PATCH="$ROOT_DIR/services/$SERVICE/bugs/1-n-plus-one-list.patch"
REPORT="$ROOT_DIR/reports/resources.json"
APPLIED=""

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ -n "$APPLIED" ]; then
    (cd "$ROOT_DIR" && git apply -R "$APPLIED" >/dev/null 2>&1) || echo "WARNING: could not revert $APPLIED" >&2
    APPLIED=""
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

cd "$ROOT_DIR"
if ! git diff --quiet -- "services/$SERVICE/app"; then
  echo "refusing to run: services/$SERVICE/app has uncommitted changes" >&2
  exit 2
fi
git apply "$PATCH"
APPLIED="$PATCH"

rm -f "$REPORT"
set +e
pnpm --silent vgate resources --service "$SERVICE" --base "${PROVE_BASE:-HEAD}" --rounds 3 --attribution test
code=$?
set -e
[ "$code" -eq 1 ] || { echo "FAIL: expected exit 1 (breach), got $code" >&2; exit 1; }
[ -f "$REPORT" ] || { echo "FAIL: no $REPORT written by this run" >&2; exit 1; }

node --input-type=module -e "
import { readFileSync } from 'node:fs';
const report = JSON.parse(readFileSync(process.argv[1], 'utf8'));
const found = report.findings.find(
  (f) => f.signal === 'queries' && f.kind === 'regression' && f.severity === 'block' && f.operation === 'GET /charges',
);
if (report.verdict !== 'breach' || !found) {
  console.error('FAIL: verdict ' + report.verdict + '; findings: ' + JSON.stringify(report.findings, null, 1));
  process.exit(1);
}
console.log('PROVEN n-plus-one-list: ' + found.detail);
" "$REPORT"
