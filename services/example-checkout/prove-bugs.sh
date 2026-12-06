#!/usr/bin/env bash
# Proves that the journey catches each seeded cross-service bug FOR THE EXPECTED REASON.
#
#   1. The clean journey runs first and must exit 0 (otherwise nothing below means anything).
#   2. For each patch in bugs/: apply it, run `vgate gate --journey example-checkout --json` (the gate starts and removes
#      its own sealed environment), and require ALL of:
#        - exit code 1 (never 3 "not ready", never any other code: a journey that did not run proves nothing),
#        - reports/verdict.json written by THIS run, with verdict == "fail",
#        - the patch's EXPECTED signal in that verdict (table below),
#        - no failing test outside the patch's expected set, and no failed typecheck/lint step.
#      Any other failure reason is "NOT PROVEN" and fails the script.
#   3. The patch is reverted and `vgate down --journey example-checkout` runs on every path (trap).
#
# Expected signals (a bug is proven when ANY one of its signals matches), as `kind:value`:
#   edge:<consumer>.<dependency>   wiring edge in state "breaking"        (verdict.wiring.edges)
#   topic:<topic>                  shared topic in state "breaking"       (verdict.wiring.topics)
#   test:<CHK-ID>                  journey test with that id failed       (verdict.tests.failures)
# `allowed` is the set of tests that may fail alongside (any other failing test is NOT PROVEN).
#
#   patch                                          signals                                           allowed tests
#   1-contract-drift-amount-units                  edge:orders.payments, test:CHK-PAID               CHK-PAID CHK-DECLINED CHK-RETRY CHK-TIMEOUT
#   2-event-field-renamed                          topic:payments.captured, test:CHK-PAID            CHK-PAID CHK-RETRY
#   3-lost-idempotency-key                         test:CHK-RETRY                                    CHK-RETRY
#   4-ledger-wrong-trigger                         test:CHK-PAID                                     CHK-PAID CHK-RETRY
#   5-timeout-mismatch-orphan-payment              test:CHK-TIMEOUT                                  CHK-TIMEOUT
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUGS_DIR="$ROOT_DIR/services/example-checkout/bugs"
JOURNEY=example-checkout
VERDICT="$ROOT_DIR/reports/verdict.json"
LOG_DIR="${PROVE_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/prove-bugs.XXXXXX")}"
APPLIED_PATCH=""
mkdir -p "$LOG_DIR"

# name|signals|allowed tests
TABLE=(
  "1-contract-drift-amount-units.patch|edge:orders.payments test:CHK-PAID|CHK-PAID CHK-DECLINED CHK-RETRY CHK-TIMEOUT"
  "2-event-field-renamed.patch|topic:payments.captured test:CHK-PAID|CHK-PAID CHK-RETRY"
  "3-lost-idempotency-key.patch|test:CHK-RETRY|CHK-RETRY"
  "4-ledger-wrong-trigger.patch|test:CHK-PAID|CHK-PAID CHK-RETRY"
  "5-timeout-mismatch-orphan-payment.patch|test:CHK-TIMEOUT|CHK-TIMEOUT"
)

vgate() { (cd "$ROOT_DIR" && pnpm --silent vgate "$@"); }

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [ -n "$APPLIED_PATCH" ]; then
    (cd "$ROOT_DIR" && git apply -R "$APPLIED_PATCH" >/dev/null 2>&1) || echo "WARNING: could not revert $APPLIED_PATCH" >&2
    APPLIED_PATCH=""
  fi
  vgate down --journey "$JOURNEY" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT INT TERM

cd "$ROOT_DIR"
command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }

# Runs the journey gate and sets GATE_EXIT; the verdict file is removed first so a stale one never stands in.
run_gate() {
  local log="$1"
  rm -f "$VERDICT"
  set +e
  vgate gate --journey "$JOURNEY" --json >"$log" 2>"$log.err"
  GATE_EXIT=$?
  set -e
}

