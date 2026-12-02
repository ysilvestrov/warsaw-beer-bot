#!/usr/bin/env bash
# The repo's full gate in the configuration that was measured green in the cloud sandbox:
# a non-root user with its own HOME, node 24 and python >= 3.12 first on PATH.
#
#   bash scripts/cloud-agent/gate.sh [--only test|typecheck|build]
#
# Runs `npm ci`, then `npm test`, `npm run typecheck`, `npm run build` (--only: `npm ci` plus that
# one step). The last stdout line is `GATE: PASS` or `GATE: FAIL <step>` (`ci`, `test`, `typecheck`,
# `build`, or `preflight` when a refusal below kept anything from running); the exit code is the
# failing step's own code (0 on pass), 2 for usage, 3 for a refusal.
#
# As root (the cloud session) the suite is red for reasons that are not the code: deploy scripts
# refuse root, and root's global git config differs. So as root this script makes an independent
# copy in a fresh directory, hands it to the gate user and runs itself there. The copy lives under
# /opt/wbb-gate, a directory only root can write (setup.sh creates it root:root 0755): root later
# runs `rsync --delete` and `chown -R` through the copy's path, and a path inside a directory the
# gate user can write could be re-pointed by that user between the check and the use. Only the one
# fresh leaf `mktemp -d /opt/wbb-gate/gate.XXXXXX` is handed to the gate user.
# Tests read git state (HEAD, objects), so the copy is a real repository: `git clone --no-hardlinks .`
# (works from an ordinary checkout, a LINKED worktree whose .git is only a pointer file, and a shallow
# clone), then the working tree is laid over it with rsync (uncommitted edits and untracked files are
# tested; `--delete` also drops files deleted in the working tree; .git and node_modules are excluded:
# `npm ci` rebuilds the latter; /.env, /.env.* and /tmp are excluded too: secrets and scratch never
# reach the user that runs dependency scripts). That `--delete` only ever touches the fresh `mktemp -d`
# directory this run created, and is refused unless that directory is absolute and inside /opt/wbb-gate.
# The script deletes nothing else: the copy stays (also after a failed copy), and `gate ran in <dir>`
# goes to stderr. Every failure before the re-run (no gate user, no home, /opt/wbb-gate missing or not
# root's, not a git work tree, mktemp, clone, rsync or chown failing) is exit 3 with `GATE: FAIL
# preflight`. If the re-run ends without a `GATE:` line as its last stdout line (the user switch itself
# failed), the parent prints `GATE: FAIL preflight` and exits non-zero. The child's stdout is streamed live.
# The parent also cross-checks the child's last line against the child's exit code: `GATE: PASS` only
# with 0, `GATE: FAIL ...` only with a non-zero code. A disagreement (a marker the child's code does not
# back) is `GATE: FAIL preflight` as the last stdout line, exit 3, and both values on stderr.
#
# Before any step, stderr names what is being checked: `gate tree: <sha> clean` or `gate tree: <sha> dirty`
# (`git status --porcelain` of the tree the script was started from; `unknown` sha when HEAD cannot be
# read, and a failing `git status` counts as dirty). As root that is the SOURCE tree, read before the copy
# is made, and printed by the parent only: it tells the re-run (through WBB_GATE_TREE_PRINTED=1 in the
# environment it hands over) not to print a second line about the copy. The line is printed once per run;
# a refusal before the steps (including root-mode copy failures) prints none. `clean` means only that
# `git status --porcelain` is empty: gitignored files (extension/node_modules/, dist/, *.db) are still
# copied into the gate copy, except the excluded .env*, tmp/ and the root node_modules.
#
# Refuses (exit 3) when `node -v` is not v24.x or `python3 -V` is below 3.12: it never skips a gate.
#
# Test seams (the environment variables below are read once, here; nothing is ever sourced):
#   WBB_GATE_USER, WBB_GATE_HOME, WBB_GATE_DIR, WBB_GATE_NODE_DIR, WBB_GATE_PYTHON_DIR
set -euo pipefail

GATE_USER="${WBB_GATE_USER:-wbbagent}"
GATE_HOME="${WBB_GATE_HOME:-/home/$GATE_USER}"
GATE_BASE="${WBB_GATE_DIR:-/opt/wbb-gate}"
NODE_DIR="${WBB_GATE_NODE_DIR:-/opt/node24/bin}"
PYTHON_DIR="${WBB_GATE_PYTHON_DIR:-/opt/wbb-python}"

usage() {
  echo "usage: bash scripts/cloud-agent/gate.sh [--only test|typecheck|build]" >&2
  exit 2
}

ARGS=("$@")
ONLY=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --only)
      [ "$#" -ge 2 ] || usage
      case "$2" in test | typecheck | build) ONLY=$2 ;; *) usage ;; esac
      shift 2
      ;;
    *) usage ;;
  esac
done

cd "$(dirname "$0")/../.."

