# Contributing

Thanks for helping. This file lists what a pull request from a fork needs to be mergeable.
The project's own process docs are mostly in Ukrainian; the links below say where to look.

## Allow edits by maintainers

Enable **"Allow edits by maintainers"** on your pull request (the checkbox in the right-hand
column of the PR page; you can turn it on after opening the PR too).

Why: before merging, the maintainer often makes a one-line fix in your branch — the status line
of your design spec, a link to an issue, a merge conflict. With the option on, that is one push.
Without it, the fix becomes a separate pull request after yours is merged.

**CI enforces it.** The required check `ci` includes a job `maintainer-edits`, which is red on a
pull request from a personal fork while the option is off. After you enable it, press
**"Re-run failed jobs"** on the failed run (or push a commit): toggling the option does not
re-run anything by itself.

**What the option grants.** On a fork that contains GitHub Actions workflows — every fork of this
repository does — GitHub calls it "Allow edits and access to secrets by maintainers": maintainers
can also edit the fork's workflows, and through them reach the fork's Actions secrets. Keep no
secrets in your fork. If you cannot grant this, say so in the pull request; the maintainer can
still merge it and ask for fixes in review comments instead.

A fork owned by an **organization** cannot offer the option at all; the check lets such pull
requests through with a notice.

## Design specs: approved by the merge

If your change needs a design spec (`docs/superpowers/specs/<YYYY-MM>/…`, process in `CLAUDE.md`),
leave its status as **"чекає на затвердження"** (awaiting approval). The maintainer approves a
contributor's spec by merging the pull request and, right before merging, changes the status
line to "затверджено мерджем PR #<n>" in your branch — this is the push the option above is for.
Do not mark your own spec approved.

## Before you open the pull request

- The gate is green: `npm test && npm run typecheck` (and the same in `extension/` for extension
  changes). Tests run through `npm test`; see "Test invocation" in `CLAUDE.md`.
- Behaviour changes update `spec.md` in the same pull request.
- Browser extension changes that a user can notice update `docs/extension-install-uk.md` and
  `docs/extension-install-en.md`, and add a user-facing line to `extension/CHANGELOG.md` (rules in
  its header: describe what the user sees, never the code).
- A new shop adapter follows `docs/adapter-authoring.md`.
- The description carries the cross-review marker (`Cross-review: …`) from
  `npx -y @ysilvestrov/detent cross-review --author <you>` — a review by a model of another family
  than the one that wrote the change (rule 6 of the detent block in `CLAUDE.md`).
