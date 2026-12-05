#!/usr/bin/env bash
# Merge-deploy — the DB snapshots behind the rollback window.
# Spec: docs/superpowers/specs/2026-09/2026-09-30-merge-deploy-design.md (P1–P3).
#
# In production this runs as warsaw-beer-bot through the existing
# `(warsaw-beer-bot) NOPASSWD: /usr/bin/bash -lc *` rule, so everything it
# writes is owned by the bot user and lives next to bot.db, outside rsync's
# reach (/var/lib, not /opt). Installed as /usr/local/bin/wbb-db-snapshot.
#
#   db-snapshot.sh snapshot <db> <out.db>      VACUUM INTO + <out.db>.sha256
#   db-snapshot.sh post <db> <out-dir>         file copy of db, -wal, -shm (bot STOPPED)
#   db-snapshot.sh mark-rollback <x-pre.db>    rename to x-rollback-pre.db, print it
#   db-snapshot.sh mark-unverified <x-pre.db>  rename to x-unverified-pre.db, print it
#   db-snapshot.sh unmark <x-*-pre.db>         rename a marked one back to x-pre.db, print it
#   db-snapshot.sh discard <x-pre.db>          delete an UNMARKED pre snapshot
#   db-snapshot.sh restore <snap.db> <db>      verify sha256, atomic replace, drop -wal/-shm
#   db-snapshot.sh prune <dir> <keep>          keep the newest <keep> settled *-pre.db
#
# Exit: 0 ok, 1 refused or failed (reason on stderr), 64 usage.
set -euo pipefail

usage() { echo "usage: db-snapshot.sh snapshot|post|mark-rollback|mark-unverified|unmark|discard|restore|prune ..." >&2; exit 64; }
die() { echo "db-snapshot: $*" >&2; exit 1; }

# P1: VACUUM INTO, never the backup API. The backup API restarts on every
# foreign write; against a steady writer it finished only when the writer
# stopped (18.5 s in the probe). VACUUM INTO runs inside ONE read transaction,
# so it is one point in time and cannot be starved.
# The target is spliced into SQL, so a quote in it is refused, not escaped.
cmd_snapshot() {
  local db="$1" out="$2" tmp
  case "$out" in *"'"*) die "refusing a path containing a quote: $out" ;; esac
  [ -f "$db" ] || die "no database at $db"
  [ ! -e "$out" ] || die "refusing to overwrite $out"
  mkdir -p "$(dirname "$out")"
  tmp="$out.partial"
  rm -f "$tmp"
  if ! sqlite3 "file:${db}?mode=ro" "VACUUM INTO '${tmp}'"; then
    rm -f "$tmp"
    die "VACUUM INTO failed for $db"
  fi
  sha256sum < "$tmp" | cut -d' ' -f1 > "$out.sha256"
  mv "$tmp" "$out"
  echo "$out"
}

# The bot is STOPPED when this runs (rollback step 3), so a plain file copy is
# consistent, and -wal holds the writes that exist nowhere else.
cmd_post() {
  local db="$1" dir="$2" f
  [ -f "$db" ] || die "no database at $db"
  [ ! -e "$dir" ] || die "refusing to overwrite $dir"
  mkdir -p "$dir"
  for f in "$db" "$db-wal" "$db-shm"; do
    if [ -f "$f" ]; then
      cp -p "$f" "$dir/" || die "copy of $f failed"
    fi
  done
  echo "$dir"
}

# An unmarked *-pre.db is what prune may delete. A marked one is evidence a
# human has to look at: `rollback` (marked BEFORE the restore, so a rollback
# that dies half-way never leaves it unmarked) or `unverified` (R2/R3: the
# deploy is live, but nobody watched its window to the end).
is_unmarked_pre() {
  case "$1" in
    *-rollback-pre.db|*-unverified-pre.db) return 1 ;;
    *-pre.db) return 0 ;;
    *) return 1 ;;
  esac
}

cmd_mark() {
  local pre="$1" tag="$2" marked
  is_unmarked_pre "$pre" || die "not an unmarked pre snapshot: $pre"
  [ -f "$pre" ] || die "no snapshot at $pre"
  [ -f "$pre.sha256" ] || die "no checksum for $pre"
  marked="${pre%-pre.db}-${tag}-pre.db"
  mv "$pre" "$marked"
  mv "$pre.sha256" "$marked.sha256"
  echo "$marked"
}

# The image deployer's resolved incident (plan 2026-10-21 b2-core, Task 3): the human closed it, so
# the evidence goes back to ordinary retention and prune counts it again. Exactly one rename pair or
# none: everything is checked before the first mv, and nothing existing is ever overwritten.
cmd_unmark() {
  local marked="$1" pre want got
  case "$marked" in
    *-rollback-pre.db) pre="${marked%-rollback-pre.db}-pre.db" ;;
    *-unverified-pre.db) pre="${marked%-unverified-pre.db}-pre.db" ;;
    *) die "not a marked pre snapshot: $marked" ;;
  esac
  [ -f "$marked" ] || die "no snapshot at $marked"
  # A run killed between the two renames below left only the snapshot to move: finish it — when the
  # checksum already moved is this snapshot's (#905 AI review), never a stray one.
  if [ ! -e "$marked.sha256" ] && [ -f "$pre.sha256" ] && [ ! -e "$pre" ]; then
    want=$(tr -d '[:space:]' < "$pre.sha256")
    got=$(sha256sum < "$marked" | cut -d' ' -f1)
    [ "$want" = "$got" ] || die "$pre.sha256 is not the checksum of $marked; nothing was renamed"
    mv "$marked" "$pre"
    echo "$pre"
    return 0
  fi
  [ -f "$marked.sha256" ] || die "no checksum for $marked"
  [ ! -e "$pre" ] && [ ! -e "$pre.sha256" ] || die "refusing to overwrite $pre"
  # The checksum first (#905 AI review): a kill between the renames leaves the snapshot under its
  # marked name, which prune never deletes, and the next unmark finishes the move (above). A failed
  # second rename puts the first one back.
  mv "$marked.sha256" "$pre.sha256" || die "could not rename $marked.sha256; nothing was renamed"
  if ! mv "$marked" "$pre"; then
    mv "$pre.sha256" "$marked.sha256" || die "unmark half done: $marked has its checksum at $pre.sha256"
    die "could not rename $marked; nothing was renamed"
  fi
  echo "$pre"
}