# `<sha> clean|dirty` for the tree this script was started from.
tree_line() {
  local sha state status
  sha=$(git rev-parse HEAD 2> /dev/null) || sha=unknown
  if status=$(git status --porcelain --untracked-files=normal 2> /dev/null) && [ -z "$status" ]; then
    state=clean
  else
    state=dirty
  fi
  echo "$sha $state"
}

refuse() {
  echo "gate: refusing to run: $1" >&2
  echo "GATE: FAIL preflight"
  exit 3
}

PATH="$PYTHON_DIR:$NODE_DIR:$PATH"
export PATH

if [ "$(id -u)" = 0 ]; then
  id "$GATE_USER" > /dev/null 2>&1 || refuse "user $GATE_USER does not exist (run scripts/cloud-agent/setup.sh)"
  [ -d "$GATE_HOME" ] || refuse "the home of $GATE_USER, $GATE_HOME, is missing or not a directory"
  [ -d "$GATE_BASE" ] && [ ! -L "$GATE_BASE" ] && [ "$(stat -c %u "$GATE_BASE" 2>/dev/null)" = 0 ] \
    || refuse "$GATE_BASE is missing, not a directory or not owned by root (run scripts/cloud-agent/setup.sh)"
  git rev-parse --is-inside-work-tree > /dev/null 2>&1 || refuse "$PWD is not a git work tree, so there is nothing to clone"
  source_tree=$(tree_line)
  dir=$(mktemp -d "$GATE_BASE/gate.XXXXXX") || refuse "mktemp could not create a directory under $GATE_BASE"
  # The rsync below uses --delete: it must only ever run on the directory created just above.
  case "$dir" in
    "$GATE_BASE"/?*) ;;
    *) refuse "the copy directory '$dir' is not inside $GATE_BASE; not copying" ;;
  esac
  case "$dir" in /*) ;; *) refuse "the copy directory '$dir' is not an absolute path; not copying" ;; esac
  git clone -q --no-hardlinks . "$dir" || refuse "git clone into $dir failed (the partial copy is left there)"
  rsync -a --delete --exclude=/.git --exclude=/node_modules --exclude=/.env --exclude='/.env.*' --exclude=/tmp ./ "$dir"/ || refuse "rsync into $dir failed (the partial copy is left there)"
  chown -R "$GATE_USER": "$dir" || refuse "chown of $dir to $GATE_USER failed"
  echo "gate tree: $source_tree" >&2
  cd "$dir"
  # The child's stdout goes to the caller live and to a root-owned file next to the copy, whose last
  # line must be the child's `GATE:` marker.
  out="$dir.out"
  set +e
  runuser -u "$GATE_USER" -- env "HOME=$GATE_HOME" "PATH=$PATH" WBB_GATE_TREE_PRINTED=1 bash scripts/cloud-agent/gate.sh ${ARGS[@]+"${ARGS[@]}"} | tee "$out"
  rc=${PIPESTATUS[0]}
  set -e
  echo "gate ran in $dir" >&2
  last=$(tail -n 1 "$out" 2>/dev/null || true)
  case "$last" in
    "GATE: PASS")
      if [ "$rc" -ne 0 ]; then
        echo "gate: the re-run printed '$last' but exited $rc; not trusting the marker" >&2
        echo "GATE: FAIL preflight"
        exit 3
      fi
      ;;
    "GATE: FAIL"*)
      if [ "$rc" -eq 0 ]; then
        echo "gate: the re-run printed '$last' but exited 0; not trusting the marker" >&2
        echo "GATE: FAIL preflight"
        exit 3
      fi
      ;;
    *)
      echo "GATE: FAIL preflight"
      [ "$rc" -ne 0 ] || rc=3
      ;;
  esac
  exit "$rc"
fi

node_v=$(node -v 2>/dev/null || true)
case "$node_v" in v24.*) ;; *) refuse "node is '$node_v', need v24.x" ;; esac
py_v=$(python3 -V 2>&1 || true)
py_v=${py_v#Python }
py_major=${py_v%%.*}
py_rest=${py_v#*.}
py_minor=${py_rest%%.*}
case "$py_major.$py_minor" in
  *[!0-9.]* | '' | . | .* | *.) refuse "python3 is '$py_v', need >= 3.12" ;;
esac
if [ "$py_major" -lt 3 ] || { [ "$py_major" -eq 3 ] && [ "$py_minor" -lt 12 ]; }; then
  refuse "python3 is '$py_v', need >= 3.12"
fi

run_step() {
  local name=$1
  shift
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "GATE: FAIL $name"
    exit "$rc"
  fi
}

if [ "${WBB_GATE_TREE_PRINTED:-}" != 1 ]; then echo "gate tree: $(tree_line)" >&2; fi

run_step ci npm ci
if [ -z "$ONLY" ] || [ "$ONLY" = test ]; then run_step test npm test; fi
if [ -z "$ONLY" ] || [ "$ONLY" = typecheck ]; then run_step typecheck npm run typecheck; fi
if [ -z "$ONLY" ] || [ "$ONLY" = build ]; then run_step build npm run build; fi
echo "GATE: PASS"
