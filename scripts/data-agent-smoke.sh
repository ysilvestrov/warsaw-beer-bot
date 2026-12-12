#!/usr/bin/env bash
# Host smoke test for wbb-data-agent, run by a human AFTER deploy/install-data-agent.sh.
#
# Run from the operator's checkout, as the operator (it calls sudo itself, per step):
#
#   bash scripts/data-agent-smoke.sh [--with-search [--with-hydrate]] [--issue <n>] [--adjudicate]
#
# One line per check: `ok   <name>` or `FAIL <name>: <reason>`; an optional check not asked for prints
# `skip <name> (<how to enable>)`, which is neither ok nor FAIL. Exit 0 only when no check failed; a
# failing check never stops the ones after it.
#
# Right after a restart of the unit it asks /healthz up to 21 times, a second apart, before the checks
# that need the port (a just-restarted service listens about a second later).
#
# What it never does: start, stop or restart any unit, start a second instance of the service, write
# to the bot's database (read-only checks only; the write checks are `test -w`, not writes), print the
# token (it is read from the env file via `sudo -u wbb-data-agent` into a variable and reaches the
# CLI through the environment, never through a command line), or delete anything: its temporary
# files stay in the mktemp directory it names at the end.
#
# Spending: a plain run spends NOTHING. --with-search runs one `search` (one search slot from today's
# budget) and checks the budget moved by exactly 1; --with-hydrate (needs --with-search) hydrates the
# bid it found (one more slot). --issue <n> adds `closeout` and an empty-page `adjudicate` (spends
# nothing, which it checks), whose `applyWritable` is the only check made from inside the unit's own
# mount namespace that `apply` could write bot.db, and `decide` of a decision that does not exist
# (`1970-01-01-pin-1`: two unauthenticated GitHub requests of the host's 60 per hour, no Untappd, no
# write), whose `decision_not_merged` proves the service reaches GitHub from inside the unit. Only --adjudicate (needs --issue) runs a real `adjudicate` page: it spends budget and
# leaves a verdict file that a human must then apply or discard.
#
# WBB_HOST_ROOT is for tests only: every host file path is taken under it.
set -euo pipefail

usage() {
  echo "usage: bash scripts/data-agent-smoke.sh [--with-search [--with-hydrate]] [--issue <n>] [--adjudicate]" >&2
  echo "  --with-search: one search (spends one search slot); --with-hydrate needs it (one more slot)" >&2
  echo "  --adjudicate needs --issue: it runs one real adjudicate page (spends budget, leaves a verdict file)" >&2
  exit 2
}

ISSUE=""
WITH_SEARCH=0
WITH_HYDRATE=0
ADJUDICATE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --issue)
      [ "$#" -ge 2 ] || usage
      case "$2" in '' | *[!0-9]* | 0*) usage ;; esac
      ISSUE=$2
      shift 2
      ;;
    --with-search) WITH_SEARCH=1; shift ;;
    --with-hydrate) WITH_HYDRATE=1; shift ;;
    --adjudicate) ADJUDICATE=1; shift ;;
    *) usage ;;
  esac
done
if [ "$ADJUDICATE" -eq 1 ] && [ -z "$ISSUE" ]; then usage; fi
if [ "$WITH_HYDRATE" -eq 1 ] && [ "$WITH_SEARCH" -eq 0 ]; then usage; fi

cd "$(dirname "$0")/.."

R="${WBB_HOST_ROOT:-}"
UNIT=wbb-data-agent
SVC_USER=wbb-data-agent
ENV_FILE=/etc/wbb-data-agent/data-agent.env
STATE_DIR=/var/lib/wbb-data-agent
BUDGET_FILE=$STATE_DIR/search-budget.json
BOT_DB=/var/lib/warsaw-beer-bot/bot.db

# Whether stdin is a terminal (sudo can then ask for a password there). Tests stub it: under
# WBB_HOST_ROOT a file `.stdin-tty` in the root means "yes".
stdin_is_terminal() {
  if [ -n "$R" ]; then [ -e "$R/.stdin-tty" ]; else [ -t 0 ]; fi
}

# Every check below runs commands through `sudo -u $SVC_USER`. Without a password-less sudo and without a
# terminal to type one in, they would all fail as if the service were down: say what is missing instead.
if ! id "$SVC_USER" > /dev/null 2>&1; then
  echo "cannot run: user $SVC_USER does not exist — run deploy/install-data-agent.sh first" >&2
  exit 2
