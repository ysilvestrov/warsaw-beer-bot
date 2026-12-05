#!/usr/bin/env bash
# Install wbb-data-agent — the triage fixer's read-only data service — as its own user and unit.
# Plan: docs/superpowers/plans/2026-12/2026-12-02-triage-fixer-harness-c.md, Task 4.
#
# Run from the repo root, AFTER the first deploy that ships dist/data-agent/:
#
#   sudo bash deploy/install-data-agent.sh
#
# Steps, each idempotent and each saying what it did or that it was already done:
#   1. refuses unless /opt/warsaw-beer-bot/dist/data-agent/index.js exists (deploy first);
#   2. creates the system user and group wbb-data-agent (no home, no login shell) if missing;
#   3. creates /etc/wbb-data-agent (root, 0755) if missing, refusing one with another owner or mode — not
#      /etc/warsaw-beer-bot, which deploy.sh re-owns to the bot's user on every deploy; then checks
#      /etc/wbb-data-agent/data-agent.env: a regular file, owner wbb-data-agent, mode 600, with a
#      DATA_AGENT_TOKEN of at least 32 characters and an https:// DATA_AGENT_PUBLIC_URL (the example
#      ships both empty and the service would crash-loop; values are never printed). Missing: prints
#      how to create it from deploy/data-agent.env.example and exits 1 — this script never writes secrets;
#   4. installs /etc/sudoers.d/wbb-data-agent (checked with `visudo -cf` under a name sudo ignores,
#      then renamed into place; also when the content matches but owner/mode is not root 0440) — before
#      the unit, so deploy.sh never meets the unit without its rule;
#   5. installs /etc/systemd/system/wbb-data-agent.service;
#   6. grant (plan docs/superpowers/plans/2026-12/2026-12-05-triage-fixer-stage3a-harness.md, Task 1):
#      POSIX ACLs that let the service write exactly bot.db, bot.db-wal and bot.db-shm in
#      /var/lib/warsaw-beer-bot — a default entry on the directory (new -wal/-shm inherit it) and an
#      access entry on each of the three that exists. The directory itself never becomes writable for
#      the service (it cannot create or delete a file there), the service joins no group of the bot's,
#      and the files are named one by one (bot.db.pre-v22 lives in the same directory). Needs
#      setfacl/getfacl (package acl); refuses a bot.db that is missing or not a regular file; refuses,
#      before any setfacl, a directory others or its group may write (other::w, an effective group::w)
#      and any named ACL entry other than
#      the service's own user entry on the directory (access or default) or the database files — the
#      grant is designed for a directory where the service is the only named principal (AI review
#      round 1, findings 1, 2; round 2, finding 6). The default entry is set first, the -wal/-shm scan
#      comes after it, and a file found only then passes the same foreign-entry check before any setfacl
#      on a database file. A getfacl that fails on an existing path is an ERROR, never "no entries";
#      an error after the first change says ACLs may already have changed and a re-run settles it. Then
#      reads the result back with getfacl, scanning again, and FAILs naming the path on any difference. A failure here
#      leaves the bot with its owner's rights: nothing of the bot's is taken away;
#   7. systemctl daemon-reload; systemctl enable --now wbb-data-agent — or, when it was already running
#      and the unit file or the grant changed in this run, enable + restart (ReadWritePaths= and the
#      file rights reach only a new process); then one `systemctl is-active`: not active -> FAIL line
#      with the `systemctl status` hint, exit 1;
#   8. prints the next steps (tunnel hostname, then scripts/data-agent-smoke.sh --issue <n>, then once with --with-search).
# Deletes nothing. Never starts a second instance: enable --now on the one unit.
#
# WBB_HOST_ROOT is for tests only: every path is taken under it; then no root, no -o root, and the
# ACL names the user in WBB_GRANT_USER (the test's stand-in, e.g. nobody) instead of wbb-data-agent.
set -euo pipefail

R="${WBB_HOST_ROOT:-}"
if [ "$(id -u)" != 0 ] && [ -z "$R" ]; then
  echo "ERROR: run as root: sudo bash deploy/install-data-agent.sh" >&2
  exit 1
fi

cd "$(dirname "$0")/.."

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