summary_of() { jq -r '.summary // empty' "$1" 2>/dev/null || true; }

echo "=== Clean journey (must exit 0) ==="
run_gate "$LOG_DIR/clean.json"
echo "exit $GATE_EXIT: $(summary_of "$LOG_DIR/clean.json")"
if [ "$GATE_EXIT" -ne 0 ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "pass" ]; then
  echo "The clean journey does not pass (exit $GATE_EXIT): fix it before proving bugs. Logs: $LOG_DIR" >&2
  exit 1
fi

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
    failed=1
    continue
  fi
  rest="${row#*|}"
  signals="${rest%%|*}"
  allowed="${rest#*|}"

  echo "=== Proving seeded bug: $name ==="
  git apply --check "$patch"
  git apply "$patch"
  APPLIED_PATCH="$patch"

  run_gate "$LOG_DIR/${name%.patch}.json"
  summary="$(summary_of "$LOG_DIR/${name%.patch}.json")"
  echo "exit $GATE_EXIT: $summary"

  reason=""
  if [ "$GATE_EXIT" -ne 1 ]; then
    reason="exit code $GATE_EXIT, expected 1 (a journey that did not run, or was not ready, proves nothing)"
  elif [ ! -s "$VERDICT" ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "fail" ]; then
    reason="reports/verdict.json is missing or its verdict is not \"fail\""
  else
    bad_steps="$(jq -r '[.steps[] | select(.status == "fail" and (.name == "typecheck" or .name == "lint")) | .name] | join(",")' "$VERDICT")"
    failing="$(jq -r '[(.tests.failures // [])[] | ((.id // "") + " " + .title)] | join("\n")' "$VERDICT")"
    unexpected=""
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      ok=0
      for id in $allowed; do
        case "$line" in *"$id"*) ok=1 ;; esac
      done
      [ "$ok" -eq 1 ] || unexpected="$unexpected [$line]"
    done <<<"$failing"

    matched=""
    for signal in $signals; do
      kind="${signal%%:*}"
      value="${signal#*:}"
      case "$kind" in
        edge)
          consumer="${value%%.*}"
          dependency="${value#*.}"
          if jq -e --arg c "$consumer" --arg d "$dependency" \
            '[.wiring.edges[]? | select(.from == $c and .dependency == $d and .contract == "breaking")] | length > 0' "$VERDICT" >/dev/null; then
            matched="$matched wiring edge $value breaking"
          fi
          ;;
        topic)
          if jq -e --arg t "$value" '[.wiring.topics[]? | select(.topic == $t and .state == "breaking")] | length > 0' "$VERDICT" >/dev/null; then
            matched="$matched wiring topic $value breaking"
          fi
          ;;
        test)
          if jq -e --arg id "$value" '[(.tests.failures // [])[] | select(((.id // "") + " " + .title) | contains($id))] | length > 0' "$VERDICT" >/dev/null; then
            matched="$matched failing test $value"
          fi
          ;;
      esac
    done

    if [ -n "$bad_steps" ]; then
      reason="step(s) failed that this bug cannot explain: $bad_steps"
    elif [ -n "$unexpected" ]; then
      reason="unexpected failing test(s):$unexpected"
    elif [ -z "$matched" ]; then
      reason="the verdict failed, but none of the expected signals ($signals) is in it"
    else
      echo "CAUGHT ($name) for the expected reason:${matched}"
    fi
  fi

  if [ -n "$reason" ]; then
    echo "NOT PROVEN ($name): $reason" >&2
    failed=1
  fi

  git apply -R "$patch"
  APPLIED_PATCH=""
  vgate down --journey "$JOURNEY" >/dev/null 2>&1 || true
done

if [ "$failed" -ne 0 ]; then
  echo "One or more seeded bugs were NOT proven caught for the expected reason by $JOURNEY. Logs: $LOG_DIR" >&2
  exit 1
fi

echo "All ${#patches[@]} seeded cross-service bugs caught by $JOURNEY for their expected reasons."
