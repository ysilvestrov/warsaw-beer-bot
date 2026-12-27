AGENTS.md

Purpose

This repository uses Codex primarily for:

- bug fixing
- debugging
- implementing small requested features
- writing tests
- making narrowly scoped improvements

Codex is not expected to redesign the system, rewrite major components, or introduce new architectural patterns unless explicitly requested.

---

Project Specification

Before making changes, always read:

- "spec.md"

Documented solutions live under `docs/solutions/` with YAML frontmatter (`module`, `tags`, `problem_type`) and capture past bugs, workflow issues, and implementation patterns. `CONCEPTS.md` defines shared project vocabulary. These are relevant when implementing or debugging in documented areas.

The project specification is maintained in OpenSpec format and is the primary source of truth for expected behavior.

Design documents and implementation plans live under `docs/superpowers/specs/<YYYY-MM>/` and `docs/superpowers/plans/<YYYY-MM>/`, organized into monthly subfolders (e.g. `specs/2026-07/2026-07-12-<topic>-design.md`). Place new documents in the current month's subfolder; the newest document is the latest file in the newest month folder. The top level of `specs/`/`plans/` holds only month folders.

If implementation details and assumptions conflict with "spec.md", follow "spec.md".

Do not introduce behavior that contradicts the specification.

---

Change Scope

Keep changes strictly limited to the user's request.

When fixing a bug:

- identify the root cause
- implement the smallest safe fix
- avoid unrelated refactoring
- avoid opportunistic cleanup
- avoid changing public behavior unless required by the bug

When implementing a feature:

- implement only the requested functionality
- avoid extending scope beyond the request
- avoid adding speculative future abstractions

When changing the browser extension:

- update the extension changelog as part of the same change, following the
  Extension Changelog rules below
- update `docs/extension-install-uk.md` in the same change if a user would see
  the difference (a new supported shop, an option, a popup button, new badge
  behaviour, a change to the install or update flow)

---

Extension Changelog

`extension/CHANGELOG.md` is user-facing copy, not engineering notes. It is
rendered to the public changelog page, and it is the entire content of the
release announcement the bot sends to extension users when a new version reaches
the Chrome Web Store (#379). Someone who does not read code reads every line you
put there.

Write each entry for the person using the extension:

- Lead with the symptom they would have noticed — a badge that did not appear, a
  button that did nothing, a beer filed under the wrong brewery — then say what
  it does now.
- Name things as the interface names them ("Sync my check-ins", the white-circle
  badge, the options page), not as the code names them. Selectors, adapters,
  observers, service workers, parse stages and cache entries are our vocabulary,
  not theirs.
- If a change has no effect a user could notice — test infrastructure, a
  dependency bump, a refactor — it does not belong in the changelog at all.
  Delete the line; do not reword it. The git history already records it.
- One entry per user-visible change, under `## [Unreleased]`, newest section on
  top.

A single entry must not pair a real fix with an invisible one. This line shipped
in 0.16.0 and is the example to avoid:

> Made Piwne Mosty card discovery independent of selector scoping when its
> catalog grid is replaced, and upgraded the extension test environment to jsdom
> 30 with state-based re-badge assertions.

It went out in a release announcement. The first half describes a real fix in
code vocabulary; the second half describes nothing a user can perceive. Rewritten
and trimmed to one sentence:

> Fixed badges not appearing on Piwne Mosty listings after the shop redraws its
> catalog — for example when you filter it or move between pages.

The same rules are in the header comment of `extension/CHANGELOG.md` and in
`CLAUDE.md`. They are repeated because a changelog line is written by one change
and reread only at the release cut, which is how the line above survived review.

---

Releasing the Extension

Publishing to the Chrome Web Store is a maintainer action; do not run it unless
asked. If you do, the ordering in `docs/extension-release.md` is load-bearing:
**merge the release PR into `main` before running `npm run release:store`.**
Google can publish a submitted version in under an hour, and once it is live the
next announcement tick sends users a link to the changelog page — which is built
from `main`. Submitting before the merge sends a link to a page that does not yet
list the version being announced. (The store package is byte-identical either
way; the announcement is not.)

---

Orphan-Triage Issues

Issues labelled `orphan-triage` are not ordinary tickets: each one owns a set of rows in the
production database. `enrich_failures.issue_number` links every triaged orphan to the issue whose fix
would rescue it. A row is unlocked by its own proof — an applied `rescued` verdict under that issue —
within the hour and whatever the issue's state; closing the issue unlocks nothing (design:
`docs/superpowers/specs/2026-12/2026-12-26-per-row-unlock-design.md`).

