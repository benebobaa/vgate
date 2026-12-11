#!/usr/bin/env bash
# Proves that the example-remit suite catches each seeded bug FOR THE EXPECTED REASON.
#
#   1. The clean service runs first: `vgate up`, then `vgate gate --service example-remit --json` must exit 0.
#   2. For each patch in bugs/: apply it, `vgate up` (rebuilds the app image: the build context changed), run the
#      gate, and require ALL of:
#        a. exit code 1 (never 3 "not ready", never any other code: a gate that did not run proves nothing),
#           and reports/verdict.json written by THIS run with verdict == "fail",
#        b. no failed step but `test` (a patch that breaks typecheck, lint, the contract or the selftest is a broken
#           patch, not a caught bug), except that bugs 4 and 6 may also fail `coverage` (a documented response that no
#           test sees any more: bug 4, every test that needs a SENT transfer fails, so `GET /transfers/{id}` 200 is
#           never seen; bug 6, the 422 of `POST /jobs/reconcile` is never seen, as its file is no longer refused),
#        c. no `sandbox.outbound` entry from the app: the sealed environment saw nothing leave it,
#        d. the `test` step's failure is backed by at least one JUnit failure (a failed test step with no failing
#           test, a crash before the tests ran, proves nothing),
#        e. the patch's EXPECTED signal in a failure of that very test, and its reason: `test:<ID>~<text>` needs the
#           failing test <ID> whose message (the first line of the failure, verdict.tests.failures[].message)
#           contains <text>, a text the deciding assertion writes itself,
#        f. no failing test outside the patch's allowed set.
#      A bug the TESTS cannot see by design but the logs must (bug 7) has the signal `logs:<detector>~<text>` instead:
#      every test passes (the `test` step and its JUnit files are clean, and a failing test is NOT PROVEN), and
#      verdict.logs must hold a finding of exactly that detector (no other) whose name contains <text>; (d) and (f)
#      then ask for the opposite: no failed test case.
#      Any other outcome is "NOT PROVEN" and fails the script.
#   3. The patch is reverted and `vgate down --service example-remit` runs on every path (trap), and when the loop is
#      over the service directory must be byte-identical to what it was before the first patch (a revert that went
#      wrong fails the script).
#
# What each patch changes, and why each allowed test fails with it (a test outside the set is NOT PROVEN):
#   1  amount-in-rupiah: field 4 of the 0200 carries rupiah, not sen.
#        TRF-ISO-AMOUNT and TRF-201 assert field 4 of the 0200; TRF-504-REVERSAL asserts field 4 of the 0420 in sen
#        (the 0420 is built from the 0200's fields, so it carries the same wrong value).
#   2  no-reversal: a debit that timed out is never reversed (status REVERSAL_PENDING without a 0420).
#        TRF-504-REVERSAL expects the 0420; TRF-504-REVERSAL-PENDING expects it sent exactly once; CLR-IN-REVERSED
#        builds its reversed transfer through the timeout path and asserts the stored status REVERSED.
#   3  fault-read-as-pass: the UnknownCustomer fault lets the transfer continue.
#        TRF-422-FAULT alone: it asserts 422, no 0200 and nothing on CLEARING.OUT.
#   4  pacs008-missing-creditor: the pacs.008 has no <Cdtr>.
#        The mq fixture checks every message the service puts on CLEARING.OUT against pacs008.xsd when a test takes it
#        off the queue (`mq.expect`), so every test that makes a transfer reach SENT fails: MQ_DEPENDENT below, which
#        is the set of tests that go through `sentTransfer` or a successful POST /transfers. (The fixture's `close()`
#        also checks leftovers, but it runs in a worker-scoped fixture: its error is not a test failure and decides
#        nothing here.) The coverage step fails too, as (b) says.
#   5  trailer-total-all-amounts: the settlement trailer total sums every status, not only the settled ones.
#        JOB-SETTLE-200 settles one transfer and rejects another of the same value date; the settlement file's own
#        format refuses a trailer whose total is not the sum of its details.
#   6  recon-wrong-column: the reconcile job reads the fee column as the amount.
#        JOB-RECON-200 and JOB-RECON-MISMATCH compare amounts; JOB-RECON-422 drops a row of amount 0.00, which the job
#        no longer sees (it reads the fee beside it), so the file is no longer refused: 200 instead of 422, and the
#        coverage step then misses the 422 (as (b) says).
#   7  debug-logs-full-card: a debug line logs the full account number of the debit (a 16-digit Luhn-valid number,
#        which the fixtures make on purpose: support/fixtures.ts `account`).
#        No test asserts on it and every test passes: the gate's log check (docs/logs.md) finds the card number in the
#        app container's output and fails the verdict. Needs no allowed test and no extra step.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVICE_DIR="$ROOT_DIR/services/example-remit"
BUGS_DIR="$SERVICE_DIR/bugs"
SERVICE=example-remit
VERDICT="$ROOT_DIR/reports/verdict.json"
LOG_DIR="${PROVE_LOG_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/prove-bugs.XXXXXX")}"
APPLIED_PATCH=""
mkdir -p "$LOG_DIR"