SVC_USER=wbb-data-agent
UNIT=wbb-data-agent
ENTRY=/opt/warsaw-beer-bot/dist/data-agent/index.js
ENV_DIR=/etc/wbb-data-agent
ENV_FILE=$ENV_DIR/data-agent.env
UNIT_FILE=/etc/systemd/system/wbb-data-agent.service
SUDOERS=/etc/sudoers.d/wbb-data-agent
# sudo skips files in /etc/sudoers.d whose names contain a '.', so a half-checked copy is never live.
SUDOERS_NEW=/etc/sudoers.d/.wbb-data-agent.new
DB_DIR=/var/lib/warsaw-beer-bot
DB=$DB_DIR/bot.db
if [ -n "$R" ]; then
  OWNER=()
  VISUDO=visudo
  GRANT_USER=${WBB_GRANT_USER:-$SVC_USER}
else
  OWNER=(-o root -g root)
  VISUDO=/usr/sbin/visudo
  GRANT_USER=$SVC_USER
fi

# 1. The code it runs must already be deployed.
if [ ! -f "$R$ENTRY" ]; then
  echo "ERROR: $ENTRY does not exist yet — run deploy/deploy.sh from a checkout that ships the data-agent first, then re-run this. Nothing was changed." >&2
  exit 1
fi
echo "entry point: $ENTRY exists"

# 2. Its own system user: owns nothing of the bot's, cannot log in.
if id -u "$SVC_USER" >/dev/null 2>&1; then
  # The unit says Group=$SVC_USER and the env file is created with -g $SVC_USER.
  if ! getent group "$SVC_USER" >/dev/null 2>&1; then
    echo "ERROR: user $SVC_USER exists but no group named $SVC_USER does — create it (groupadd --system $SVC_USER) and make it the user's group (usermod -g $SVC_USER $SVC_USER). Nothing was changed." >&2
    exit 1
  fi
  echo "user $SVC_USER: already exists"
else
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"
  echo "user $SVC_USER: created (system user, group $SVC_USER, no home, nologin)"
fi

# 3. The env file's own directory (root, 0755: nobody else may swap the file), then the file: the human
# writes it; this only checks it.
if [ -L "$R$ENV_DIR" ] || { [ -e "$R$ENV_DIR" ] && [ ! -d "$R$ENV_DIR" ]; }; then
  echo "ERROR: $ENV_DIR exists and is not a directory (a symlink or something else) — replace it with a directory. Nothing else was changed." >&2
  exit 1
fi
if [ -d "$R$ENV_DIR" ]; then
  dir_stat=$(stat -c '%U %a' "$R$ENV_DIR")
  if [ "$dir_stat" != "root 755" ]; then
    echo "ERROR: $ENV_DIR is '$dir_stat' (owner mode); it must be 'root 755':" >&2
    echo "  sudo chown root:root $ENV_DIR && sudo chmod 755 $ENV_DIR" >&2
    exit 1
  fi
  echo "env dir: $ENV_DIR already exists (root, 0755)"
else
  install -d -m 0755 "${OWNER[@]}" "$R$ENV_DIR"
  echo "env dir: created $ENV_DIR (root, 0755)"
fi
if [ ! -e "$R$ENV_FILE" ] && [ ! -L "$R$ENV_FILE" ]; then
  cat >&2 <<EOF
ERROR: $ENV_FILE does not exist. Create it from the example (this script never writes secrets):

  sudo install -m 600 -o $SVC_USER -g $SVC_USER deploy/data-agent.env.example $ENV_FILE
  sudoedit $ENV_FILE      # DATA_AGENT_TOKEN (openssl rand -hex 32), DATA_AGENT_PUBLIC_URL, search keys

then re-run: sudo bash deploy/install-data-agent.sh
EOF
  exit 1
