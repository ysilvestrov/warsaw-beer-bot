#!/usr/bin/env bash
# Pasted into the cloud environment's "Setup script" field (root, Ubuntu 24.04, cached by the
# platform). It must NOT be run on the bot's host: it refuses when /etc/wbb-data-agent or
# /opt/warsaw-beer-bot exists.
#
# Gives the sandbox what `bash scripts/cloud-agent/gate.sh` needs:
#   - sqlite3, rsync, xz-utils (about 11 test files spawn sqlite3/rsync);
#   - Node 24 in /opt/node24 (the image has 20/21/22; package.json wants >=24), sha256-checked;
#   - /opt/wbb-python/python3 -> python 3.13 (else 3.12): the image's default python3 is 3.11;
#   - the user `wbbagent` (own home, /bin/bash, no password, no sudo): the gate runs as it.
# Idempotent: a second run changes nothing and exits 0.
#
# WBB_HOST_ROOT is for tests only: every path is taken under it.
set -euo pipefail

R="${WBB_HOST_ROOT:-}"

if [ -e "$R/etc/wbb-data-agent" ] || [ -e "$R/opt/warsaw-beer-bot" ]; then
  echo "setup: refusing to run: this looks like the bot host (/etc/wbb-data-agent or /opt/warsaw-beer-bot exists)" >&2
  exit 1
fi

if [ -e "$R/usr/bin/python3.13" ]; then
  PYTHON=/usr/bin/python3.13
elif [ -e "$R/usr/bin/python3.12" ]; then
  PYTHON=/usr/bin/python3.12
else
  echo "setup: neither /usr/bin/python3.13 nor /usr/bin/python3.12 exists; the gate needs python >= 3.12" >&2
  exit 1
fi

# An existing /opt/node24 that is not v24 is never extracted over.
if [ -e "$R/opt/node24/bin/node" ]; then
  case "$("$R/opt/node24/bin/node" -v 2>/dev/null || true)" in
    v24.*) ;;
    *)
      echo "setup: /opt/node24/bin/node exists but does not report v24.x; refusing to extract over it" >&2
      exit 1
      ;;
  esac
fi

apt-get update
apt-get install -y sqlite3 rsync xz-utils

# Node 24, only when /opt/node24 does not already hold it.
case "$("$R/opt/node24/bin/node" -v 2>/dev/null || true)" in
  v24.*) ;;
  *)
    base=https://nodejs.org/dist/latest-v24.x
    sums=$(curl -fsSL "$base/SHASUMS256.txt")
    tarball=$(printf '%s\n' "$sums" | awk '/linux-x64\.tar\.xz$/ {print $2}')
    work=$(mktemp -d)
    curl -fsSL "$base/$tarball" -o "$work/node24.tar.xz"
    (cd "$work" && printf '%s\n' "$sums" | grep " $tarball\$" | sed "s# $tarball# node24.tar.xz#" | sha256sum -c -)
    mkdir -p "$R/opt/node24"
    tar -xJf "$work/node24.tar.xz" -C "$R/opt/node24" --strip-components=1
    # $work is left in place: nothing here deletes anything.
    ;;
esac

mkdir -p "$R/opt/wbb-python"
ln -sfn "$PYTHON" "$R/opt/wbb-python/python3"

if ! id wbbagent > /dev/null 2>&1; then
  useradd --create-home --shell /bin/bash wbbagent
fi

"$R/opt/node24/bin/node" -v