MQ_DEPENDENT="TRF-201 TRF-ISO-AMOUNT TRF-LOG-AUDIT GET-200 CLR-IN-ACSC CLR-IN-RJCT CLR-IN-RJCT-NOREASON CLR-IN-UNKNOWN CLR-IN-FINAL CLR-IN-REVERSED CLR-IN-DOWNTIME JOB-SETTLE-200 JOB-SETTLE-MANY JOB-SETTLE-RERUN JOB-RECON-200 JOB-RECON-MISMATCH JOB-RECON-422"

# name|signals (separated by ;) as test:<ID>~<text>|allowed tests|steps besides `test` that may fail
TABLE=(
  "1-amount-in-rupiah.patch|test:TRF-ISO-AMOUNT~field 4 of the 0200;test:TRF-201~field 4 of the 0200|TRF-ISO-AMOUNT TRF-201 TRF-504-REVERSAL|"
  "2-no-reversal.patch|test:TRF-504-REVERSAL~the 0420 reversal|TRF-504-REVERSAL TRF-504-REVERSAL-PENDING CLR-IN-REVERSED|"
  "3-fault-read-as-pass.patch|test:TRF-422-FAULT~must stop the transfer with a 422|TRF-422-FAULT|"
  "4-pacs008-missing-creditor.patch|test:TRF-201~breaks its schema|$MQ_DEPENDENT|coverage"
  "5-trailer-total-all-amounts.patch|test:JOB-SETTLE-200~but the sum of detail.amount|JOB-SETTLE-200|"
  "6-recon-wrong-column.patch|test:JOB-RECON-200~amount_mismatch|JOB-RECON-200 JOB-RECON-MISMATCH JOB-RECON-422|coverage"
  "7-debug-logs-full-card.patch|logs:pan~card number||"
)

# name|result|detail, for the final table
RESULTS=()

vgate() { (cd "$ROOT_DIR" && pnpm --silent vgate "$@"); }

# A patch changes only the service, so each patched gate skips `selftest` (vgate's own framework tests, about 70 s per
# run, which no service patch can change); the clean run above runs every step. Every other step still runs and must
# pass unless the table allows it.
PATCH_STEPS="${PROVE_PATCH_STEPS:-typecheck,lint,test,contract,coverage}"

# A digest of every file of the service the proof could touch (what a patch changes or a revert must restore).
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

# Starts the sealed environment (a fresh one, with the app rebuilt) and runs the gate; sets GATE_EXIT. The verdict
# file is removed first so a stale one never stands in. A start that fails is a gate that did not run (exit 3).
# With a second argument, only those steps run (see PATCH_STEPS).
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