fi
if [ -L "$R$ENV_FILE" ] || [ ! -f "$R$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE is not a regular file (a symlink or something else) — replace it with a regular file. Nothing else was changed." >&2
  exit 1
fi
env_stat=$(stat -c '%U %a' "$R$ENV_FILE")
if [ "$env_stat" != "$SVC_USER 600" ]; then
  echo "ERROR: $ENV_FILE is '$env_stat' (owner mode); it must be '$SVC_USER 600':" >&2
  echo "  sudo chown $SVC_USER:$SVC_USER $ENV_FILE && sudo chmod 600 $ENV_FILE" >&2
  exit 1
fi
# The two keys the example ships empty. Read as root; only key names are ever printed.
ENV_TEXT=$(cat "$R$ENV_FILE")
# systemd's EnvironmentFile does not accept `export KEY=...`: such a line would pass a shell-style
# check and still leave the service without KEY. Only the line NUMBER is printed: the line may be
# inside a multiline quoted value, so none of its text is ever shown.
lineno=0
while IFS= read -r line || [ -n "$line" ]; do
  lineno=$((lineno + 1))
  line=${line#"${line%%[![:space:]]*}"}
  case "$line" in
    'export '*=*)
      echo "ERROR: $ENV_FILE line $lineno starts with 'export '; systemd's EnvironmentFile does not accept 'export' — write KEY=... without it (nothing of the line is shown)" >&2
      exit 1
      ;;
  esac
done < <(printf '%s\n' "$ENV_TEXT")
env_lookup DATA_AGENT_TOKEN
if [ "$ENV_FOUND" = 0 ]; then
  echo "ERROR: DATA_AGENT_TOKEN is absent from $ENV_FILE — add it (openssl rand -hex 32) with sudoedit $ENV_FILE" >&2
  exit 1
fi
if [ "${#ENV_VALUE}" -lt 32 ]; then
  echo "ERROR: DATA_AGENT_TOKEN in $ENV_FILE is shorter than 32 characters — generate one with openssl rand -hex 32 (the value is not shown)" >&2
  exit 1
fi
env_lookup DATA_AGENT_PUBLIC_URL
if [ "$ENV_FOUND" = 0 ] || [ -z "$ENV_VALUE" ]; then
  echo "ERROR: DATA_AGENT_PUBLIC_URL is absent or empty in $ENV_FILE — set the tunnel's https:// origin with sudoedit $ENV_FILE" >&2
  exit 1
fi
case "$ENV_VALUE" in
  https://*) ;;
  *)
    echo "ERROR: DATA_AGENT_PUBLIC_URL in $ENV_FILE does not start with https:// (the value is not shown)" >&2
    exit 1
    ;;
esac
env_lookup DATA_AGENT_PORT
port=3100
if [ "$ENV_FOUND" = 1 ]; then port=$ENV_VALUE; fi
ENV_TEXT=""
ENV_VALUE=""
echo "env file: $ENV_FILE is owned by $SVC_USER, mode 600; DATA_AGENT_TOKEN and DATA_AGENT_PUBLIC_URL are set"

# 4. The sudoers rule deploy.sh's restart needs.
if [ -n "$R" ]; then mkdir -p "$R/etc/sudoers.d" "$R/etc/systemd/system"; fi
if [ -d "$R$SUDOERS" ]; then
  echo "ERROR: $SUDOERS is a directory — remove it, then re-run. Nothing was installed." >&2
  exit 1
fi
if [ -f "$R$SUDOERS" ] && [ ! -L "$R$SUDOERS" ] && cmp -s deploy/sudoers.d/wbb-data-agent "$R$SUDOERS" \
    && [ "$(stat -c '%U %a' "$R$SUDOERS")" = "root 440" ]; then
  echo "sudoers: $SUDOERS already up to date"
else
  install -m 0440 "${OWNER[@]}" deploy/sudoers.d/wbb-data-agent "$R$SUDOERS_NEW"
  if ! "$VISUDO" -cf "$R$SUDOERS_NEW"; then
    echo "ERROR: visudo rejects deploy/sudoers.d/wbb-data-agent; the checked copy stays at $SUDOERS_NEW (sudo ignores it). Nothing was installed." >&2
    exit 1
  fi
  mv -f "$R$SUDOERS_NEW" "$R$SUDOERS"
  echo "sudoers: installed $SUDOERS"
fi

# 5. The unit.
if [ -d "$R$UNIT_FILE" ]; then
  echo "ERROR: $UNIT_FILE is a directory — remove it, then re-run. The unit was not installed." >&2
  exit 1
fi
if [ -f "$R$UNIT_FILE" ] && [ ! -L "$R$UNIT_FILE" ] && cmp -s deploy/wbb-data-agent.service "$R$UNIT_FILE" \
    && [ "$(stat -c '%U %a' "$R$UNIT_FILE")" = "root 644" ]; then
  echo "unit: $UNIT_FILE already up to date"