So when you split an `orphan-triage` issue into sub-issues, or supersede it with a narrower one,
remap its rows in the same change:

```
sudo -u warsaw-beer-bot bash -lc "sqlite3 /var/lib/warsaw-beer-bot/bot.db \
  \"UPDATE enrich_failures SET issue_number = <sub>, unrescued_at = NULL, unrescued_issue = NULL WHERE beer_id IN (<ids>)\""
```

The same `UPDATE` clears the `unrescued` marker: the marker names a (verdict, issue) pair, and a
foreign marker on a row of the new issue is a false line in the status (`unrescuedRows`). It no
longer stops the probe (#1087), and `apply` replaces it with the first verdict on that row.

Move only the rows the sub-issue actually covers, one row at a time in judgement — never a blanket
`WHERE issue_number = <parent>` sweep onto a single child. A row whose sub-issue you cannot name
stays on the parent; a wrong link is worse than no link, because the row will wait for an unrelated
issue's fix.

Leave `review_class` alone while remapping. The class says what kind of defect this is; the issue
number says who fixes it. Changing both at once is how a verdict loses its evidence.

The autonomous agent that fixes and decomposes these issues follows `docs/agent/triage-fixer.md`;
it applies its own verdicts through the data-agent's `apply` (stage 3a) but does not remap rows, it
only proposes the split in a comment.

## Decisions by merge: a human decides, automation executes

Design: `docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md`. The owner keeps
the *decision*, not the typing of commands on the host. Any operation that writes to production on
an agent's behalf must reference a recorded approval, and the approval is **a merged PR and nothing
else** — a closed PR, a reaction, a label or a comment is not consent; a comment means "do it
differently". A curated pin travels as a file `decisions/<id>.json`: the PR that carries it carries
nothing else, its description names the source beer with every tap spelling and the target beer,
and after the merge the data-agent service executes it with `decide` once every detail still
matches the current state. `decide` is called by the next run of the triage-fixer agent, and only
for the agent's **own** merged decision PRs; a decision file someone else put on `main` (the owner
or another session) is valid consent for the service, but nothing calls it: until that is built, a
session with the service token runs `npm run -s data-agent -- decide --id <id>`
(`docs/data-agent.md` §5.1), or the file stays unexecuted. `decisions/` holds at most one file per
beer row (`decisions:lint`). A merged file is standing consent while it is on `main`: to revoke,
undo the pin and delete the file by a PR of its own. When proposing a new automated operation that
writes to production, do not say "leave it to a human" — design how it runs against a merged
approval.

The second kind of decision is a **remap** of `orphan-triage` rows (design:
`docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md`): a file
`decisions/<date>-remap-<from>-<to>.json` names the rows (1–20) that move from issue `<from>` to the
issue whose fix will rescue them. The triage-fixer agent proposes it when it decomposes an issue, and
creates an empty child issue itself when no issue has the mechanism yet; `decide` moves the rows after
the merge, all or none, clearing the `unrescued` marker and never touching `review_class` — the same
rules as the manual recipe in `CLAUDE.md` ("Декомпозиція `orphan-triage` issue"), which stays for moves
a human makes. `decisions:lint` allows one remap per row and source issue and no cycle of remaps for a
row: a reverse remap deletes the forward file, which would otherwise move the row back as standing
consent.

