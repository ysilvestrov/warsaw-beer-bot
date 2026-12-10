---
name: detent-design-spec
description: Use when writing an architectural design spec for a change, from retelling the task to handing the spec to the owner for approval. Covers the owner section, the estimate game, probes, the claim → evidence table and the spec review.
---

# Writing a design spec

The format is in `spec-format.md` next to this file. Read it before writing.

Write the spec in the `language` from `detent.json`, section names, field names, status values
and premise tags included (`spec-format.md` → "Language"). Save it under
`<specsDir>/<YYYY-MM>/`.

## Order of work

1. **Estimate game, first half.** Retell the task in your own words and ask the owner for their
   size estimate (XS–XL, scale in `spec-format.md`). Do not name yours or hint at it. With
   Superpowers, this question ends your first message.
2. **Probes.** Before writing a premise as fact, check it: reproduce, measure, run the tool.
   Each premise gets a tag: owner requirement, probe (pointing at the probe in the body), or
   inference.
3. **Estimate game, second half.** Once the approach is chosen and before writing, give your
   estimate with a breakdown and the cheaper option, if there is one, with what it loses. A
   divergence of ≥ 2 sizes from the owner's: stop and analyse it with the owner; record the
   outcome under "Estimate".
4. **Write the spec**: header, owner section, body, per `spec-format.md`.
5. **Claim → evidence table.** One row per place the system records something as fact. A row
   whose evidence is a counter, an assumption about external data or "it has always been so"
   is weak: probe it now, or drop the claim.
6. **Builder check** (with Superpowers): run its builder check on the written spec. Settle what
   is already answered or minor yourself; put what only the owner can answer into "Questions for
   the owner". More than three such questions means the spec is not ready: ask the owner before
   the cross-review, in one message.
<!-- detent:run spec begin -->
7. **Commit, then cross-review.** In Codex, call `cross_review` on server `detent` with
   `{author:"codex",kind:"spec",path,revision:"HEAD"}`, where path is the committed spec's
   repository-relative path. Take the marker and report from the completed response.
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
   Follow `detent-cross-review` for failures.
   In Antigravity, run `npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>`
   per `detent-cross-review` (--author agy on Gemini, --author claude on Claude).
   Fix or reject each finding with a reason. Put the returned `Spec-review:` line in the header
   (fill in fixed / rejected) and the decision table in the last section. Set the status to
   "awaiting approval", commit, and hand the spec to the owner. If review failed, tell the owner.
<!-- detent:run spec end -->
8. **Amendments** after approval follow `spec-format.md` → "Amendments"; they do not rerun the
   review.
9. **After the last PR of the change is merged**, add "Actual: <size>, <n> PRs, <m> tasks" to
   the estimate.