else
  install -m 0644 "${OWNER[@]}" deploy/wbb-data-agent.service "$R$UNIT_FILE"
  echo "unit: installed $UNIT_FILE"
fi

# 6. The grant: write on the three database files, through ACLs, never through the directory.
# The ACL text of path $1 into ACL. -c drops the header, -p keeps absolute names. A path that does not
# exist reads as "" (SQLite removes -wal/-shm on its last close); a getfacl that fails on a path that
# exists is an ERROR, never "no entries" (AI review round 2, finding 10): an ACL nobody read cannot
# pass a check. Called in the main shell (never in $(...)), so the exit ends the script; $NOTE says
# what may have changed by then.
read_acl() {
  if ACL=$(getfacl -cp "$1" 2>/dev/null); then return 0; fi
  ACL=""
  if [ -e "$1" ] || [ -L "$1" ]; then
    echo "ERROR: getfacl -cp ${1#"$R"} failed on a path that exists — its ACL was not read (run it to see why)$NOTE" >&2
    exit 1
  fi
}
# A line of ACL text ($1) equal to $2 exactly. A restricted entry reads `user:X:rw-<TAB>#effective:r--`
# and so does not match: the mask is checked through that, too.
acl_has() { local line; while IFS= read -r line; do [ "$line" = "$2" ] && return 0; done <<< "$1"; return 1; }
dir_default_ok() { read_acl "$R$DB_DIR"; acl_has "$ACL" "default:user:$GRANT_USER:rw-"; }
# The service's own entry, unrestricted, and a mask that lets at least rw- through (rwx too: another
# entry of the group class may use execute, and the service's effective rights are still rw-).
acl_access_ok() {
  local line mask_ok=1
  acl_has "$1" "user:$GRANT_USER:rw-" || return 1
  while IFS= read -r line; do
    case "$line" in mask::rw?) mask_ok=0 ;; esac
  done <<< "$1"
  return "$mask_ok"
}
file_access_ok() { read_acl "$1"; acl_access_ok "$ACL"; }
# The named entries of ACL text ($1), access and default, other than the service's own user entry,
# one per line without the effective-rights comment. This grant is designed for a directory where the
# service is the ONLY named principal: `setfacl -m` recomputes the mask from every entry of the group
# class, so beside another named entry it could unmask that entry's write.
foreign_entries() {
  local line entry rest tag qualifier
  while IFS= read -r line; do
    entry=${line%%$'\t'*}
    rest=${entry#default:}
    tag=${rest%%:*}
    rest=${rest#*:}
    qualifier=${rest%%:*}
    case "$tag" in user | group) ;; *) continue ;; esac
    if [ -z "$qualifier" ]; then continue; fi
    if [ "$tag" = user ] && [ "$qualifier" = "$GRANT_USER" ]; then continue; fi
    printf '%s\n' "$entry"
  done <<< "$1"
}
# FAIL lines (stderr) for each foreign named entry in the ACL text $2 of path $1; returns 1 when it
# printed any. $SUFFIX ends each line.
foreign_failures() {
  local entry failed=0
  while IFS= read -r entry; do
    if [ -z "$entry" ]; then continue; fi
    echo "FAIL grant: $1 carries $entry besides user:$GRANT_USER — this grant is made only where $GRANT_USER is the only named principal (setfacl -m recomputes the mask and could give that entry write); remove it (sudo setfacl -x ${entry%:*} $1) or find out why it is there, then re-run$SUFFIX" >&2
    failed=1
  done <<< "$(foreign_entries "$2")"
  return "$failed"
}
# FAIL lines (stderr) for everything that would let a principal other than the bot's user and root
# write in the directory, or that makes this grant unsafe to compute: a write entry for the service on
# the directory itself, an `other` entry with w (the mode bits alone would let the service create or
# delete files there), a `group::` entry whose effective rights include w (the owning group's members
# could do the same, and swap a side-file path between a check and a setfacl: AI review round 2,
# finding 6), and any other named entry on the directory (access or default) or on the database
# files given as arguments (each a path under $R that exists). Returns 1 when it printed any.
# $SUFFIX ends each line.
exposure_failures() {
  local f entry failed=0 dir_acl
  read_acl "$R$DB_DIR"
  dir_acl=$ACL
  while IFS= read -r entry; do
    case "$entry" in "user:$GRANT_USER:"?w*)
      echo "FAIL grant: $DB_DIR gives $GRANT_USER write on the directory itself — it could create or delete files there; remove it: sudo setfacl -x u:$GRANT_USER $DB_DIR$SUFFIX" >&2
      failed=1 ;;
    esac
    # `group::rwx` alone, or with the mask's verdict after a tab: `group::rwx<TAB>#effective:r-x`.
    case "$entry" in group::?w? | group::???[[:space:]]*'#effective:'?w?)
      echo "FAIL grant: $DB_DIR is writable by its group (${entry//$'\t'/ }) — members of that group could create or delete files there, or swap a database file between this script's check and its setfacl; remove it: sudo chmod g-w $DB_DIR$SUFFIX" >&2
      failed=1 ;;
    esac
    case "$entry" in other::?w?)
      echo "FAIL grant: $DB_DIR is writable by everyone ($entry) — the service could create or delete files there through the mode bits; remove it: sudo chmod o-w $DB_DIR$SUFFIX" >&2
      failed=1 ;;
    esac
  done <<< "$dir_acl"
  if ! foreign_failures "$DB_DIR" "$dir_acl"; then failed=1; fi
  for f in "$@"; do
    read_acl "$R$f"
    if ! foreign_failures "$f" "$ACL"; then failed=1; fi
  done
  return "$failed"
}
# The -wal/-shm that exist now, as regular files, into SIDE_FILES; a symlink or something else is
# refused ($NOTE says what may have changed by then). A check, then a use by path, as root — and that
# is acceptable here: the directory is writable only by the bot's user and root (exposure_failures
# refuses an `other` or group write and any other named entry), so the only party that could swap a
# path between the check and setfacl is the bot's user, who already owns the database.
scan_side_files() {
  local f
  SIDE_FILES=()
  for f in "$DB-wal" "$DB-shm"; do
    if [ -L "$R$f" ] || { [ -e "$R$f" ] && [ ! -f "$R$f" ]; }; then
      echo "ERROR: $f is not a regular file (a symlink or something else)$NOTE" >&2
      exit 1
    fi
    if [ -f "$R$f" ]; then SIDE_FILES+=("$f"); fi
  done
}
if ! command -v setfacl > /dev/null 2>&1 || ! command -v getfacl > /dev/null 2>&1; then
  echo "ERROR: setfacl/getfacl not found — install them: sudo apt-get install acl, then re-run. The grant was not made." >&2
  exit 1