The third kind is a **release** (design: `docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md`): a
file `decisions/<date>-release-<from>.json` lets rows (1–20) leave issue `<from>` (`0`: rows without an
issue) as the owner's answer to each: `not_on_untappd` ("no, a different beer": looked up about monthly),
`keep` (a real defect with no live beer) or, only from `0`, `retry` (one free lookup). While such an answer
stands (`enrich_failures.decision_id`) the daily triage does not reclassify the row. A remap may start from
`0` too. A release out of an issue counts as a move to `0` in the cycle check, so a remap that brings the
row back deletes the release file.

Once a week Claude proposes such answers in one PR, the **weekly pack** (branch `claude/decisions-<date>`, up to 20
rows, `docs/agent/triage-fixer.md` section 10в); the owner's merge is consent to every row. Until the pack is
executed, do not pin, remap or triage the rows and issues it names.

By hand, `npm run pin-match` runs only as the bot's user from the deployed checkout
(`sudo -n -u warsaw-beer-bot bash -lc "cd /opt/warsaw-beer-bot && npm run pin-match -- …"`): the
operator cannot read `/etc/warsaw-beer-bot/.env`, so from one's own checkout the command dies in
`loadEnv`.

---

Adjudicating an issue's rows

Before closing a `parser_bug` or `matcher_bug` issue, every row that names it must leave the
fix in a known state. The replay you already have to run is the evidence; record it instead
of letting it die with the session.

Run it in two steps. `npm run adjudicate -- --issue <n>` does the live probing: it checks a
canary search before and after the run, touches nothing in the database, and prints a
verdict file. Then `npm run adjudicate -- --apply <file>` does the writing: it never touches
the network, re-checks each verdict against the row's current state, and writes markers in
a single transaction.

If the canary fails on either side of the probe, the whole run is discarded rather than kept
in part — the tool refuses to write anything for that run, so a partial set of markers can
never exist.

Each row ends in exactly one of three verdicts (a fourth, `already_marked`, survives only in
older files):

- the probe found the beer (`rescued`) — `--apply` records the proof, the bot unlocks the row within the
  hour, and the enrich cron links it. Accepted only from a probe run in the deployed copy
  (`/opt/warsaw-beer-bot`, as the bot user) at the deployed revision; `--force` does not waive this;
- the probe found nothing (`unrescued`) — the row is marked `unrescued_at`, and it
  gets no free retry for a lookup that cannot succeed;
- the probe was transient or blocked (`inconclusive`) — write nothing. A network failure is not
  a verdict;
