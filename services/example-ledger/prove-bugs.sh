#!/usr/bin/env bash
# Proves that example-ledger's data invariants catch a bug that every API test misses.
#
#   1. The clean service runs first: `vgate up`, then `vgate gate --service example-ledger --json` must exit 0 (its
#      JUnit then holds the four `[INV] ...` cases as passing tests).
#   2. For each patch in bugs/: apply it, `vgate up` (rebuilds the app image), run the gate (without `selftest`, which
#      no service patch can change) and require ALL of:
#        a. exit code 1 and a reports/verdict.json written by THIS run with verdict "fail",
#        b. no failed step but `test` (a patch that breaks typecheck, lint, the contract or coverage is a broken
#           patch, not a caught bug),
#        c. no `sandbox.outbound` entry from the app,
#        d. the `test` step's failure is backed by at least one failing JUnit case,
#        e. every failing test is an invariant (id INV: `[INV] <ID> <rule>`): no API test fails, so the bug is caught
#           ONLY by the invariants,
#        f. the patch's expected signal: `inv:<INVARIANT-ID>` is named in a failure message of an `[INV]` case.
#   3. The patch is reverted and `vgate down` runs on every path (trap); the service directory must be byte-identical
#      to what it was before the first patch.
#
#   1  float-credit: the credit side of an entry is recomputed through `Math.floor((amount / 1.01) * 1.01)`, which is
#      one short for some amounts (99000 among them). The tests assert the booked amounts of 125000 and 50000 only and
#      count the rows of the 99000 charge, so they stay green; LEDGER-BALANCED and LEDGER-MATCHES-PAYMENT do not.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVICE_DIR="$ROOT_DIR/services/example-ledger"
BUGS_DIR="$SERVICE_DIR/bugs"
SERVICE=example-ledger
VERDICT="$ROOT_DIR/reports/verdict.json"
LOG_DIR="${PROVE_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/prove-ledger.XXXXXX")}"
APPLIED_PATCH=""
mkdir -p "$LOG_DIR"

# name|signals, separated by ;, as inv:<ID>. A patch is proven only when EVERY signal is in the verdict (that invariant
# failed as a violation, as the test case `INV:<ID>`) and NO other test failed.
TABLE=(
  "1-float-credit.patch|inv:LEDGER-BALANCED;inv:LEDGER-MATCHES-PAYMENT"
)
RESULTS=()

vgate() { (cd "$ROOT_DIR" && pnpm --silent vgate "$@"); }
PATCH_STEPS="${PROVE_PATCH_STEPS:-typecheck,lint,test,contract,coverage}"
# The clean run covers every step by default; PROVE_CLEAN_STEPS narrows it (a loaded machine: skip `selftest`).
CLEAN_STEPS="${PROVE_CLEAN_STEPS:-}"

service_digest() {
  (cd "$SERVICE_DIR" && find . -type f -not -path '*/node_modules/*' -not -path './generated/*' -print0 | sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -d' ' -f1)
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ -n "$APPLIED_PATCH" ]; then
    (cd "$ROOT_DIR" && git apply -R "$APPLIED_PATCH" >/dev/null 2>&1) || echo "WARNING: could not revert $APPLIED_PATCH" >&2
    APPLIED_PATCH=""
  fi
  vgate down --service "$SERVICE" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT INT TERM

cd "$ROOT_DIR"
command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }
BEFORE="$(service_digest)"

run_gate() {
  local log="$1" steps="${2:-}"
  rm -f "$VERDICT"
  set +e
  if ! vgate up --service "$SERVICE" >"$log.up" 2>&1; then
    GATE_EXIT=3
  else
    vgate gate --service "$SERVICE" ${steps:+--steps "$steps"} --json >"$log" 2>"$log.err"
    GATE_EXIT=$?
  fi
  set -e
}

summary_of() { jq -r '.summary // empty' "$1" 2>/dev/null || true; }

echo "=== Clean service (must exit 0) ==="
run_gate "$LOG_DIR/clean.json" "$CLEAN_STEPS"
echo "exit $GATE_EXIT: $(summary_of "$LOG_DIR/clean.json")"
if [ "$GATE_EXIT" -ne 0 ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "pass" ]; then
  echo "The clean service does not pass (exit $GATE_EXIT): fix it before proving bugs. Logs: $LOG_DIR" >&2
  exit 1
fi
# The invariants must have been judged as tests in the clean run: a gate that never evaluated them proves nothing.
inv_cases="$(grep -a -c 'name="\[INV\] ' "$ROOT_DIR/reports/junit/invariants.xml" 2>/dev/null || true)"
if [ "${inv_cases:-0}" -lt 2 ]; then
  echo "The clean run's JUnit holds ${inv_cases:-0} [INV] cases: the invariants were not evaluated. Logs: $LOG_DIR" >&2
  exit 1
fi
echo "clean run: $inv_cases invariants evaluated and held"
vgate down --service "$SERVICE" >/dev/null 2>&1 || true

