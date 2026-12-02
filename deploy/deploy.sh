#!/usr/bin/env bash
set -euo pipefail

FORCE=0
if [ "$#" -eq 1 ] && [ "$1" = --force ]; then
  FORCE=1
elif [ "$#" -ne 0 ]; then
  echo "ERROR: usage: bash deploy/deploy.sh [--force]" >&2
  exit 1
fi

# Run as the operator. As root, HOME=/root: another lock (R4 would not hold)
# and another state file (record-deployed would write a baseline nobody reads).
if [ "$(id -u)" -eq 0 ]; then
  echo "ERROR: run deploy.sh as the operator (bash deploy/deploy.sh), not as root or via sudo — it calls sudo itself, per step." >&2
  exit 1
fi

# Merge-deploy R4: a manual deploy and the merge-deploy tick exclude each other
# through the tick's own lock. While a tick watches its 10-minute rollback
# window, a manual deploy here would be undone by that tick's rollback (code
# AND database). The tick passes WBB_TICK_HOLDS_LOCK=1 to the deploy.sh it
# runs itself, because it already holds the lock.
LOCK_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/wbb-autodeploy"
if [ -z "${WBB_TICK_HOLDS_LOCK:-}" ]; then
  mkdir -p "$LOCK_DIR"
  exec 8>"$LOCK_DIR/lock"
  if ! flock -w "${WBB_LOCK_WAIT_S:-30}" 8; then
    echo "ERROR: a merge-deploy tick holds $LOCK_DIR/lock — it is probably watching a rollback window (up to ~12 min after its deploy). Retry when it ends. 'touch $LOCK_DIR/PAUSED' stops the NEXT tick, not the running one." >&2
    exit 1
  fi
fi