- `already_marked` is no longer produced (#1087): a marked row is probed like any other, and its
  verdict carries the marker it saw, which `--apply` replaces only if it is still the current one
  (otherwise `lookup_moved`).

`--apply` re-checks each `unrescued` verdict against the row's *current* state before writing,
and skips (rather than writing) a row that moved since the probe. Two of those skips need a
human decision, not a shrug: `input_changed` (the row's brewery/name were edited) means re-probe
it — the verdict is about a beer that no longer exists in the database under that name;
`issue_moved` (it was re-triaged onto another issue) means leave it alone — it belongs to its
new issue's adjudication now, not this one's.

Do this per row. Never bulk-update by `WHERE issue_number = …`: a row whose fate you cannot
name individually keeps its current state.

The marker is not a seal. The row stays in its pool with its existing backoff, and any
explicit re-arm clears the marker — it asserts only "as of today, a free retry buys nothing".
The marker is the last negative measurement: the next probe tries the row again, and an applied
positive verdict clears it (#1087).

---

Issue Severity

Every open issue carries one `Severity-1` … `Severity-4` label (1 is the worst) and one
`effort/S|M|L` label. Work order: highest severity first, smallest effort within it.
Harm is judged only against the project's two goals — giving people the right answer about
beer, and money (the budget is $20–40/month). A wrong answer ranks one level above a missing
one; a silent failure gets +1; the reach of an orphan issue is counted in live taps, not in
database rows. Security has its own levels: a `critical`/`high` advisory in a production
dependency is at least `Severity-2` (merge-deploy then ships nothing), a vulnerability reachable
from outside that yields secrets, the host or people's data is `Severity-1`; here doubt rounds
up, not down. The scale, modifiers, reach query and procedure are in
`docs/issue-severity.md`; label every new issue (including auto-filed orphan issues) by it.

Architecture

Preserve the existing architecture.

Prefer consistency with the current codebase over introducing:

- new frameworks
- new architectural layers
- new dependency injection systems
- new design patterns
- new abstractions

Do not rewrite working code simply because another approach appears cleaner.

Follow existing conventions already used in the repository.

---

Superpowers Workflow

Follow the project's Superpowers workflow.

The general process rules are in the detent block at the end of this file and in the `detent-*`
skills; the sections below hold only what is specific to this project. Do not edit the block and the
skills by hand. To update detent: `npm i -D -E @ysilvestrov/detent@<version>`, then
`npx --no-install detent install --claude --agents`, then a PR. Dependabot does not propose it, because the
binary and the skills must move together.

Always set up an isolated worktree when developing a change.

When making changes:

1. Understand the request.
2. Read relevant sections of "spec.md".
3. Inspect existing implementation.
4. Make the smallest change that solves the problem.
5. Verify behavior through tests or reasoning.
6. Avoid unrelated modifications.

Do not send a final response while the current request still has an authorized,
safe next action. Perform that action and use commentary for interim progress.
Send a final response only when the request is complete, the next step requires
the user's decision or authority, or a concrete blocker is named.

---

Classifying a Fix: the Light Path

The four conditions are rule 2 of the detent block at the end of this file. Never classify at
intake: an issue's text describes the symptom, while the path is decided by the cause.

The last condition separates things that look identical from the outside.
Adding a pair to the curated `ALIAS_PAIRS` list is the light path: the list is
finite and each entry is proven against the orphan's `candidates_summary`.
Adding a word to `BREWERY_NOISE`, or changing the normalizer that feeds that
list, is the full cycle: it changes matching for **every** brewery. The #318
spec did both under one heading.

The record the light path leaves in place of a spec is the issue plus a commit
message that **names the mechanism** — not "fix typo". For orphan issues the
`adjudicate` verdict file is part of that record too.

Nothing about the gate is lighter: the full test gate and the AI PR review are
identical on both paths.

Operational work — re-arming rows, an `UPDATE` against the production database,
running an existing script — is outside this rule entirely, because it commits
no code.

---

The Ratchet Turns One Way

The rule is rule 3 of the detent block.

Why the trigger sits after the probe rather than at intake: #587 arrived as
"the refresh gets stuck on the last step" and looked like a trivial client bug.
The diagnosis showed a scalar cursor asserting coverage nobody had established,
and the fix added a new promise to `spec.md`. With this ratchet, a
misclassification costs half an hour of probing rather than a branch built
without a spec.

---

Claims and Their Evidence

The rule is rule 4 of the detent block; the format is in the `detent-design-spec` skill.

Measured on #587: two such rows — a migration seed justified by count equality,
and an import coverage range justified by assuming an export is complete — went
through spec, plan, implementation, tests, documentation and a dry run against a
copy of the production database, then were deleted outright at PR review. That
is 285 lines written and self-deleted, a quarter of the branch. A third premise
in the same change — whether the bottom of the feed can be told apart from a
dead session — was checked with one thirty-second browser probe and removed an
entire concept from the design before a line of code existed. The difference was
not difficulty; it was that two of them looked like internal logic rather than a
claim about data.

---

Writing a Design Spec

The format and the estimate game are in the `detent-design-spec` skill. In this project the goal in
«Для власника» is measured against the person asking about beer and against the budget. A decision
that lives only in the body is a decision the owner misses: that is how "merge means deploy" went
through in the merge-deploy spec.

The spec review: `npm run cross-review -- --author codex --spec <file>`, with a command timeout of at
least 16 minutes. The same `.codex/rules/default.rules` entry as
for the code review lets it reach the network.

---

Staging a Large Change

The rule is in the `detent-pr-slicing` skill.

Why, from #587: a seven-task plan written against code that did not exist yet
contained three defects of its own — a mutation step naming a test that could
not catch it, an accumulation scope that broke when the logic moved into a
module, and a test assuming a file the repo does not have. Each cost a round
trip. Worse, the premise task 4 rested on died at the very end, after task 4 had
already been built on it.

---

Sizing a Task Before Dispatching

The conditions are in the `detent-pr-slicing` skill. In this project work done inline is also named
in the whole-branch review dispatch.

Measured on #587: a five-line popup change got its own implementer (76k tokens)
and its own reviewer (57k), and so did a twenty-line one — about four wasted
dispatches out of twenty-five, each with its own full gate.

---

Coding Style

Match the style already present in the affected files.

Prefer:

- existing naming conventions
- existing project structure
- existing error handling patterns
- existing logging patterns
- existing testing approach

Consistency is more important than personal preference.

---

Refactoring Policy

Do not perform large refactors unless explicitly requested.

Examples of changes that should NOT be done automatically:

- moving files between modules
- introducing new architectural layers
- replacing libraries
- rewriting working subsystems
- converting entire files to different patterns
- broad formatting-only changes

If a larger refactor appears beneficial, document it separately instead of including it in the implementation.

---

Dependencies

Do not introduce new dependencies unless they are necessary for the requested task.

Prefer existing project dependencies whenever possible.

---

Testing

Run root and extension tests through `npm test -- <arguments>` from the package
directory, or the operator host's installed `wbb-test <arguments>`. Direct Vitest
launches using repository configs require supervisor context and are rejected
without it. Never set `WBB_TEST_TMPDIR` manually to bypass the guard: the
supervisor creates the run directory and removes it after descendants finish.

When modifying behavior:

- update affected tests if needed
- add focused tests for bug fixes when practical
- avoid rewriting unrelated tests

Tests should verify the requested behavior and remain narrowly scoped.

Test quality is rule 5 of the detent block. An exact assertion pins the test's own fact: a test of
migration v20 asserts v20 is recorded (`WHERE version = 20`), not `MAX(version) = 34`. Why a global
value (schema head, registry size, number of supported shops) is pinned by exactly one test — #701/#708:
`>= 20` was replaced with `toBe(34)`, a parallel branch adding migration v35 collided with that line
only after both merged, and the fix deleted the assertion instead of correcting it.

---

Pull Requests

Changes should be:

- minimal
- reviewable
- easy to reason about
- directly connected to the request

Prefer small, targeted pull requests over broad changes.

If uncertain, choose the more conservative implementation.

For every code change:

- **Merged means deployed, except `[deploy:hold]`** (design: `docs/superpowers/specs/2026-09/2026-09-30-merge-deploy-design.md`): the host deploys `main` by itself after a merge (merge-deploy), so a merge is an unattended deploy. If a change needs a step on the host — root (sudoers, units, litestream, `install-*.sh`, `rsync-filter`, installed copies of the deployer), a new `.env` key, or a preflight for a migration that rewrites data irreversibly (like #611) — the PR **must** carry the `[deploy:hold]` marker at the start of its title **and** the `deploy:hold` label, and its body lists the steps for the human. The `deploy-hold` CI check catches hold paths and a marker/label mismatch, but not `.env` keys or preflights — the author names those. A hold is released when the human does the steps and runs `bash deploy/deploy.sh`.
- **before creating the PR, fetch `main` and rebase onto it if it has moved** — `git fetch origin main`, then `git rebase origin/main`. Otherwise the rebase has to happen at merge time, and every check (CI, both builds, the AI review) runs a second time while the merge waits on them. A worktree branches from `origin/main`, so the branch starts current; the drift accumulates while the work is under way, which is why this belongs immediately before the PR rather than at the start.
- after a rebase, **re-run the full gate** (`npm test && npm run typecheck`) before pushing — a rebase breaks a branch even when both sides were green on their own — then `git push --force-with-lease`
- if `git fetch` fails with `GitHub is temporarily limiting some unauthenticated downloads`, that is #583, not the network: the repo is public, so GitHub never returns a 401 and git therefore never offers credentials. The working form is `git -c http.extraHeader="Authorization: Basic $(printf 'x-access-token:%s' "$(gh auth token)" | base64 -w0)" fetch origin main`. `git push` is unaffected — a push always authenticates.
- **before creating the PR, have another model cross-review the branch** (the protocol: rule 6 of the detent block and the `detent-cross-review` skill): once the solution is ready (gate green, rebase done), run `npm run cross-review -- --author codex` with a command timeout of at least 16 minutes (the review may take up to 15). In this repo use this alias of `detent cross-review` rather than the form the block names: the repo's `.codex/rules/default.rules` allows this command, so it reaches the network without a manual approval; if it fails with `no network`, the rule was not loaded — ask the user to approve the escalation. Why: every push to a PR runs the paid GH AI reviewer; local agents run on flat subscriptions, so catching a finding before the PR saves a paid round. Design: `docs/superpowers/specs/2026-09/2026-09-29-cross-review-design.md`; the move to detent: `docs/superpowers/specs/2026-11/2026-11-02-detent-cross-review-migration-design.md`.
- create the PR
- after creating the PR, wait for review comments/checks to complete before reporting final status
- evaluate review comments technically before changing code
- address review findings that are valid and worth addressing

Measuring a change to the AI reviewer

When changing the AI PR reviewer's model, prompts, or context assembly:

- **re-measure the baseline in the same session as the candidate.** There is no determinism knob (`temperature: 0` is rejected on gpt-5.x), and the identical config on identical heads gave 26 raised / 22 published in 2026-07 and 17 / 15 in 2026-09. Comparing against a stored number charges the baseline's own drift to the candidate.
- **check the context is not starving before comparing models.** If `Context budget: N file(s) sent as diff only` names any **source** file, fix the context first. Measured cost of skipping this: `gpt-5.6-luna` scored 2/5 on a recall probe and never raised the two missing findings across four runs — one of them lived in a file the budget had demoted to diff-only, and on a freed context luna scored 4/5, level with gpt-5.5.
- **`verify` is where the money is now, not `find`.** Measured across 12 draws on 2026-09-23: verify is 38–47% of a run with the incumbent find model and **94–96%** with a cheap one. The "≈18%" this repo quoted came from PRs carrying one or two findings; on a PR with seven, the judge costs what the hunter does. Also: quote a candidate's **per-draw scores and the union together** — they are different numbers, and comparing one config's union against another's per-draw score is the 2026-09-22 mistake wearing a different hat.
- **cheap does not mean thoughtless.** `gpt-6-luna` spent MORE reasoning tokens than the incumbent (4.1–4.9k vs 2.6–3.1k) at 1/38 the find cost, and still under-covered. When a cheap model misses defects, name the blind spot — do not explain it with the price, because the next cheap model will not have the same one.
- **compare vendors by measured tokens, never by the price row.** A price per 1M tokens only becomes a cost once multiplied by the tokens *that vendor* counts for your prompt: on identical text Anthropic counted 1.65× OpenAI's tokens (2 850 vs 1 725 on the same 6 596-char file, 2026-09-23), which is enough to flip a ranking — `claude-opus-5-5` looks price-identical to `gpt-5.6-sol` and is ~26% dearer per review call. And weigh output as heavily as input: with a reasoning model on `find`, output was 60% of that stage's cost on PR #688, so the old "input dominates" note from #364 no longer holds.
- **probe each vendor's request shape and reasoning switch; never infer either from another vendor.** One free structured call answers both. Anthropic takes our exact body — `max_completion_tokens` plus strict `json_schema` — directly over its OpenAI-compatibility endpoint, so no code seam is needed to measure it; but that same endpoint accepts `reasoning_effort` and a native `thinking` block and silently ignores both. A candidate measured with reasoning off can be cleared by that test, never rejected by it.
- **a recall probe replays at the head the live review saw**, visible in `<!-- ai-pr-review-state {"head":…} -->` — never the merged head, where the findings have already been fixed and the measurement means nothing. This trap has cost two investigations (#344 in 2026-07, #418 in 2026-09).

The full protocol, the labelled corpus, and every pass's numbers are in `docs/ai-review-model-evaluation.md` (protocol first, then an append-only results log). A **verify** candidate is scored against `docs/ai-review-fabrication-corpus-2026-09-22.md` — 16 wrong claims a good judge rejected — because the recall probe cannot measure a judge.

---

When automating GitHub PR operations:

- avoid GitHub GraphQL for PR edits or metadata updates; prefer `gh pr` commands, and if those fail due GitHub GraphQL/deprecation issues, use REST via `gh api repos/<owner>/<repo>/pulls/<number>` instead

<!-- detent:constitution v1 begin — edit outside these markers; `npx -y @ysilvestrov/detent install` rewrites this block -->
## Development rules (detent)

Paths and commands named in backticks below (`specFile`, `specsDir`, …) are keys of `detent.json`
at the repository root; read their values there.

1. **The spec is the single source of truth.** Before changing behaviour, read `specFile`. If the
   change needs a new sentence in the spec, update the spec in the same PR. When code and spec
   disagree, the spec wins: the mismatch is a defect in the code, or a reason to change the spec
   through the full cycle. Design specs live in `<specsDir>/<YYYY-MM>/`.

2. **Classify after the probe, never on entry.** There are three paths: `spike` (commits
   nothing), the light path, and the full cycle. The light path is allowed only when all four
   conditions hold:
   (a) the fix restores behaviour the spec already describes and needs no new sentence in it;
   (b) the mechanism of the defect was proven by a live probe or a replay before classifying;
   (c) the change fits in two files plus their tests and introduces no new concept;
   (d) it does not change a rule that applies to all data.
   The trace of the light path is an issue plus a commit message that names the mechanism.

3. **The ratchet only goes one way.** The moment any light-path condition fails, stop. Record
   what you have (diagnosis, probe output, draft fix, measurements) as input, and start the
   change over through the full cycle. Never write a spec after the fact to fit a finished fix.
   Never reclassify downwards.

4. **Claim → evidence.** Every place where the system records something as fact gets a row in the
   spec's claim → evidence table. The format is in the `detent-design-spec` skill
   (`spec-format.md` next to its `SKILL.md`).

5. **Test quality.**
   - Exact assertions that pin the test's own fact, not the current state the next change will
     move. No weak assertions (truthy, defined, at-least) where an exact value is known.
   - A global value that grows with the code is pinned by exactly one test.
   - No conditional logic in tests: no branches, no early returns; one deterministic path.
   - No tautologies: do not compare a function with itself, do not check mock state instead of
     the code.
   - Cover boundaries, empty inputs and errors, not only the happy path.
   - Do not compute the expected value by repeating production logic in the test.

<!-- detent:run constitution begin -->
6. **The reviewer is not the author.** Before a PR, and before a spec goes to the owner, a model
   of another family reviews it. In Codex, use `cross_review` on server `detent`: spec arguments
   `{author:"codex",kind:"spec",path,revision:"HEAD"}`; code arguments
   `{author:"codex",kind:"code",base,head:"HEAD"}`, with base defaulting to `baseBranch` in `detent.json`.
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
   Take the marker and report from the completed response.
   In Antigravity, use `npx -y @ysilvestrov/detent cross-review --author <id>` (add
   `--spec <file>` for a spec), --author agy on Gemini or --author claude on Claude.
   The protocol is in `detent-cross-review`. CI's `detent pr-review` complements this review;
   the rule of another family applies only to cross-review.
<!-- detent:run constitution end -->

7. **Superpowers overrides** (apply only when Superpowers is installed). They name behaviour, not
   branch names inside those skills, because branch names change between releases. These
   overrides were checked against Superpowers 7.0.1 (brainstorming, writing-plans,
   subagent-driven-development, executing-plans, finishing-a-development-branch,
   using-git-worktrees, requesting-code-review); on a new Superpowers release, re-read them.
   - `superpowers:brainstorming`:
     - A "quick, clear task — just do it" or "small change — short doc" route does not bypass
       classification. A behaviour change without a spec is possible only on the light path (all
       four conditions, after the probe); everything else gets a full spec per
       `detent-design-spec`. A human opting out of questions cancels the questions, not the spec.
     - Sizing is the estimate game of `detent-design-spec`, not the author naming a size: the
       question that ends your first message is the owner's size (XS–XL), and yours comes only
       after an approach is picked.
     - Before the owner sees a spec: builder check, then spec review per `detent-cross-review`. The builder is of
       your family and is not the reviewer of rule 6; its questions only the owner can answer go
       into the spec's questions for the owner, not a separate round. More than three such
       questions means the spec is not ready: ask them in one message before the cross-review.
     - A spike commits nothing. Specs go to `<specsDir>/<YYYY-MM>/`, never flat.
   - `superpowers:writing-plans`: slice the plan per `detent-pr-slicing` and save it under
     `<plansDir>/<YYYY-MM>/`. Do not ask the owner to review the plan or pick an execution method:
     pick it per `detent-pr-slicing` and say which in one line.
   - `superpowers:subagent-driven-development`: do a small task inline (the conditions are in
     `detent-pr-slicing`) instead of dispatching it.
   - `superpowers:subagent-driven-development` and `superpowers:executing-plans`: the final
     review of a core plan is its end-to-end review: write the harness plan next, and finish the
     branch only after the last plan. A ruling that would change the spec's owner section stops
     the run: it is an amendment that returns the spec for approval. Never delete the plan's
     workspace; rule 8 applies.
   - `superpowers:finishing-a-development-branch`: do not ask for the base branch: rebase on
     `baseBranch`, run the gate, run the PR review per `detent-cross-review`, then open the PR by default, without asking,
     against the branch `baseBranch` names (without the remote). Only a human merges.

8. **Deletion.** Never type a recursive delete as a command (`rm -r…`, `Remove-Item -Recurse`,
   `find -delete`, `git clean`, `rmtree` and the like). Write a script file with literal absolute
   paths and guards (fail on unset variables, refuse paths outside the folder being cleaned),
   show the owner a dry run listing exactly what will go, and run it only after the owner says
   yes. Never in the background. Reason: an inline cleanup whose path variable expanded to empty
   once deleted far outside its folder.
<!-- detent:constitution end -->

## PLAN.md

У корені проєкту лежить `PLAN.md` — беклог і календар продуктових сутностей (кампанії, етапи планів, пакети робіт). Його читає щоденний планувальник Control plane.

- Закінчив, почав або перепланував щось із `PLAN.md` — онови рядок (статус, дату) і дату «Оновлено».
- З'явилась нова продуктова сутність або зовнішня дата — додай рядок.
- Конкретні задачі (issues, рядки `tracker.csv`) у `PLAN.md` не дублюй — лише посилання в колонці «Посилання».
- Формат і словники — у шапці файлу; не змінюй назви розділів і порядок колонок.
