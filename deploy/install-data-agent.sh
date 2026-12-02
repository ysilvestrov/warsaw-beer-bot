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
#   6. systemctl daemon-reload; systemctl enable --now wbb-data-agent; then one `systemctl is-active`:
#      not active -> FAIL line with the `systemctl status` hint, exit 1;
#   7. prints the next steps (tunnel hostname, then scripts/data-agent-smoke.sh, then once with --with-search).
# Deletes nothing. Never starts a second instance: enable --now on the one unit.
#
# WBB_HOST_ROOT is for tests only: every path is taken under it; then no root, no -o root.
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
if [ -n "$R" ]; then
  OWNER=()
  VISUDO=visudo
else
  OWNER=(-o root -g root)
  VISUDO=/usr/sbin/visudo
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
# check and still leave the service without KEY. Only the key name is printed.
while IFS= read -r line || [ -n "$line" ]; do
  line=${line#"${line%%[![:space:]]*}"}
  case "$line" in
    'export '*=*)
      line=${line#export }
      line=${line#"${line%%[![:space:]]*}"}
      name=${line%%=*}
      name=${name%"${name##*[![:space:]]}"}
      echo "ERROR: $ENV_FILE has an 'export $name=...' line; systemd's EnvironmentFile does not accept 'export' — write $name=... instead (the value is not shown)" >&2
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
if [ -d "$R$SUDOERS" ] && [ ! -L "$R$SUDOERS" ]; then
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
if [ -d "$R$UNIT_FILE" ] && [ ! -L "$R$UNIT_FILE" ]; then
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

# 6. Load and start it. enable --now leaves a running unit as it is: a changed unit file takes effect
# on the next deploy (deploy.sh restarts it) or `sudo systemctl restart wbb-data-agent`.
systemctl daemon-reload
echo "systemd: daemon-reload done"
if systemctl is-active --quiet "$UNIT"; then
  systemctl enable "$UNIT"
  echo "systemd: $UNIT was already running; enabled (a changed unit applies on its next restart)"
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

# 7. What the human does next.
cat <<EOF

== next steps ==
1. Cloudflare dashboard -> the existing tunnel -> Public Hostname: the host of DATA_AGENT_PUBLIC_URL
   -> service http://127.0.0.1:$port
2. As the operator, from this checkout:  bash scripts/data-agent-smoke.sh
3. Then once:  bash scripts/data-agent-smoke.sh --with-search   (spends one search slot)
EOF