# The number of failed test cases in the JUnit files this run's verdict names. Playwright writes an assertion that
# failed as <failure> and an error a test threw (a schema or format refusal from a fixture) as <error>: both count.
junit_failures() {
  local total=0 file count
  while IFS= read -r file; do
    [ -f "$ROOT_DIR/$file" ] || continue
    count="$(grep -a -o -E '<(failure|error) ' "$ROOT_DIR/$file" | wc -l || true)"
    total=$((total + count))
  done < <(jq -r '.evidence.junit[]?' "$VERDICT" 2>/dev/null)
  echo "$total"
}

echo "=== Clean service (must exit 0) ==="
run_gate "$LOG_DIR/clean.json"
echo "exit $GATE_EXIT: $(summary_of "$LOG_DIR/clean.json")"
if [ "$GATE_EXIT" -ne 0 ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "pass" ]; then
  echo "The clean service does not pass (exit $GATE_EXIT): fix it before proving bugs. Logs: $LOG_DIR" >&2
  exit 1
fi
# The log check really ran on the clean service: a capture was judged (not "not measured") and held nothing.
if ! jq -e '.logs.declared == true and (.logs.unmeasured == null) and .logs.captured > 0 and .logs.findings.total == 0' "$VERDICT" >/dev/null; then
  echo "The clean service's logs were not judged clean ($(jq -c '.logs // "no logs facts"' "$VERDICT")): fix it before proving bugs. Logs: $LOG_DIR" >&2
  exit 1