# R9: a snapshot taken for a deploy that never happened (trial refusal) is
# not a settled deploy; prune must not count it among the newest N.
cmd_discard() {
  is_unmarked_pre "$1" || die "refusing to discard anything but an unmarked pre snapshot: $1"
  rm -f "$1" "$1.sha256"
  echo "discarded $1"
}

# P2: litestream picks a replaced file up by itself (no `litestream reset`),
# PROVIDED no stale -wal/-shm is left next to it. P3: a temp file in the same
# directory + mv is atomic and needs no chown when run as the bot user.
cmd_restore() {
  local snap="$1" db="$2" want got tmp
  [ -f "$snap" ] || die "no snapshot at $snap"
  [ -f "$snap.sha256" ] || die "no checksum for $snap"
  want=$(tr -d '[:space:]' < "$snap.sha256")
  got=$(sha256sum < "$snap" | cut -d' ' -f1)
  [ "$want" = "$got" ] || die "checksum mismatch for $snap: want $want, got $got"
  tmp="$db.restore-partial"
  cp "$snap" "$tmp"
  # The replaced file's ACL goes with it, entry for entry. The data-agent's write on bot.db is a POSIX
  # ACL entry whose mask shows as the group bits: a fresh copy is created with the snapshot's mode, its
  # inherited ACL masked, and `apply` would refuse db_not_writable after every restore (plan 2026-12-05
  # stage 3a harness). Copying only the mode (chmod --reference) would set the mask for EVERY inherited
  # entry, one of the directory's default ACL the live file never carried included (AI review round 1,
  # finding 5); --set-file replaces the copy's whole ACL with the live one. Without the acl tools the
  # mode is all this script can copy (the installer, which needs them, cannot have run here).
  if [ -e "$db" ]; then
    if command -v getfacl > /dev/null 2>&1 && command -v setfacl > /dev/null 2>&1; then
      # A failed copy leaves no snapshot contents behind under the staging name (AI review round 2,
      # finding 13): that one file goes, the live database stays.
      if ! getfacl -cp "$db" | setfacl --set-file=- "$tmp"; then
        # The diagnostic must come out even when the staged copy cannot be removed either.
        rm -f -- "$tmp" || echo "db-snapshot: could not remove $tmp either" >&2
        die "could not copy the ACL of $db onto the restored copy; $db was not replaced"
      fi
    else
      chmod --reference="$db" "$tmp"
    fi
  fi
  mv -f "$tmp" "$db"
  rm -f "$db-wal" "$db-shm"
  echo "restored $db from $snap"
}

# Settled pre snapshots only. A rollback pair is evidence a human has to
# reconcile; this script never deletes one. Names start with a UTC stamp, so
# byte order is chronological.
cmd_prune() {
  local dir="$1" keep="$2" all=() listing f i n
  case "$keep" in ''|*[!0-9]*) die "keep must be a non-negative integer: $keep" ;; esac
  [ "$keep" -ge 1 ] || die "keep must be at least 1"
  [ -d "$dir" ] || return 0
  listing=$(find "$dir" -maxdepth 1 -type f -name '*-pre.db' ! -name '*-rollback-pre.db' ! -name '*-unverified-pre.db' | LC_ALL=C sort) \
    || die "cannot list $dir"
  while IFS= read -r f; do
    if [ -n "$f" ]; then all+=("$f"); fi
  done <<< "$listing"
  n=${#all[@]}
  i=0
  while [ "$i" -lt $(( n - keep )) ]; do
    rm -f "${all[$i]}" "${all[$i]}.sha256"
    echo "pruned ${all[$i]}"
    i=$((i + 1))
  done
}

[ $# -ge 1 ] || usage
sub=$1
shift
case "$sub" in
  snapshot)      [ $# -eq 2 ] || usage; cmd_snapshot "$@" ;;
  post)          [ $# -eq 2 ] || usage; cmd_post "$@" ;;
  mark-rollback)   [ $# -eq 1 ] || usage; cmd_mark "$1" rollback ;;
  mark-unverified) [ $# -eq 1 ] || usage; cmd_mark "$1" unverified ;;
  unmark)          [ $# -eq 1 ] || usage; cmd_unmark "$1" ;;
  discard)         [ $# -eq 1 ] || usage; cmd_discard "$1" ;;
  restore)       [ $# -eq 2 ] || usage; cmd_restore "$@" ;;
  prune)         [ $# -eq 2 ] || usage; cmd_prune "$@" ;;
  *)             usage ;;
esac