fi
if [ -L "$R$DB_DIR" ] || [ ! -d "$R$DB_DIR" ]; then
  echo "ERROR: $DB_DIR is not a directory (missing, a symlink or something else) — the bot's deploy creates it. The grant was not made." >&2
  exit 1
fi
if [ -L "$R$DB" ] || [ ! -f "$R$DB" ]; then
  echo "ERROR: $DB is missing or not a regular file (a symlink or something else) — the bot creates it on its first start. The grant was not made." >&2
  exit 1
fi
# Before any setfacl: refused here, nothing was changed. NOTE ends an ERROR, SUFFIX a FAIL line.
NOTE=". The grant was not made."
SUFFIX=$NOTE
scan_side_files
if ! exposure_failures "$DB" "${SIDE_FILES[@]}"; then exit 1; fi
# From here on an error may come after a change (AI review round 2, finding 11): it says so, and that
# a re-run (which skips what is in place) completes the grant or reports what blocks it.
NOTE=". ACLs may already have been changed (the directory's default entry, user:$GRANT_USER on the database files); re-running the installer completes the grant or reports what blocks it."
SUFFIX=$NOTE
# The directory's default entry FIRST, then the scan: a -wal/-shm SQLite creates from here on inherits
# the entry, and one created before it is in the scan below.
default_was_ok=0
if dir_default_ok; then
  default_was_ok=1
else
  setfacl -d -m "u:$GRANT_USER:rw-" "$R$DB_DIR"
  echo "grant: $DB_DIR — default ACL set (files created in it inherit user:$GRANT_USER:rw-)"
fi
scan_side_files
TODO=()
for f in "$DB" "${SIDE_FILES[@]}"; do
  if ! file_access_ok "$R$f"; then TODO+=("$f"); fi
