#!/usr/bin/env bash
# Classifies a pull request by its changed paths (one per line on stdin): `decisions-only` when
# there is at least one path and every path is a decision file, `full` otherwise. CI runs only the
# decision-file lint for a decisions-only PR: its tests, builds and image exercise code the PR
# does not touch. The name pattern is the one the schema gives a decision file
# (src/domain/decision-file.ts); anything else under decisions/ (the README, a subdirectory) is `full`.
# This is a saving, not a lock: the service proves "decisions only" itself from GitHub before it
# executes a decision (src/data-agent/merge-proof.ts).
set -euo pipefail

# Reads to the end even after the answer is known: the producer (`git diff` in a pipeline under
# `set -o pipefail`) must never meet a closed pipe, or a large PR would fail the step with SIGPIPE.
seen=0
other=0
while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  seen=1
  if ! [[ "$path" =~ ^decisions/[0-9]{4}-[0-9]{2}-[0-9]{2}-pin-[0-9]+\.json$ ]]; then other=1; fi
done
if [ "$seen" = 1 ] && [ "$other" = 0 ]; then echo decisions-only; else echo full; fi
