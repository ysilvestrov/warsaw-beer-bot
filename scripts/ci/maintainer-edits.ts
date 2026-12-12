/**
 * CI: a pull request from a fork must allow maintainer edits
 * (spec docs/superpowers/specs/2026-12/2026-12-12-fork-maintainer-edits-design.md).
 *
 * The flag is read LIVE from the API by the workflow, never from the event payload: a
 * re-run sees the original payload, so after the contributor enables the option a re-run
 * must be able to turn green. Toggling the option is not documented to raise any
 * pull_request event, so nothing re-runs by itself.
 *
 * Runs under plain `node` 24 (type stripping): no dependencies, no imports of other
 * project files, no TS-only constructs that need a transform.
 */

export type Verdict = 'skip' | 'pass' | 'exempt' | 'fail';

export interface Decision {
  verdict: Verdict;
  message: string;
}

export interface PullFacts {
  baseRepo: string;
  /** `head.repo.full_name`; null when the fork was deleted. */
  headRepo: string | null;
  /** `head.repo.owner.type`: 'User' | 'Organization'. */
  headOwnerType: string | null;
  /** Live `maintainer_can_modify`; null when it could not be read. */
  canModify: boolean | null;
}

const FIX =
  'Enable "Allow edits by maintainers" in the right-hand column of this pull request, then press '
  + '"Re-run failed jobs" (or push a commit). On a fork with workflows the option also lets maintainers '
  + 'edit those workflows and so reach the fork\'s Actions secrets: keep no secrets in the fork. See CONTRIBUTING.md.';

export function decide(facts: PullFacts): Decision {
  if (facts.headRepo === facts.baseRepo) {
    return { verdict: 'skip', message: 'the pull request is not from a fork' };
  }
  if (facts.headRepo === null) {
    return { verdict: 'fail', message: 'the fork of this pull request was deleted: nobody can push to its branch' };
  }
  if (facts.headOwnerType === 'Organization') {
    return {
      verdict: 'exempt',
      message: `${facts.headRepo} is an organization fork, where GitHub offers no "Allow edits by maintainers"; `
        + 'maintainer fixes go through review comments',
    };
  }
  if (facts.canModify === null) {
    return { verdict: 'fail', message: `could not read maintainer_can_modify from the API. ${FIX}` };
  }
  if (facts.canModify) {
    return { verdict: 'pass', message: 'maintainers can push to the branch of this pull request' };
  }
  return { verdict: 'fail', message: FIX };
}

export function parseCanModify(raw: string | undefined): boolean | null {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export function report(decision: Decision): { line: string; exitCode: number } {
  switch (decision.verdict) {
    case 'fail':
      return { line: `::error::${decision.message}`, exitCode: 1 };
    case 'exempt':
      return { line: `::notice::${decision.message}`, exitCode: 0 };
    default:
      return { line: `${decision.verdict}: ${decision.message}`, exitCode: 0 };
  }
}

if (process.argv[1] && /maintainer-edits(?:\.[cm]?[jt]s)?$/i.test(process.argv[1])) {
  const env = process.env;
  const { line, exitCode } = report(decide({
    baseRepo: env.BASE_REPO ?? '',
    headRepo: env.HEAD_REPO ? env.HEAD_REPO : null,
    headOwnerType: env.HEAD_OWNER_TYPE ? env.HEAD_OWNER_TYPE : null,
    canModify: parseCanModify(env.CAN_MODIFY),
  }));
  console.log(line);
  process.exitCode = exitCode;
}
