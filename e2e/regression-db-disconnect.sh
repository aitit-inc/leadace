#!/usr/bin/env bash
# Regression for a DB connection cut in the middle of a query. The driver once
# left that query open, so `withDb` waited forever to close the client: a chat
# turn or a job step hung with no error and no log line.
#
# A chat message is posted while psql holds its thread's row, and the backend
# that waits on the row is terminated. The request must answer with an error
# within a few seconds and store nothing. No model call: the message never
# lands, so no turn starts.
#
# Usage:
#   ./e2e/regression-db-disconnect.sh
#   SKIP_CLEANUP=1 ./e2e/regression-db-disconnect.sh
#
# Exit status:
#   0 — all assertions passed
#   1 — a setup or HTTP step failed
#   2 — at least one assertion mismatch

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API_URL="${API_URL:-http://localhost:8787}"
SKIP_CLEANUP="${SKIP_CLEANUP:-0}"

PASS=0
FAIL=0

step() { printf '\n=== %s ===\n' "$1" >&2; }
say()  { printf '  %s\n' "$1" >&2; }

assert_eq() {
  local label="$1" actual="$2" expected="$3"
  if [[ "$actual" == "$expected" ]]; then
    printf '  ok  %s\n' "$label"; PASS=$((PASS + 1))
  else
    printf '  FAIL %s\n       want: %s\n       got:  %s\n' "$label" "$expected" "$actual" >&2; FAIL=$((FAIL + 1))
  fi
}

command -v jq >/dev/null 2>&1 || { echo "need jq on PATH" >&2; exit 1; }
command -v psql >/dev/null 2>&1 || { echo "need psql on PATH" >&2; exit 1; }

DB_URL="$(grep -E '^DATABASE_URL' "$REPO_ROOT/backend/.dev.vars" | head -1 | sed -E 's/^DATABASE_URL[[:space:]]*=[[:space:]]*"?([^"]+)"?$/\1/')"
[[ -n "$DB_URL" ]] || { echo "no DATABASE_URL in backend/.dev.vars" >&2; exit 1; }
psql_q() { psql "$DB_URL" -qtAc "$1"; }

TOKEN="$("$REPO_ROOT/e2e/mint-jwt.sh")"
[[ -n "$TOKEN" ]] || { echo "failed to mint browser JWT" >&2; exit 1; }
api() { curl -sS -X "$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' ${3:+-d "$3"} "$API_URL$2"; }

PROJECT_ID=""
THREAD_ID=""
LOCKER="e2e-db-disconnect-$$"
unlock() { psql_q "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = '$LOCKER';" > /dev/null; }
STATUS_FILE="$(mktemp)"
cleanup_and_exit() {
  local rc=$?
  unlock
  rm -f "$STATUS_FILE"
  if [[ "$SKIP_CLEANUP" == "1" ]]; then
    echo "SKIP_CLEANUP=1 — leaving project_id=${PROJECT_ID:-<none>} as-is." >&2
    exit "$rc"
  fi
  echo "" >&2; echo "=== teardown ===" >&2
  [[ -n "$THREAD_ID" ]] && api DELETE "/api/chat/threads/$THREAD_ID" > /dev/null
  [[ -n "$PROJECT_ID" ]] && api DELETE "/api/projects/$PROJECT_ID" > /dev/null
  exit "$rc"
}
trap cleanup_and_exit EXIT

step "preflight"
HEALTH="$(curl -sS "$API_URL/health" || true)"
[[ "$(echo "$HEALTH" | jq -r .ok 2>/dev/null)" == "true" ]] || { echo "API not healthy: $HEALTH" >&2; exit 1; }
say "API healthy"

step "setup: a thread, and psql holding its row"
PROJECT_ID="$(api POST /api/projects "$(jq -nc --arg n "e2e-db-disconnect-$(date +%s)" '{name:$n}')" | jq -r '.id // ""')"
[[ -n "$PROJECT_ID" ]] || { echo "project create failed" >&2; exit 1; }
THREAD_ID="$(api POST /api/chat/threads "$(jq -nc --arg p "$PROJECT_ID" '{projectId:$p}')" | jq -r '.id // ""')"
[[ -n "$THREAD_ID" ]] || { echo "thread create failed" >&2; exit 1; }
PGAPPNAME="$LOCKER" psql "$DB_URL" -q -c "BEGIN" -c "SELECT 1 FROM chat_threads WHERE id = '$THREAD_ID' FOR UPDATE" -c "SELECT pg_sleep(40)" -c "ROLLBACK" > /dev/null 2>&1 &

waiting() { psql_q "SELECT pid FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND query ILIKE '%chat_threads%' LIMIT 1;"; }
held() { psql_q "SELECT count(*) FROM pg_stat_activity WHERE application_name = '$LOCKER' AND query = 'SELECT pg_sleep(40)';"; }
for _ in $(seq 1 20); do [[ "$(held)" == "1" ]] && break; sleep 0.25; done

step "the waiting backend is terminated: the request answers"
( curl -sS -m 15 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d '{"text":"hello"}' "$API_URL/api/chat/threads/$THREAD_ID/messages" > "$STATUS_FILE" 2>/dev/null ) &
REQUEST=$!
PID=""
for _ in $(seq 1 40); do PID="$(waiting)"; [[ -n "$PID" ]] && break; sleep 0.25; done
[[ -n "$PID" ]] || { echo "the request never waited on the thread's row" >&2; exit 1; }
assert_eq "backend terminated" "$(psql_q "SELECT pg_terminate_backend($PID);")" "t"
wait "$REQUEST"
assert_eq "POST message → 500 (000 = no answer in 15 s)" "$(cat "$STATUS_FILE")" "500"

unlock
assert_eq "nothing stored" "$(psql_q "SELECT count(*) FROM chat_messages WHERE thread_id = '$THREAD_ID';")" "0"

step "summary"
printf '  PASS=%d  FAIL=%d\n' "$PASS" "$FAIL"
[[ "$FAIL" -eq 0 ]] || exit 2