fi
if ! sudo -n -u "$SVC_USER" true 2> /dev/null && ! stdin_is_terminal; then
  echo "cannot run: this script needs sudo -u $SVC_USER, and sudo wants a password — run it in a terminal" >&2
  exit 2
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/wbb-data-agent-smoke.XXXXXX")
FAILED=0
REASON=""

# Runs one check function; it returns non-zero with REASON set to fail.
check() {
  local name=$1
  REASON=""
  if "$2"; then
    printf 'ok   %s\n' "$name"
  else
    printf 'FAIL %s: %s\n' "$name" "${REASON:-failed}"
    FAILED=$((FAILED + 1))
  fi
}

skip() { printf 'skip %s (%s)\n' "$1" "$2"; }

as_service() { sudo -u "$SVC_USER" "$@"; }

# The data-agent CLI against the PUBLIC URL (the client sends the token to that origin only).
# stdout -> $WORK/<name>.out, stderr -> $WORK/<name>.err; the exit code is returned.
cli() {
  local name=$1
  shift
  DATA_AGENT_URL="$PUBLIC_URL" DATA_AGENT_TOKEN="$TOKEN" \
    npm run -s data-agent -- "$@" > "$WORK/$name.out" 2> "$WORK/$name.err"
}

# A field of the JSON document on stdin by a dotted path (`counts.replayed`, `results.0.bid`);
# a missing field or null prints nothing. Fails when stdin is not JSON.
json_field() {
  node -e '
    let v = JSON.parse(require("fs").readFileSync(0, "utf8"));
    for (const k of process.argv[1].split(".")) v = v === null || v === undefined ? undefined : v[k];
    process.stdout.write(v === null || v === undefined ? "" : String(v));' "$1"
}

# A top-level field of the JSON document on stdin as JSON text (`true`, `"true"`, `null`); a missing
# field prints nothing. Unlike json_field it keeps the type: the boolean and the string differ.
json_literal() {
  node -e '
    const v = JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]];
    process.stdout.write(v === undefined ? "" : JSON.stringify(v));' "$1"
}

# The skill ids of an agent card on stdin, sorted and comma-joined.
card_skills() {
  node -e '
    const card = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(card.skills.map((s) => s.id).sort().join(","));'
}

http_code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$@" 2>/dev/null || true; }

# The budget file as the service user sees it ("" when it does not exist yet). Fails when it could not be checked.
budget_text() {
  if as_service test -e "$R$BUDGET_FILE"; then
    as_service cat "$R$BUDGET_FILE"
    return
  fi
  # `test -e` failing means "absent" only when the directory itself was reached: a denied sudo or a
  # directory the service user cannot traverse is "could not check", never an empty read.
  as_service test -d "$R$STATE_DIR" && as_service test -x "$R$STATE_DIR"
}