# #767: the lock also covers the admission check, so the baseline cannot
# change between checking it and copying the tree. Read only this key; do
# not source the state and let its other variables override this script.
RECORDED_SHA=""
STATE="$LOCK_DIR/state.env"
if [ -e "$STATE" ]; then
  if [ ! -f "$STATE" ] || ! RECORDED_SHA=$(awk '
    /^DEPLOYED_SHA=/ { n++; value=substr($0, 14) }
    END { if (n > 1) exit 1; print value }
  ' "$STATE"); then
    echo "ERROR: cannot read a single deployed baseline from $STATE — refusing before touching production." >&2
    exit 1
  fi
fi
TARGET_SHA=$(git rev-parse --verify 'HEAD^{commit}') || {
  echo "ERROR: cannot resolve HEAD — run deploy.sh from a Git checkout." >&2
  exit 1
}
if [ "$FORCE" -eq 1 ]; then
  echo "WARNING: FORCED deployment: ${RECORDED_SHA:-unknown} -> $TARGET_SHA (--force bypasses ancestry admission)." >&2
elif [ -n "$RECORDED_SHA" ]; then
  if ! git rev-parse --verify "${RECORDED_SHA}^{commit}" >/dev/null 2>&1 \
     || ! git merge-base --is-ancestor "$RECORDED_SHA" "$TARGET_SHA"; then
    echo "ERROR: HEAD ($TARGET_SHA) does not contain recorded production ($RECORDED_SHA), or its commit is unavailable. Refusing before touching production. Update this checkout; use --force only for a deliberate rollback/recovery." >&2
    exit 1
  fi
fi

APP=/opt/warsaw-beer-bot
DATA=/var/lib/warsaw-beer-bot
ENVDIR=/etc/warsaw-beer-bot
HOMEDIR=/home/warsaw-beer-bot

sudo install -d -o warsaw-beer-bot -g warsaw-beer-bot "$APP" "$DATA" "$ENVDIR"
sudo install -d -o warsaw-beer-bot -g warsaw-beer-bot -m 750 "$HOMEDIR"

# Re-assert ownership of env files — created manually as root during first
# setup, must be owned by warsaw-beer-bot so refresh-cookie.sh can edit them.
sudo chown -R warsaw-beer-bot:warsaw-beer-bot "$ENVDIR"

# What rsync is about to ship is the tree as it stands NOW. The revision stamp and the autodeploy
# baseline below must not judge a tree restored while `npm ci` ran, so the state is captured here
# as well. `--untracked-files=normal` overrides status.showUntrackedFiles=no in the operator's
# config: an untracked file inside the rsync payload is part of what gets built.
PRE_RSYNC_DIRTY=0
if ! PRE_RSYNC_STATUS=$(git status --porcelain --untracked-files=normal 2>/dev/null) || [ -n "$PRE_RSYNC_STATUS" ]; then
  PRE_RSYNC_DIRTY=1
fi
# HEAD as well, right next to the status: a checkout away and back around rsync and the stamp would
# otherwise leave a tree of another commit stamped with TARGET_SHA. A failed read is a doubt too.
if ! PRE_RSYNC_HEAD=$(git rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || [ "$PRE_RSYNC_HEAD" != "$TARGET_SHA" ]; then
  PRE_RSYNC_DIRTY=1
fi

sudo rsync -a --delete --delete-excluded \
  --filter='merge deploy/rsync-filter' \
  ./ "$APP"/

# rsync -a preserves source ownership (root); reset before npm runs as warsaw-beer-bot.
sudo chown -R warsaw-beer-bot:warsaw-beer-bot "$APP"

# typescript lives in devDependencies, so we need a full install for `tsc`,
# then prune dev deps once dist/ is built.
sudo -u warsaw-beer-bot bash -lc "cd $APP && npm ci && npm run build && npm prune --omit=dev"

# The data-agent names the code it runs through dist/REVISION (/healthz and `deployed --contains`).
# Written after the build, before the bot restarts, so no restarted process ever reads an older file;
# the same sudoers-pinned `-u warsaw-beer-bot bash -lc` form as the build above. rsync's
# --delete-excluded removes dist/ (and so any older REVISION) on every deploy by every version of
# this script: a rollback past this step leaves no file, which reads as "unknown", never a stale sha.
# A dirty tree corresponds to no commit, so it records the word `dirty` (read as unknown); a failing
# `git status` counts as dirty, and so does a tree that was dirty when rsync copied it (see above).
# The value is a sha or `dirty`, so it needs no quoting beyond the pair
# below. A failed write is a warning: it must never fail the bot's deploy.
TREE_DIRTY=$PRE_RSYNC_DIRTY
if ! TREE_STATUS=$(git status --porcelain --untracked-files=normal 2>/dev/null) || [ -n "$TREE_STATUS" ]; then
  TREE_DIRTY=1
fi
# HEAD is read again here: if it moved since the admission check (a checkout while `npm ci` ran), the
# tree no longer corresponds to TARGET_SHA, and a failed read is just as much a doubt.
if ! HEAD_AT_STAMP=$(git rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || [ "$HEAD_AT_STAMP" != "$TARGET_SHA" ]; then
  TREE_DIRTY=1
fi
if [ "$TREE_DIRTY" -ne 0 ]; then
  REVISION_VALUE=dirty
else
  REVISION_VALUE=$TARGET_SHA
fi
if ! sudo -u warsaw-beer-bot bash -lc "printf '%s\n' '$REVISION_VALUE' > $APP/dist/REVISION.tmp && mv $APP/dist/REVISION.tmp $APP/dist/REVISION"; then
  echo "WARNING: could not write $APP/dist/REVISION. The deploy continues; the data-agent will report revision null, and \`deployed --contains\` will answer unknown until the next deploy writes it." >&2
fi
sudo install -m 0644 deploy/warsaw-beer-bot.service /etc/systemd/system/warsaw-beer-bot.service
sudo systemctl daemon-reload
sudo systemctl enable warsaw-beer-bot
# `enable --now` is a no-op on an already-running unit, so a redeploy with new
# code would leave the old process in memory. Always restart explicitly.
sudo systemctl restart warsaw-beer-bot
# #435 — record what is now live, so the autodeploy guard can diff from it.
# A stale baseline does not just mislead, it BLOCKS autodeploy: every
# undeployed merge adds paths to the guard's diff until it leaves the
# allowlist, and then every security tag is refused — silently, because a
# refusal looks exactly like the guard working.
#
# rsync ships the TREE, not a commit, so a dirty tree corresponds to no commit
# at all. Recording HEAD in that case would be a lie the guard then trusts, so
# the baseline is CLEARED instead and autodeploy refuses until a human reseeds
# it. Fail closed.
# A failing `git status` is a doubt, not a clean tree (its empty output used to read as clean), and
# so is a HEAD that is not the commit this run admitted: either clears the baseline.
if [ "$TREE_DIRTY" -ne 0 ] \
   || ! BASELINE_STATUS=$(git status --porcelain 2>/dev/null) || [ -n "$BASELINE_STATUS" ] \
   || ! BASELINE_HEAD=$(git rev-parse --verify 'HEAD^{commit}' 2>/dev/null) || [ "$BASELINE_HEAD" != "$TARGET_SHA" ]; then
  echo "WARNING: working tree is dirty or HEAD moved — clearing the autodeploy baseline"
  "$(dirname "$0")/record-deployed.sh" ''
else
  "$(dirname "$0")/record-deployed.sh" "$BASELINE_HEAD"
fi

# Triage fixer: wbb-data-agent (deploy/wbb-data-agent.service) runs this same dist/ as a separate
# service, installed once by a human with deploy/install-data-agent.sh. It restarts onto the new
# code here — after the baseline is recorded, so its stop timeout does not widen the window in which
# the bot runs unrecorded code — but it can never fail the bot's deploy: a failed restart is a
# warning and the exit code stays what it would have been without this step. Not installed: skip.
# `sudo -n`: the only rule is /etc/sudoers.d/wbb-data-agent; never wait on a password prompt here.
# A rollback runs an older deploy.sh without this step; the unit's ConditionPathExists is what keeps
# its own Restart=on-failure from looping once dist/data-agent/index.js is gone (and makes a restart
# here a successful no-op).
if systemctl cat wbb-data-agent.service >/dev/null 2>&1; then
  if ! sudo -n systemctl restart wbb-data-agent; then
    echo "WARNING: wbb-data-agent.service did not restart (sudo -n systemctl restart wbb-data-agent failed). The bot's deploy is unaffected; the data-agent may be down or still running the previous code. Check: journalctl -u wbb-data-agent -n 50" >&2
  fi
fi

# journalctl works without sudo because the operator user is in the
# systemd-journal group (see deploy/README.md → "One-time host setup").
journalctl -u warsaw-beer-bot -n 30 --no-pager
