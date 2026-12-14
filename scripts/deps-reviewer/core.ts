/**
 * Pure state functions of the Dependabot-reviewer agent: the comment marker, the check snapshot,
 * the "does this PR need a new look" decision, ecosystem and bump classification, the reading of
 * `gate.sh` output, fix eligibility and the fix-branch name. No I/O: the CLI and the agent
 * instruction are built on top of these.
 */

export const MARKER_PREFIX = '<!-- deps-reviewer ';
export const FIX_BRANCH_RE = /^claude\/deps-([1-9][0-9]*)$/;

export type Attempt = 'none' | 'pr' | 'failed' | 'retry';
export type Marker = { head: string; checks: Record<string, string>; attempt: Attempt };
export type Ecosystem = 'root-npm' | 'extension-npm' | 'docker' | 'github-actions' | 'unknown';
export type BumpKind = 'major' | 'minor' | 'patch' | 'unknown';
export type GateOutcome = 'pass' | 'code' | 'infra';
export type Reconcile = 'keep' | 'close-superseded' | 'close-merged';

const MARKER_SUFFIX = ' -->';
const ATTEMPTS: readonly string[] = ['none', 'pr', 'failed', 'retry'];

/** `>` is written as `>`, so a check name such as `build --> publish` cannot close the HTML comment early. */
export function renderMarker(m: Marker): string {
  return MARKER_PREFIX + JSON.stringify(m).replace(/>/g, '\\u003e') + MARKER_SUFFIX;
}

function isMarker(v: unknown): v is Marker {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.head !== 'string') return false;
  if (typeof o.attempt !== 'string' || !ATTEMPTS.includes(o.attempt)) return false;
  const checks = o.checks;
  if (typeof checks !== 'object' || checks === null || Array.isArray(checks)) return false;
  return Object.values(checks).every((x) => typeof x === 'string');
}

/**
 * The marker that ends the body: the agent writes it on the last line, so a marker quoted above, or in a
 * comment that has no marker of its own at the end, is not read.
 */
export function parseMarker(body: string): Marker | null {
  const start = body.lastIndexOf(MARKER_PREFIX);
  if (start < 0) return null;
  const from = start + MARKER_PREFIX.length;
  const end = body.indexOf(MARKER_SUFFIX, from);
  if (end < 0 || body.slice(end + MARKER_SUFFIX.length).trim() !== '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(from, end));
  } catch {
    return null;
  }
  return isMarker(parsed) ? parsed : null;
}

/**
 * One conclusion per check name. A rerun adds a run under the same name; the run with the highest id is
 * the newest and wins, whatever the list order (the API lists newest first). Keys keep first appearance.
 */
export function checksState(runs: { id: number; name: string; conclusion: string | null }[]): Record<string, string> {
  const newest = new Map<string, { id: number; conclusion: string | null }>();
  for (const r of runs) {
    const seen = newest.get(r.name);
    if (seen === undefined || r.id > seen.id) newest.set(r.name, { id: r.id, conclusion: r.conclusion });
  }
  const out: Record<string, string> = Object.create(null); // a check named `__proto__` stays an own key
  for (const [name, r] of newest) out[name] = r.conclusion ?? 'pending';
  return out;
}

export function needsReview(prev: Marker | null, head: string, checks: Record<string, string>): boolean {
  if (prev === null || prev.head !== head || prev.attempt === 'retry') return true;
  const a = Object.keys(prev.checks);
  const b = Object.keys(checks);
  if (a.length !== b.length) return true;
  return a.some((k) => !(k in checks) || prev.checks[k] !== checks[k]);
}

export function ecosystemOf(headRef: string): Ecosystem {
  if (/^dependabot\/npm_and_yarn\/extension\//.test(headRef)) return 'extension-npm';
  if (/^dependabot\/npm_and_yarn\//.test(headRef)) return 'root-npm';
  if (/^dependabot\/docker\//.test(headRef)) return 'docker';
  if (/^dependabot\/github_actions\//.test(headRef)) return 'github-actions';
  return 'unknown';
}

function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function bumpKind(from: string, to: string): BumpKind {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (a === null || b === null) return 'unknown';
  const [ax, ay, az] = a;
  const [bx, by, bz] = b;
  if (ax !== bx) return 'major';
  if (ax === 0 && ay !== by) return 'major';
  if (ax === 0 && ay === 0 && az !== bz) return 'major';
  if (ay !== by) return 'minor';
  if (az !== bz) return 'patch';
  return 'unknown';
}

/** npm 7+ writes `npm error code`, older npm `npm ERR! code`. */
const NETWORK_ERR = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|npm (?:error|ERR!) code E5\d\d|npm (?:error|ERR!) code E(?:403|429)\b/;
/** The runner, not the code: a full disk fails any stage. */
const RUNNER_ERR = /ENOSPC/;

export function gateOutcome(gateStdout: string): GateOutcome {
  const lines = gateStdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const last = lines[lines.length - 1] ?? '';
  if (last === 'GATE: PASS') return 'pass';
  if (/^GATE: FAIL (test|typecheck|build)$/.test(last)) return RUNNER_ERR.test(gateStdout) ? 'infra' : 'code';
  if (last === 'GATE: FAIL ci') return NETWORK_ERR.test(gateStdout) || RUNNER_ERR.test(gateStdout) ? 'infra' : 'code';
  return 'infra';
}

export function fixEligible(a: {
  ecosystem: Ecosystem;
  kinds: BumpKind[];
  ciFailed: boolean;
  breakingHitsOurCode: boolean;
  attempt: Attempt;
}): boolean {
  return (
    a.ecosystem === 'root-npm' &&
    a.kinds.includes('major') &&
    (a.ciFailed || a.breakingHitsOurCode) &&
    (a.attempt === 'none' || a.attempt === 'retry')
  );
}

export function fixBranch(pr: number): string {
  return `claude/deps-${pr}`;
}

export function parseFixBranch(ref: string): number | null {
  const m = FIX_BRANCH_RE.exec(ref);
  return m ? Number(m[1]) : null;
}

export function reconcile(source: { state: 'open' | 'closed'; merged: boolean }): Reconcile {
  if (source.state === 'open') return 'keep';
  return source.merged ? 'close-merged' : 'close-superseded';
}
