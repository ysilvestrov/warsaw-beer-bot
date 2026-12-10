---
name: detent-cross-review
description: Use when a design spec is committed and about to go to the owner, or when the gate is green, the branch is rebased and a PR is about to be opened.
---

# Cross-review: the reviewer is not the author

A model of another family reviews the work before the owner sees it. Detent picks the reviewer
and checks that its model family differs from yours; you tell it who you are.

## Who you are

<!-- detent:run author begin -->
<!-- detent:author begin -->
In Codex, declare author:"codex" in the MCP arguments below.
In Antigravity on a Gemini model, pass --author agy; on a Claude model, pass --author claude.
The author identifies the model family that wrote the work, not the host application.
<!-- detent:author end -->
<!-- detent:run author end -->

## When

- **A spec**: it is committed and is about to go to the owner for approval.
- **A PR**: the gate is green, the branch is rebased on `baseBranch` from `detent.json`, the
  working tree is clean, and the PR is about to be opened.

Once per PR or spec. Not after fixes in an open PR, not after amendments to an approved spec.

`detent pr-review` in CI does not replace this review: it complements it on every push.

A PR that changes only documentation is not reviewed: put `Cross-review: skipped (docs-only)` in
its description.

## Run

<!-- detent:run review begin -->
### Codex (CLI, Desktop, and IDE)

Call the single tool `cross_review` on server `detent`. Default examples when no refs are requested:

- Spec: `{author:"codex",kind:"spec",path,revision:"HEAD"}`, with the committed spec's repository-relative path.
- Code: `{author:"codex",kind:"code",base,head:"HEAD"}`, with base defaulting to `baseBranch` in `detent.json`.

Use requested refs unchanged in Codex MCP arguments: a requested spec commit goes in `revision`, and requested code refs go in `base` and `head`. Only unspecified revision/head default to `HEAD`; unspecified base defaults to `baseBranch` from `detent.json`. These examples are defaults, not fixed refs.

Codex CLI, Desktop, and IDE use the shared project MCP grant. Call the tool when available.
If the tool is missing, pause the review. Have the operator run setup in this checkout with
`detent install --agents --hosts codex-cli` for CLI or
`detent install --agents --hosts codex-desktop` for Desktop. For IDE, use one of those supported
setup routes for the shared project grant. The readiness target covers the selected CLI or Desktop
context. IDE readiness remains unverified. After successful setup, refresh the requesting client:
start a new Codex session in the same checkout. If the tool is still missing, report that it is
unavailable. If access is denied, respect the host decision and report the reason to the operator.
In both cases, leave the review pending. No shell fallback (including Node or npx) and no automatic
paid retry.

### Antigravity (CLI only)

```
npx -y @ysilvestrov/detent cross-review --author <id>
npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>
```

Use --author agy on Gemini or --author claude on Claude. Run in the background and wait for
completion (up to 15 minutes). For reviewer selection, pass --author and omit --reviewer. The CLI
chooses an eligible reviewer of another family and falls back when one fails. Progress, errors and `Report: <path>`
go to stderr. Take the marker after `PR marker: ` or `Spec marker: ` from stdout.
These background, stderr and exit-code instructions apply only to Antigravity's CLI.
<!-- detent:run review end -->

If `agy` fails with `unknown model "<m>"`, its pinned model is gone: set `models.agy` in
`detent.json` (`agy models` lists the ids it takes) and run again, still with `--author` only.

## Triage

Read the report. Handle each finding as a review comment: fix it, or reject it with a reason.
Never apply a finding blindly.

Then fill in `<f> fixed, <r> rejected` in the marker and record the decisions in a table, written
in the `language` from `detent.json`:

- **PR**: the marker (`Cross-review: …`) and the decision table go into the PR description.
- **Spec**: the marker (`Spec-review: …`) goes into the spec's header, the decision table into its
  spec review section (format in the `detent-design-spec` skill, `spec-format.md`).

The report is not committed, so the table is the only trace of the review.

<!-- detent:run protocol begin -->
## Results by host

### Codex MCP

For status=completed, take the marker and report from the completed response, then triage as
above. Completed means a valid report was received; findings still need decisions.
Coverage status diff-only means a changed file's full text did not fit the 1 MiB payload: the
reviewer saw only its diff hunks, so checks needing the whole file are not-verified. The marker
then ends with (diff-only: N); tell the human the review was partial for those files.
For failed or needs-action, report the reason to the human without inventing a successful marker.
No automatic paid retry: after timeout, abort, cancellation, disconnect or uncertain transport,
the provider outcome may be indeterminate and billing may continue. Ask the human for an explicit
retry before starting another paid review. No shell fallback after any MCP result.

### Antigravity CLI exit codes

- **0**: reviewed; triage as above.
- **5**: all eligible reviewers failed or one timed out (timeout stops the chain). Copy the
  printed failed marker as is and explicitly tell the human why the review failed. It does not
  block the PR or spec; the ordinary review remains the gate.
- **2**: usage/configuration error; no review or marker. Fix the cause and run again.
- **3**: nested review (`CROSS_REVIEW_ACTIVE=1`); do not run a review from inside a review.
<!-- detent:run protocol end -->