fi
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
  IFS='|' read -r _ signals allowed extra_steps <<<"$row"
  # A signal that is only about the logs: the tests are expected to pass.
  logs_only=1
  IFS=';' read -r -a kinds <<<"$signals"
  for signal in "${kinds[@]}"; do [ "${signal%%:*}" = logs ] || logs_only=0; done

  echo "=== Proving seeded bug: $name ==="
  git apply --check "$patch"
  git apply "$patch"
  APPLIED_PATCH="$patch"

  run_gate "$LOG_DIR/${name%.patch}.json" "$PATCH_STEPS"
  summary="$(summary_of "$LOG_DIR/${name%.patch}.json")"
  echo "exit $GATE_EXIT: $summary"

  reason=""
  matched=""
  if [ "$GATE_EXIT" -ne 1 ]; then
    reason="exit code $GATE_EXIT, expected 1 (a gate that did not run, or was not ready, proves nothing)"
  elif [ ! -s "$VERDICT" ] || [ "$(jq -r .verdict "$VERDICT" 2>/dev/null)" != "fail" ]; then
    reason="reports/verdict.json is missing or its verdict is not \"fail\""
  else
    # b. the failing steps, minus `test` (and the one this bug may also fail), must be none.
    bad_steps=""
    for step in $(jq -r '[.steps[] | select(.status == "fail") | .name] | .[]' "$VERDICT"); do
      [ "$step" = "test" ] && continue
      ok=0
      for allowed_step in $extra_steps; do [ "$step" = "$allowed_step" ] && ok=1; done
      [ "$ok" -eq 1 ] || bad_steps="$bad_steps $step"
    done
    # c. nothing left the sealed environment from the app.
    from_app="$(jq -r '[.sandbox.outbound[]? | select(.from == "app") | .host] | join(",")' "$VERDICT")"
    # d. the failed test step is backed by failing test cases.
    test_step="$(jq -r '[.steps[] | select(.name == "test") | .status] | first // "missing"' "$VERDICT")"
    junit="$(junit_failures)"
    ids="$(jq -r '[(.tests.failures // [])[] | (.id // "")] | .[]' "$VERDICT")"
    # f. every failing test is one this bug may fail.
    unexpected=""
    for id in $ids; do
      ok=0
      for allowed_id in $allowed; do [ "$id" = "$allowed_id" ] && ok=1; done
      [ "$ok" -eq 1 ] || unexpected="$unexpected $id"
    done
    # A failure with no test id (a crash outside any test) is never one a bug may explain.
    nameless="$(jq -r '[(.tests.failures // [])[] | select((.id // "") == "") | .title] | join(" / ")' "$VERDICT")"
    [ -z "$nameless" ] || unexpected="$unexpected [$nameless]"

    # e. the signal: the failing test and its reason, or the log finding.
    IFS=';' read -r -a wanted <<<"$signals"
    for signal in "${wanted[@]}"; do
      kind="${signal%%:*}"
      value="${signal#*:}"
      if [ "$kind" = logs ]; then
        detector="${value%%~*}"
        text="${value#*~}"
        # Findings of exactly this detector, one whose name has the text, and nothing about the log contract.
        if jq -e --arg d "$detector" --arg text "$text" \
          '(.logs.findings.byDetector // {} | keys) == [$d] and ([(.logs.first // [])[] | select(.detector == $d and ((.name // "") | contains($text)))] | length > 0)' \
          "$VERDICT" >/dev/null; then
          matched="$matched log finding $detector: \"$text\" ($(jq -r '.logs.findings.total' "$VERDICT") on the app's output)"
        fi
        continue
      fi
      [ "$kind" = test ] || continue
      id="${value%%~*}"
      text="${value#*~}"
      if jq -e --arg id "$id" --arg text "$text" \
        '[(.tests.failures // [])[] | select((.id // "") == $id and ((.message // "") | contains($text)))] | length > 0' "$VERDICT" >/dev/null; then
        matched="$matched failing test $id: \"$text\""
      fi
    done

    if [ -n "$bad_steps" ]; then
      reason="step(s) failed that this bug cannot explain:$bad_steps"
    elif [ -n "$from_app" ]; then
      reason="the app tried to reach outside the sealed environment: $from_app"
    elif [ "$logs_only" -eq 1 ] && { [ "$test_step" != "pass" ] || [ "$junit" -ne 0 ] || [ -n "$ids" ]; }; then
      reason="a bug only the logs may see failed a test (test step \"$test_step\", $junit failed test case(s)): the logs are not the reason alone"
    elif [ "$logs_only" -eq 0 ] && { [ "$test_step" != "fail" ] || [ "$junit" -lt 1 ]; }; then
      reason="the test step is \"$test_step\" with $junit failed test case(s) in the JUnit files: a failure no test explains"
    elif [ -n "${unexpected# }" ]; then
      reason="unexpected failing test(s):$unexpected"
    elif [ -z "$matched" ]; then
      reason="the verdict failed, but none of the expected signals ($signals) is in it"
    else
      echo "CAUGHT ($name) for the expected reason:${matched}"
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

# The service must be what it was: every patch reverted, nothing else touched.
AFTER="$(service_digest)"
if [ "$BEFORE" != "$AFTER" ]; then
  echo "NOT PROVEN: services/example-remit is not byte-identical to what it was before the first patch (a revert went wrong)" >&2
  RESULTS+=("(service directory)|NOT PROVEN|not byte-identical after the loop")
  failed=1
fi
if ! git diff --quiet -- "$SERVICE_DIR/app"; then
  if git ls-files --error-unmatch "$SERVICE_DIR/app/server.ts" >/dev/null 2>&1; then
    echo "NOT PROVEN: git sees a change in services/example-remit/app after the proof" >&2
    failed=1
  fi
fi

echo
echo "=== Result ==="
printf '%-34s %-12s %s\n' "patch" "result" "caught by"
for entry in "${RESULTS[@]}"; do
  IFS='|' read -r entry_name entry_result entry_detail <<<"$entry"
  printf '%-34s %-12s %s\n' "$entry_name" "$entry_result" "$entry_detail"
done

if [ "$failed" -ne 0 ]; then
  echo "One or more seeded bugs were NOT proven caught for the expected reason by $SERVICE. Logs: $LOG_DIR" >&2
  exit 1
fi

echo "All ${#patches[@]} seeded bugs caught by $SERVICE for their expected reasons."