# Today's (UTC) used.search from budget text ($1; "" = no file yet, which counts 0) into COUNT. Returns 1
# unless the value read is a plain decimal: it is checked before any arithmetic, never evaluated.
budget_count() {
  local out raw today
  COUNT=""
  if [ -z "$1" ]; then COUNT=0; return 0; fi
  out=$(printf '%s' "$1" | node -e '
    const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const today = s !== null && s.day === new Date().toISOString().slice(0, 10) ? 1 : 0;
    process.stdout.write(String(JSON.stringify(s?.used?.search)) + "\n" + today);' 2>/dev/null) || return 1
  raw=${out%%$'\n'*}
  today=${out#*$'\n'}
  case "$raw" in '' | *[!0-9]*) return 1 ;; esac
  if [ "$today" = 1 ]; then COUNT=$raw; else COUNT=0; fi
}

ENV_TEXT=""
PORT=3100
PUBLIC_URL=""
TOKEN=""
PUBLIC_URL_FOUND=0
COUNT=""
SNAPSHOT=""
FIRST_BID=""
EMPTY_PAGE=""

# BEGIN env_lookup — byte-identical in deploy/install-data-agent.sh and scripts/data-agent-smoke.sh
# (scripts/data-agent-smoke.test.ts compares the two copies; neither script sources the other).
# Looks KEY ($1) up in ENV_TEXT, the text of an EnvironmentFile: ENV_FOUND=1 and ENV_VALUE=<value>, or
# ENV_FOUND=0 and ENV_VALUE="" when no line assigns KEY (absent is not empty). Skips blank lines and
# `#` comments; strips a trailing CR, surrounding whitespace and one pair of matching surrounding
# quotes (no `export ` prefix: systemd's EnvironmentFile does not accept it, so `export KEY=…` is not KEY); the last assignment wins. Builtins only, and the text arrives
# through a pipe from a forked printf: a value (the token) never reaches a command line or a file.
env_lookup() {
  local key=$1 line name value
  ENV_FOUND=0
  ENV_VALUE=""
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    case "$line" in '' | '#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    name=${line%%=*}
    name=${name%"${name##*[![:space:]]}"}
    if [ "$name" != "$key" ]; then continue; fi
    value=${line#*=}
    value=${value#"${value%%[![:space:]]*}"}
    case "$value" in
      \"*\" | \'*\') value=${value:1:${#value}-2} ;;
    esac
    ENV_FOUND=1
    ENV_VALUE=$value
  done < <(printf '%s\n' "$ENV_TEXT")
}
# END env_lookup

check_unit_active() {
  systemctl is-active --quiet "$UNIT" && return 0
  REASON="$UNIT is not active — see: systemctl status $UNIT (a start skipped on ConditionPathExists=/opt/warsaw-beer-bot/dist/data-agent/index.js means the code is not deployed; \"start-limit-hit\" means it crashed 5 times in 300 s) and journalctl -u $UNIT -n 50"
  return 1
}

check_single_instance() {
  local n
  n=$(pgrep -fc 'data-agent/index\.[jt]s' || true)
  [ "$n" = 1 ] && return 0
  REASON="expected exactly 1 data-agent process, found ${n:-0} — the budget is correct only with one instance on $STATE_DIR"
  return 1
}

check_env_file() {
  if ! ENV_TEXT=$(as_service cat "$R$ENV_FILE" 2>/dev/null); then
    REASON="sudo -u $SVC_USER cannot read $ENV_FILE (it must be owned by $SVC_USER, mode 600)"
    return 1
  fi
  env_lookup DATA_AGENT_PORT
  if [ "$ENV_FOUND" = 1 ]; then PORT=$ENV_VALUE; fi
  case "$PORT" in
    '' | *[!0-9]*) REASON="DATA_AGENT_PORT in $ENV_FILE is not a port number"; PORT=3100; return 1 ;;
  esac
  env_lookup DATA_AGENT_PUBLIC_URL
  PUBLIC_URL_FOUND=$ENV_FOUND
  PUBLIC_URL=$ENV_VALUE
  env_lookup DATABASE_PATH
  if [ "$ENV_FOUND" = 1 ] && [ -n "$ENV_VALUE" ]; then BOT_DB=$ENV_VALUE; fi
  env_lookup DATA_AGENT_STATE_DIR
  if [ "$ENV_FOUND" = 1 ] && [ -n "$ENV_VALUE" ]; then STATE_DIR=$ENV_VALUE; BUDGET_FILE=$STATE_DIR/search-budget.json; fi
  env_lookup DATA_AGENT_TOKEN
  TOKEN=$ENV_VALUE
  if [ "$ENV_FOUND" = 0 ]; then REASON="DATA_AGENT_TOKEN is absent from $ENV_FILE"; return 1; fi
  if [ -z "$TOKEN" ]; then REASON="DATA_AGENT_TOKEN is empty in $ENV_FILE"; return 1; fi
  return 0
}

# How long check_healthz waits for the service to answer: deploy.sh and install-data-agent.sh restart
# the unit, and the process listens about a second later. Run right after either, the first HTTP
# checks met a closed port and failed though nothing was wrong (measured 2026-12-05: 4 FAILs, gone on
# the next run). Every later check runs after this one, so the wait is taken once.
# The bound is a number of attempts, each capped at 1 s (the later --max-time overrides http_code's
# 10 s), with a 1 s sleep between them: at most 21 s of requests plus 20 s of sleeps, also against a
# port that accepts the connection and never answers.
HEALTHZ_RETRIES=20

check_healthz() {
  local code tried=0
  while :; do
    code=$(http_code --max-time 1 "http://127.0.0.1:$PORT/healthz")
    [ "$code" = 200 ] && return 0
    [ "$tried" -ge "$HEALTHZ_RETRIES" ] && break
    sleep 1
    tried=$((tried + 1))
  done
  REASON="GET http://127.0.0.1:$PORT/healthz did not answer 200 in $((HEALTHZ_RETRIES + 1)) attempts (the last answered '${code}')"
  return 1
}

check_auth_required() {
  local code
  code=$(http_code -X POST -H 'content-type: application/json' --data '{}' "http://127.0.0.1:$PORT/a2a/jsonrpc")
  [ "$code" = 401 ] && return 0
  REASON="POST /a2a/jsonrpc without a token answered '${code}', expected 401"
  return 1
}

check_agent_card() {
  local skills
  if ! skills=$(curl -sS --max-time 10 "http://127.0.0.1:$PORT/.well-known/agent-card.json" 2>/dev/null \
      | card_skills 2>/dev/null); then
    REASON="no readable agent card at /.well-known/agent-card.json"
    return 1
  fi
  [ "$skills" = "adjudicate,apply,closeout,decide,run-start,search,snapshot" ] && return 0
  REASON="the card lists skills '$skills', expected 'adjudicate,apply,closeout,decide,run-start,search,snapshot'"
  return 1
}

# The grant deploy/install-data-agent.sh makes, seen from outside the unit (DAC and ACLs only; the
# unit's own view is the apply-writable check): the service may write bot.db and each of -wal/-shm
# that exists, and may NOT write the directory (it could create or delete files there).
check_bot_db_grant() {
  local f dir=${BOT_DB%/*}
  # The read proves sudo and the path work, so a refused write below means "cannot write", not "sudo failed".
  if ! as_service test -r "$R$BOT_DB"; then
    REASON="$SVC_USER cannot even read $BOT_DB (or sudo -u $SVC_USER failed)"
    return 1
  fi
  for f in "$BOT_DB" "$BOT_DB-wal" "$BOT_DB-shm"; do
    if [ "$f" != "$BOT_DB" ] && ! as_service test -e "$R$f"; then continue; fi
    if ! as_service test -w "$R$f"; then
      REASON="$SVC_USER cannot write $f — apply would refuse db_not_writable; re-run: sudo bash deploy/install-data-agent.sh"
      return 1
    fi
  done
  if as_service test -w "$R$dir"; then
    REASON="$SVC_USER CAN write the directory $dir — it could create or delete files there; the grant is on the three files only (see getfacl -cp $dir)"
    return 1
  fi
  return 0
}

check_public_url() {
  if [ "$PUBLIC_URL_FOUND" = 0 ]; then REASON="DATA_AGENT_PUBLIC_URL is absent from $ENV_FILE"; return 1; fi
  case "$PUBLIC_URL" in
    https://*) ;;
    *) REASON="DATA_AGENT_PUBLIC_URL is '${PUBLIC_URL}', expected an https:// origin"; return 1 ;;
  esac
  local code
  code=$(http_code "$PUBLIC_URL/healthz")
  [ "$code" = 200 ] && return 0
  REASON="GET $PUBLIC_URL/healthz answered '${code}', expected 200 — the tunnel hostname (-> http://127.0.0.1:$PORT) is a human step in the Cloudflare dashboard"
  return 1
}

check_snapshot() {
  if [ ! -f node_modules/@a2a-js/sdk/package.json ]; then
    REASON="the checkout has no dependencies installed — run npm ci"
    return 1
  fi
  if ! cli snapshot snapshot --out "$WORK/snapshot.db"; then
    REASON="data-agent snapshot failed (see $WORK/snapshot.err)"
    return 1
  fi
  SNAPSHOT=$WORK/snapshot.db
  return 0
}

check_snapshot_tables() {
  if [ -z "$SNAPSHOT" ]; then REASON="no snapshot to inspect"; return 1; fi
  local tables
  if ! tables=$(sqlite3 -readonly "$SNAPSHOT" \
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('beers', 'checkins') ORDER BY name" 2>&1); then
    REASON="$SNAPSHOT is not a readable SQLite database: $tables"
    return 1
  fi
  [ "$tables" = beers ] && return 0
  REASON="expected the table beers and no table checkins, found: '$(printf '%s' "$tables" | tr '\n' ' ')'"
  return 1
}

check_replay_links() {
  if [ -z "$SNAPSHOT" ]; then REASON="no snapshot to replay"; return 1; fi
  if ! npm run -s replay:links -- --snapshot "$SNAPSHOT" --out "$WORK/links.json" \
      > "$WORK/replay-links.out" 2> "$WORK/replay-links.err"; then
    REASON="replay:links failed (see $WORK/replay-links.err)"
    return 1
  fi
  local replayed
  replayed=$(json_field counts.replayed < "$WORK/replay-links.out" 2>/dev/null || true)
  case "$replayed" in '' | *[!0-9]* | 0) REASON="replay:links replayed '${replayed}', expected more than 0"; return 1 ;; esac
  return 0
}

check_search_budget() {
  local before after b a
  if ! before=$(budget_text); then REASON="cannot read $BUDGET_FILE as $SVC_USER"; return 1; fi
  if ! cli search search --query "Guinness Draught"; then
    REASON="data-agent search failed (see $WORK/search.err)"
    return 1
  fi
  FIRST_BID=$(json_field results.0.bid < "$WORK/search.out" 2>/dev/null || true)
  if ! after=$(budget_text); then REASON="cannot read $BUDGET_FILE as $SVC_USER after the search"; return 1; fi
  if ! budget_count "$before"; then REASON="budget file is not in the expected shape"; return 1; fi
  b=$COUNT
  if ! budget_count "$after"; then REASON="budget file is not in the expected shape"; return 1; fi
  a=$COUNT
  [ "$a" = $((b + 1)) ] && return 0
  REASON="used.search went $b -> $a, expected +1 (if this ran across UTC midnight, run it again)"
  return 1
}

check_hydrate() {
  case "$FIRST_BID" in
    '' | *[!0-9]*) REASON="the search found no bid to hydrate"; return 1 ;;
  esac
  cli hydrate hydrate --bids "$FIRST_BID" && return 0
  REASON="data-agent hydrate --bids $FIRST_BID failed (see $WORK/hydrate.err)"
  return 1
}

check_closeout() {
  cli closeout closeout --issue "$ISSUE" && return 0
  REASON="data-agent closeout --issue $ISSUE failed (see $WORK/closeout.err)"
  return 1
}

check_adjudicate_empty() {
  local before after rows
  if ! before=$(budget_text); then REASON="cannot read $BUDGET_FILE as $SVC_USER"; return 1; fi
  if ! cli adjudicate-empty adjudicate --issue "$ISSUE" --after-beer-id 999999999; then
    REASON="data-agent adjudicate (empty page) failed (see $WORK/adjudicate-empty.err)"
    return 1
  fi
  rows=$(json_field rowsTotal < "$WORK/adjudicate-empty.out" 2>/dev/null || true)
  if [ "$rows" != 0 ]; then REASON="an empty page answered rowsTotal '${rows}', expected 0"; return 1; fi
  EMPTY_PAGE=$WORK/adjudicate-empty.out
  if ! after=$(budget_text); then REASON="cannot read $BUDGET_FILE as $SVC_USER after the call"; return 1; fi
  [ "$before" = "$after" ] && return 0
  REASON="an empty page changed $BUDGET_FILE — it must spend nothing"
  return 1
}

# The empty page's applyWritable: the service's own access(W_OK) on bot.db, -wal, -shm (or the
# directory, for one that does not exist), inside the unit — ReadWritePaths= included. Spends nothing.
check_apply_writable() {
  local writable
  if [ -z "$EMPTY_PAGE" ]; then REASON="no empty-page answer to read (adjudicate-empty failed)"; return 1; fi
  # The JSON boolean only: json_field would print the string "true" as the same shell text.
  writable=$(json_literal applyWritable < "$EMPTY_PAGE" 2>/dev/null || true)
  [ "$writable" = true ] && return 0
  REASON="the service answered applyWritable '${writable}', expected true — apply would refuse db_not_writable; re-run: sudo bash deploy/install-data-agent.sh (it grants, verifies and restarts the unit)"
  return 1
}

# A decision that cannot exist on main: the service must read GitHub and answer decision_not_merged
# (exit 23). Spends no search budget and writes nothing; two GitHub requests from the host's IP.
# The id is schema-valid by design: an invalid one is refused before GitHub is asked, which would
# prove nothing. It is a no-write check only while no such file is on main: a file under this name
# would have to arrive there by a merged decisions-only PR (who merged it is not checked), and decide
# would then check every detail of it against the database before any write.
DECIDE_PROBE_ID=1970-01-01-pin-1

check_decide_unmerged() {
  local code=0 refused
  cli decide-unmerged decide --id "$DECIDE_PROBE_ID" || code=$?
  refused=$(json_field refused < "$WORK/decide-unmerged.out" 2>/dev/null || true)
  if [ "$code" = 23 ] && [ "$refused" = decision_not_merged ]; then return 0; fi
  if [ "$code" = 27 ]; then
    REASON="decide answered github_unavailable (exit 27) — GitHub is unreachable from the service, or the 60 unauthenticated requests per hour of the host's IP are spent (try again in an hour); see journalctl -u $UNIT -n 50"
    return 1
  fi
  REASON="decide --id $DECIDE_PROBE_ID exited $code with '$(cat "$WORK/decide-unmerged.out")', expected 23 and {\"refused\":\"decision_not_merged\"} (see $WORK/decide-unmerged.err)"
  return 1
}

check_adjudicate() {
  local id mode
  if ! cli adjudicate adjudicate --issue "$ISSUE" --limit 1; then
    REASON="data-agent adjudicate --issue $ISSUE --limit 1 failed (see $WORK/adjudicate.err)"
    return 1
  fi
  id=$(json_field verdictId < "$WORK/adjudicate.out" 2>/dev/null || true)
  case "$id" in
    '') REASON="no verdict file was written (an empty page?): $(cat "$WORK/adjudicate.out")"; return 1 ;;
    *[!A-Za-z0-9-]*) REASON="unexpected verdictId '$id'"; return 1 ;;
  esac
  mode=$(as_service stat -c %a "$R$STATE_DIR/verdicts/$id.json" 2>/dev/null || true)
  if [ "$mode" != 600 ]; then REASON="verdict file $STATE_DIR/verdicts/$id.json has mode '${mode}', expected 600"; return 1; fi
  echo "     verdict file: $STATE_DIR/verdicts/$id.json — a human must now apply it or discard it (docs/data-agent.md)"
  return 0
}

check unit-active check_unit_active
check single-instance check_single_instance
check env-file check_env_file
check healthz check_healthz
check auth-required check_auth_required
check agent-card check_agent_card
check bot-db-grant check_bot_db_grant
check public-url check_public_url
check snapshot check_snapshot
check snapshot-tables check_snapshot_tables
check replay-links check_replay_links
if [ "$WITH_SEARCH" -eq 1 ]; then check search-budget check_search_budget; else skip search-budget "run with --with-search; spends one search slot"; fi
if [ "$WITH_HYDRATE" -eq 1 ]; then check hydrate check_hydrate; else skip hydrate "run with --with-search --with-hydrate; spends one more search slot"; fi
if [ -n "$ISSUE" ]; then
  check closeout check_closeout
  check adjudicate-empty check_adjudicate_empty
  check apply-writable check_apply_writable
  check decide-refuses-unmerged check_decide_unmerged
else
  skip closeout "run with --issue <n>"
  skip adjudicate-empty "run with --issue <n>; spends nothing"
  skip apply-writable "run with --issue <n>; spends nothing"
  skip decide-refuses-unmerged "run with --issue <n>; spends no budget, two GitHub requests"
fi
if [ "$ADJUDICATE" -eq 1 ]; then
  echo "note: --adjudicate runs one real adjudicate page for issue #$ISSUE: it SPENDS search budget and leaves a verdict file a human must apply or discard"
  check adjudicate check_adjudicate
else
  skip adjudicate "run with --adjudicate --issue <n>; spends budget, leaves a verdict file"
fi

echo "not checked here (it would need the bot stopped): the data-agent starting while the bot is stopped."
echo "  In a maintenance window: sudo systemctl stop warsaw-beer-bot; sudo systemctl restart $UNIT;"
echo "  systemctl is-active $UNIT; curl -s http://127.0.0.1:$PORT/healthz; sudo systemctl start warsaw-beer-bot"
echo "temporary files (left in place): $WORK"
if [ "$FAILED" -eq 0 ]; then
  echo "all checks passed"
  exit 0
fi
echo "$FAILED check(s) failed"
exit 1
