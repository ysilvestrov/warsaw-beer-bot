#!/usr/bin/env bash
# Classifies a pull request by its changed paths (one per line on stdin): `no-code` when there is
# at least one path and every path is one of
#   - a decision file: decisions/<id>.json with an id of DECISION_ID_RE (src/domain/decision-file.ts);
#   - a design document: docs/superpowers/**/*.md;
#   - PLAN.md;
# `full` otherwise. CI runs only the decision-file lint for a no-code PR: its tests, builds and image
# exercise code the PR does not touch. Nothing the tests or the image read may be added here: other
# documents are tested (docs/agent/triage-fixer.md) or published (docs/extension-install-uk.md).
# git quotes a path with unusual characters ("docs/..."), so such a path is `full`.
# This is a saving, not a lock: the service proves "decisions only" itself from GitHub before it
# executes a decision (src/data-agent/merge-proof.ts), and every push to main runs in full.
set -euo pipefail

no_code='^(decisions/[0-9]{4}-[0-9]{2}-[0-9]{2}-(pin-[0-9]+|remap-(0|[1-9][0-9]*)-[1-9][0-9]*|release-(0|[1-9][0-9]*))\.json|docs/superpowers/.+\.md|PLAN\.md)$'

# Reads to the end even after the answer is known: the producer (`git diff` in a pipeline under
# `set -o pipefail`) must never meet a closed pipe, or a large PR would fail the step with SIGPIPE.
seen=0
other=0
while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  seen=1
  if ! [[ "$path" =~ $no_code ]]; then other=1; fi
done
if [ "$seen" = 1 ] && [ "$other" = 0 ]; then echo no-code; else echo full; fi