done
# A file found only by the scan above (it appeared after the first check) passes the same foreign-entry
# check before any setfacl on a database file (AI review round 2, finding 8).
todo_failed=0
for f in "${TODO[@]}"; do
  read_acl "$R$f"
  if ! foreign_failures "$f" "$ACL"; then todo_failed=1; fi
done
if [ "$todo_failed" = 1 ]; then exit 1; fi
if [ "$default_was_ok" = 1 ] && [ "${#TODO[@]}" = 0 ]; then
  echo "grant: already in place"
else
  if [ "$default_was_ok" = 1 ]; then echo "grant: $DB_DIR — default ACL already in place"; fi
  for f in "$DB" "${SIDE_FILES[@]}"; do
    if ! file_access_ok "$R$f"; then
      if setfacl -m "u:$GRANT_USER:rw-" "$R$f"; then
        echo "grant: $f — set user:$GRANT_USER:rw-"
      elif [ ! -e "$R$f" ]; then
        # SQLite removes -wal/-shm on its last close: gone between the scan and setfacl.
        echo "grant: $f — gone before its ACL was set"
      else
        echo "ERROR: setfacl -m u:$GRANT_USER:rw- failed on $f, which still exists (see its message above). The grant is incomplete; nothing was restarted." >&2
        exit 1
      fi
    else
      echo "grant: $f — already in place"
    fi
  done
fi
# Read back, never assumed — and with a fresh scan: a -wal/-shm that appeared since is verified too
# (it inherited the default entry, or was granted above), and one that vanished is not a failure.
SUFFIX=""
grant_failed=0
verified=0
if ! dir_default_ok; then
  echo "FAIL grant: $DB_DIR has no default:user:$GRANT_USER:rw- (getfacl -cp $DB_DIR)" >&2
  grant_failed=1
fi
scan_side_files
if ! exposure_failures "$DB" "${SIDE_FILES[@]}"; then grant_failed=1; fi
for f in "$DB" "$DB-wal" "$DB-shm"; do
  if [ "$f" != "$DB" ] && [ ! -e "$R$f" ]; then
    echo "grant: $f — does not exist; it will inherit from the directory's default ACL"
    continue
  fi
  read_acl "$R$f"
  if acl_access_ok "$ACL"; then
    verified=$((verified + 1))
  elif [ "$f" != "$DB" ] && [ ! -e "$R$f" ]; then
    echo "grant: $f — gone during the read-back; it will inherit from the directory's default ACL"
  else
    echo "FAIL grant: $f lacks user:$GRANT_USER:rw- with a mask of at least rw- (getfacl -cp $f)" >&2
    grant_failed=1
  fi
done
if [ "$grant_failed" = 1 ]; then exit 1; fi
echo "grant: verified with getfacl — $GRANT_USER may write $verified existing database file(s), not the directory"

# 7. Load and start it. A running unit is ALWAYS restarted: ReadWritePaths= and new file rights apply
# to a new process only, an earlier run may have changed them and failed before this step, and after a
# replaced bot.db the old process still reads the file it opened (docs/data-agent.md §8).
systemctl daemon-reload
echo "systemd: daemon-reload done"
if systemctl is-active --quiet "$UNIT"; then
  systemctl enable "$UNIT"
  systemctl restart "$UNIT"
  echo "systemd: $UNIT was running; enabled and restarted"
else
  systemctl enable --now "$UNIT"
  echo "systemd: $UNIT enabled and started"
fi
# One look, no wait loop: systemctl has no is-active --wait (--wait waits for a unit to STOP), and for a
# Type=simple unit start returns once the process is spawned. A crash a moment later shows up in the
# smoke test's unit-active check, not here.
if systemctl is-active --quiet "$UNIT"; then
  echo "systemd: $UNIT is active"
else
  echo "FAIL $UNIT is not active after start — see: systemctl status $UNIT and journalctl -u $UNIT -n 50" >&2
  exit 1
fi

# 8. What the human does next.
cat <<EOF

== next steps ==
1. Cloudflare dashboard -> the existing tunnel -> Public Hostname: the host of DATA_AGENT_PUBLIC_URL
   -> service http://127.0.0.1:$port
2. As the operator, from this checkout:  bash scripts/data-agent-smoke.sh --issue <n>
   (<n>: any orphan-triage issue; spends nothing; its apply-writable line is the grant seen from inside the unit)
3. Then once:  bash scripts/data-agent-smoke.sh --with-search   (spends one search slot)
EOF