shopt -s nullglob
patches=("$BUGS_DIR"/*.patch)
if [ "${#patches[@]}" -eq 0 ]; then
  echo "No bug patches found in $BUGS_DIR" >&2
  exit 1
fi

failed=0
for patch in "${patches[@]}"; do
  name="$(basename "$patch")"
  row=""
  for candidate in "${TABLE[@]}"; do
    if [ "${candidate%%|*}" = "$name" ]; then row="$candidate"; fi
  done
  if [ -z "$row" ]; then
    echo "=== $name: NOT PROVEN (no expected signal declared for this patch in prove-bugs.sh)" >&2
    RESULTS+=("$name|NOT PROVEN|no expected signal declared")
    failed=1
    continue
  fi
  IFS='|' read -r _ signals <<<"$row"

  echo "=== Proving seeded bug: $name ==="
  git apply --check "$patch"
  git apply "$patch"
  APPLIED_PATCH="$patch"

  run_gate "$LOG_DIR/${name%.patch}.json" "$PATCH_STEPS"
  echo "exit $GATE_EXIT: $(summary_of "$LOG_DIR/${name%.patch}.json")"

  reason=""
  matched=""
  if [ "$GATE_EXIT" -ne 1 ]; then
    reason="exit code $GATE_EXIT, expected 1"
  elif [ ! -s "$VERDICT" ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "fail" ]; then
    reason="reports/verdict.json is missing or its verdict is not \"fail\""
  else
    bad_steps="$(jq -r '[.steps[] | select(.status == "fail") | .name | select(. != "test")] | join(" ")' "$VERDICT")"
    from_app="$(jq -r '[.sandbox.outbound[]? | select(.from == "app") | .host] | join(",")' "$VERDICT")"
    test_step="$(jq -r '[.steps[] | select(.name == "test") | .status] | first // "missing"' "$VERDICT")"
    failing="$(jq -r '[(.tests.failures // [])[]] | length' "$VERDICT")"
    IFS=';' read -r -a wanted <<<"$signals"
    allowed=""
    missing=""
    for signal in "${wanted[@]}"; do
      [ "${signal%%:*}" = inv ] || continue
      want="${signal#*:}"
      allowed="$allowed INV:$want"
      if jq -e --arg want "$want" \
        '[(.tests.failures // [])[] | select((.id // "") == ("INV:" + $want) and ((.message // "") | startswith($want + " violated")))] | length > 0' "$VERDICT" >/dev/null; then
        matched="$matched invariant $want violated"
      else
        missing="$missing $want"
      fi
    done
    unexpected=""
    for id in $(jq -r '[(.tests.failures // [])[] | (.id // "")] | .[]' "$VERDICT"); do
      ok=0
      for allowed_id in $allowed; do [ "$id" = "$allowed_id" ] && ok=1; done
      [ "$ok" -eq 1 ] || unexpected="$unexpected ${id:-<none>}"
    done
    if [ -n "$bad_steps" ]; then
      reason="step(s) failed that this bug cannot explain: $bad_steps"
    elif [ -n "$from_app" ]; then
      reason="the app tried to reach outside the sealed environment: $from_app"
    elif [ "$test_step" != "fail" ] || [ "$failing" -lt 1 ]; then
      reason="the test step is \"$test_step\" with $failing failing test case(s): a failure no test explains"
    elif [ -n "${unexpected# }" ]; then
      reason="failing test(s) that this bug does not explain:$unexpected"
    elif [ -n "${missing# }" ]; then
      reason="the verdict failed, but these expected invariants were not reported violated:$missing (every signal of the patch is required)"
    elif [ -z "$matched" ]; then
      reason="no expected signal ($signals) was checked"
    else
      echo "CAUGHT ($name) by the invariants alone:${matched}"
    fi
  fi

  if [ -n "$reason" ]; then
    echo "NOT PROVEN ($name): $reason" >&2
    RESULTS+=("$name|NOT PROVEN|$reason")
    failed=1
  else
    RESULTS+=("$name|PROVEN|${matched# }")
  fi

  git apply -R "$patch"
  APPLIED_PATCH=""
  vgate down --service "$SERVICE" >/dev/null 2>&1 || true
done

AFTER="$(service_digest)"
if [ "$BEFORE" != "$AFTER" ]; then
  echo "NOT PROVEN: services/example-ledger is not byte-identical to what it was before the first patch" >&2
  RESULTS+=("(service directory)|NOT PROVEN|not byte-identical after the loop")
  failed=1
fi

echo
echo "=== Result ==="
printf '%-26s %-12s %s\n' "patch" "result" "caught by"
for entry in "${RESULTS[@]}"; do
  IFS='|' read -r n r d <<<"$entry"
  printf '%-26s %-12s %s\n' "$n" "$r" "$d"
done
if [ "$failed" -ne 0 ]; then
  echo "A seeded bug was NOT proven caught by the invariants of $SERVICE. Logs: $LOG_DIR" >&2
  exit 1
fi
echo "All ${#patches[@]} seeded bugs caught by the invariants of $SERVICE."
