import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { AGENT_IDS, isAgentId, type AgentId } from '../../src/domain/agents';
import { DECISION_ID_RE } from '../../src/domain/decision-file';
import { createDataAgentClient, readServiceRevision, type ClientRefusal, type DataAgentClient, type SkillResult } from './client';

const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s data-agent -- snapshot --out <file>',
  '  npm run -s data-agent -- search --query <text>',
  '  npm run -s data-agent -- hydrate --bids <n,n,...>',
  '  npm run -s data-agent -- adjudicate --issue <n> [--limit <n>] [--after-beer-id <n>]',
  '  npm run -s data-agent -- closeout --issue <n>',
  '  npm run -s data-agent -- apply --verdict <verdictId>',
  '  npm run -s data-agent -- decide --id <decisionId>   (<YYYY-MM-DD>-pin-<beer_id> | <YYYY-MM-DD>-remap-<from>-<to> | <YYYY-MM-DD>-release-<from>)',
  '  npm run -s data-agent -- run-start --agent <claude|agy>',
  '  npm run -s data-agent -- deployed --contains <commit>   (the full 40-digit lowercase sha)',
  '    exit 0 deployed and settled, 20 not deployed, 21 not proven, 22 deployed but not settled yet',
  '  npm run -s data-agent -- deployed --same-code <commit>   (the full 40-digit lowercase sha)',
  '    exit 0 nothing that ships differs and settled, 20 different code, 21 not proven, 22 same code but not settled yet',
].join('\n');

export type CliArgs =
  | { command: 'snapshot'; out: string }
  | { command: 'search'; query: string }
  | { command: 'hydrate'; bids: number[] }
  | { command: 'adjudicate'; issue: number; limit?: number; afterBeerId?: number }
  | { command: 'closeout'; issue: number }
  | { command: 'apply'; verdictId: string }
  | { command: 'decide'; decisionId: string }
  | { command: 'run-start'; agent: AgentId }
  | { command: 'deployed'; contains: string }
  | { command: 'deployed'; sameCode: string }
  | { command: 'usage'; reason: string };

/**
 * The process exit code for each refusal reason; the closed list lives in the refusal module.
 * `unknown` is a reason a newer server sent that this client does not know.
 */
export const REFUSAL_EXIT_CODES: Record<ClientRefusal, number> = {
  invalid_input: 10,
  busy: 11,
  circuit_open: 12,
  budget_exhausted: 13,
  canary_failed: 14,
  unknown: 15,
  unknown_verdict: 16,
  stale_verdict: 17,
  revision_mismatch: 18,
  db_not_writable: 19,
  // `decide`; 20-22 belong to `deployed`.
  decision_not_merged: 23,
  decision_invalid: 24,
  decision_stale: 25,
  pin_would_not_hold: 26,
  github_unavailable: 27,
  target_unavailable: 28,
};

/**
 * Exit codes of `deployed`, outside the refusal table's 10-15: the answer is about the fix, not a
 * refusal by the service. 0 is `contains: true`.
 */
export const DEPLOYED_EXIT_CODES = {
  /** The running revision does not contain the commit: the fix is not deployed yet. */
  NOT_DEPLOYED: 20,
  /** Not proven either way: unknown revision, shallow clone, or a commit this clone does not have. */
  NOT_PROVEN: 21,
  /** The fix is in the running revision, but the process has not run long enough to rule out a rollback. */
  NOT_SETTLED: 22,
} as const;

/**
 * How long the data-agent process must have run on a revision containing the fix before the deploy
 * counts as settled. deploy/autodeploy.sh watches a deploy for WINDOW_S=600 s and may roll back code
 * and database inside it. The decision comes at most ~603 s after the data-agent starts (WINDOW_S
 * plus the 3 s health timeout); the rollback restarts the data-agent typically ~20 s later and within
 * ~170 s even if every unit stop timeout runs out (host journal, 2026-12-01). 1200 s leaves a margin;
 * it can be exceeded only if the old commit's `npm ci`/`tsc` stalls for more than ~7 minutes.
 */
export const SETTLE_SECONDS = 1200;

const MAX_BIDS = 50;
const DIGITS = /^[0-9]+$/;

/** A usage violation; its message is the one-line reason printed before the usage text. */
class UsageError extends Error {}

const MAX_SHOWN = 40;
const shown = (text: string): string => JSON.stringify(text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text);
// The full id as the GitHub API gives it (`merge_commit_sha`): an abbreviation can be read by git as a ref name.
const commitRule = (flag: string): string => `${flag} must be a full 40-digit lowercase hex commit sha`;
const COMMIT = /^[0-9a-f]{40}$/;
const DECISION_RULE = '--id must be a decision id <YYYY-MM-DD>-pin-<beer_id>, <YYYY-MM-DD>-remap-<from>-<to> or <YYYY-MM-DD>-release-<from>';
const BIDS_RULE = '--bids must be 1 to 50 comma-separated positive integers without repeats';

/** A plain decimal integer of at least `min`, or null. */
function wholeNumber(text: string, min: number): number | null {
  if (!DIGITS.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min ? n : null;
}

function bidList(text: string): number[] {
  const items = text.split(',').map((item) => wholeNumber(item, 1));
  const bids = items.filter((n): n is number => n !== null);
  if (bids.length !== items.length || bids.length > MAX_BIDS || new Set(bids).size !== bids.length) {
    throw new UsageError(`${BIDS_RULE}: ${shown(text)}`);
  }
  return bids;
}

type FlagSpec = { required: boolean };
const COMMANDS: Record<string, Record<string, FlagSpec>> = {
  snapshot: { '--out': { required: true } },
  search: { '--query': { required: true } },
  hydrate: { '--bids': { required: true } },
  adjudicate: { '--issue': { required: true }, '--limit': { required: false }, '--after-beer-id': { required: false } },
  closeout: { '--issue': { required: true } },
  apply: { '--verdict': { required: true } },
  decide: { '--id': { required: true } },
  'run-start': { '--agent': { required: true } },
  deployed: { '--contains': { required: false }, '--same-code': { required: false } },
};

/** A bare option token, as opposed to a value that merely begins with dashes. */
const FLAG_LIKE = /^--[A-Za-z][A-Za-z0-9-]*$/;

/** Strict, order-independent flags; every violation is a UsageError naming what was wrong. */
function readFlags(command: string, spec: Record<string, FlagSpec>, rest: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    if (!name.startsWith('--')) throw new UsageError(`unexpected argument: ${shown(name)}`);
    if (!Object.hasOwn(spec, name)) throw new UsageError(`unknown flag for ${command}: ${shown(name)}`);
    if (flags.has(name)) throw new UsageError(`${name} given more than once`);
    if (i + 1 >= rest.length || FLAG_LIKE.test(rest[i + 1])) throw new UsageError(`${name} needs a value`);
    flags.set(name, rest[i + 1]);
  }
  for (const [name, { required }] of Object.entries(spec)) {
    if (required && !flags.has(name)) throw new UsageError(`missing required flag: ${name}`);
  }
  return flags;
}

function parseArgs(argv: string[]): Exclude<CliArgs, { command: 'usage' }> {
  const [command, ...rest] = argv;
  if (command === undefined) throw new UsageError('missing command');
  if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`unknown command: ${shown(command)}`);
  const flags = readFlags(command, COMMANDS[command], rest);
  const text = (flag: string): string => flags.get(flag) ?? '';
  const nonEmpty = (flag: string): string => {
    if (text(flag).length === 0) throw new UsageError(`${flag} must not be empty`);
    return text(flag);
  };
  const number = (flag: string, min: 0 | 1): number | undefined => {
    if (!flags.has(flag)) return undefined;
    const n = wholeNumber(text(flag), min);
    if (n === null) throw new UsageError(`${flag} must be a ${min === 0 ? 'non-negative' : 'positive'} integer: ${shown(text(flag))}`);
    return n;
  };
  switch (command) {
    case 'snapshot': return { command, out: nonEmpty('--out') };
    case 'search': return { command, query: nonEmpty('--query') };
    case 'hydrate': return { command, bids: bidList(text('--bids')) };
    case 'closeout': return { command, issue: number('--issue', 1)! };
    case 'apply': return { command, verdictId: nonEmpty('--verdict') };
    case 'decide': {
      // The server checks the same pattern; checked here so a wrong id costs no request.
      if (!DECISION_ID_RE.test(text('--id'))) throw new UsageError(`${DECISION_RULE}: ${shown(text('--id'))}`);
      return { command, decisionId: text('--id') };
    }
    case 'run-start': {
      // The server checks the same list; checked here so a wrong name costs no request.
      if (!isAgentId(text('--agent'))) throw new UsageError(`--agent must be one of ${AGENT_IDS.join(', ')}: ${shown(text('--agent'))}`);
      return { command, agent: text('--agent') as AgentId };
    }
    case 'deployed': {
      if (flags.has('--contains') && flags.has('--same-code')) throw new UsageError('--contains and --same-code cannot be used together');
      if (!flags.has('--contains') && !flags.has('--same-code')) throw new UsageError('deployed needs --contains <commit> or --same-code <commit>');
      const flag = flags.has('--contains') ? '--contains' : '--same-code';
      // A sha only: a ref name or an option-looking value never reaches git's command line.
      if (!COMMIT.test(text(flag))) throw new UsageError(`${commitRule(flag)}: ${shown(text(flag))}`);
      return flag === '--contains' ? { command, contains: text(flag) } : { command, sameCode: text(flag) };
    }
    default: {
      const issue = number('--issue', 1)!;
      const limit = number('--limit', 1);
      const afterBeerId = number('--after-beer-id', 0);
      return {
        command: 'adjudicate', issue,
        ...(limit === undefined ? {} : { limit }),
        ...(afterBeerId === undefined ? {} : { afterBeerId }),
      };
    }
  }
}

export function parseCliArgs(argv: string[]): CliArgs {
  try {
    return parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) return { command: 'usage', reason: err.message };
    throw err;
  }
}

/**
 * Stages into a sibling of its own (random suffix, created exclusively, owner-only), then renames it
 * over `path`. A file or link already at any other name is never opened; on failure only the file
 * this call created is removed.
 */
export function writeFileAtomic(path: string, data: Buffer): void {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      // writeSync may take fewer bytes than offered (a full disk): every byte or an error, never a
      // partial file renamed into place.
      for (let done = 0; done < data.length;) {
        const n = writeSync(fd, data, done, data.length - done);
        if (n === 0) throw new Error(`write to ${tmp} accepted no bytes`);
        done += n;
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already renamed or removed */ }
    throw err;
  }
}

/** In the cloud the proxy overrides the header, so an unset or empty token only needs a placeholder. */
export const pickToken = (env: string | undefined): string => env || 'proxy-injected';

export function formatError(err: unknown): string {
  const lines = [String(err)];
  const seen = new Set<unknown>([err]);
  let cause = err instanceof Error ? err.cause : undefined;
  while (cause !== undefined && !seen.has(cause)) {
    seen.add(cause);
    lines.push(`caused by: ${String(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join('\n');
}

/** The largest unpacked snapshot the CLI holds in memory; a bigger one is refused, not written. */
export const MAX_UNPACKED_SNAPSHOT_BYTES = 1024 * 1024 * 1024;

export interface SnapshotDeps {
  runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>;
  /** Test seam only: defaults to MAX_UNPACKED_SNAPSHOT_BYTES. */
  maxUnpackedBytes?: number;
  downloadFile: (url: string) => Promise<Buffer>;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: Buffer) => void;
}

export async function fetchSnapshot(
  deps: SnapshotDeps, out: string,
): Promise<{ bytes: number; sha256: string; fileSha256: string; schemaVersion: number; reused?: boolean; builtAt?: string }> {
  const result = await deps.runSkill({ skill: 'snapshot' });
  if (result.state !== 'TASK_STATE_COMPLETED') {
    throw new Error(`data-agent: snapshot task ended as ${result.state}`);
  }
  if (result.files.length !== 1) {
    throw new Error(`data-agent: snapshot task returned ${result.files.length} files, expected 1`);
  }
  const [file] = result.files;
  // The caller needs to know which schema the copy speaks; without it the file is not usable.
  const { schemaVersion } = file;
  if (schemaVersion === undefined) throw new Error('data-agent: snapshot without a schema version');
  const packed = await deps.downloadFile(file.url);
  if (createHash('sha256').update(packed).digest('hex') !== file.sha256) {
    throw new Error('data-agent: snapshot checksum mismatch');
  }
  // A body can match its checksum and still disagree with the size the task declared.
  if (packed.length !== file.bytes) {
    throw new Error(`data-agent: snapshot is ${packed.length} bytes, the task declared ${file.bytes}`);
  }
  let plain: Buffer;
  const limit = deps.maxUnpackedBytes ?? MAX_UNPACKED_SNAPSHOT_BYTES;
  try { plain = gunzipSync(packed, { maxOutputLength: limit }); } catch (err) {
    if ((err as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`data-agent: snapshot unpacks to more than ${limit} bytes`, { cause: err });
    }
    throw new Error('data-agent: snapshot is not a valid gzip', { cause: err });
  }
  deps.writeAtomic(out, plain);
  // `sha256` names the gzip the server sent; `fileSha256` names the bytes written to --out, which is
  // what every replay file calls `snapshotSha256` — the value that binds the evidence to this file.
  const fileSha256 = createHash('sha256').update(plain).digest('hex');
  // `reused` and `builtAt` only tell the caller whether and when data was read; nothing here depends on them.
  return { bytes: plain.length, sha256: file.sha256, fileSha256, schemaVersion, ...(file.reused === undefined ? {} : { reused: file.reused }),
    ...(file.builtAt === undefined ? {} : { builtAt: file.builtAt }) };
}

/** What `deployed` needs beyond a skill call: the public /healthz and a local `git`. */
export interface DeployedDeps {
  /** The service's /healthz, read without a token. `revision` is null when the service names none. */
  health: () => Promise<{ revision: string | null; uptimeSeconds: number | null; problem?: string }>;
  /** Runs `command` with `args` synchronously, `input` on stdin; `status` is null when it could not be started. */
  run: (command: string, args: string[], input?: string) => { status: number | null; stdout: string; timedOut?: boolean };
  /** For `--same-code`: writes `files` privately, calls `use` with their paths, removes them. Defaults to `withPrivateFiles`. */
  withFiles?: <T>(files: Record<string, string>, use: (paths: Record<string, string>) => T) => T;
}

/**
 * Writes each of `files` (name -> content) as a 0600 file into a fresh private directory (mkdtemp, 0700),
 * calls `use` with name -> path, and afterwards removes exactly those files and the directory, never
 * recursively. Names are the caller's literals, never input.
 */
export function withPrivateFiles<T>(files: Record<string, string>, use: (paths: Record<string, string>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-same-code-'));
  const paths: Record<string, string> = {};
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name);
      // Recorded before the write: a write that creates the file and then fails (ENOSPC) is still removed.
      paths[name] = path;
      writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
    }
    return use(paths);
  } finally {
    for (const path of Object.values(paths)) { try { unlinkSync(path); } catch { /* already gone */ } }
    try { rmdirSync(dir); } catch { /* left behind empty or not at all; never removed recursively */ }
  }
}

/** The longest any git call of `deployed` may take: a stalled lazy fetch must not hang the caller. */
export const DEPLOYED_GIT_TIMEOUT_MS = 60_000;

/** Runs a local command with a deadline; `timedOut` is true when the deadline killed it. */
export function runLocal(command: string, args: string[], timeoutMs: number, input?: string): { status: number | null; stdout: string; timedOut: boolean } {
  const res = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, ...(input === undefined ? {} : { input }) });
  return { status: res.status, stdout: res.stdout ?? '', timedOut: (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' };
}

export interface CommandDeps {
  client: Pick<DataAgentClient, 'runSkill' | 'downloadFile'>;
  /** Only the `deployed` command uses it; main always supplies it. */
  deployed?: DeployedDeps;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: Buffer) => void;
}

export interface CommandOutcome {
  exitCode: number;
  /** The single JSON line for stdout, or null when nothing may be printed. */
  stdout: string | null;
  stderr: string[];
}

const payloadFor = (args: Exclude<CliArgs, { command: 'usage' | 'deployed' }>): Record<string, unknown> => {
  switch (args.command) {
    case 'snapshot': return { skill: 'snapshot' };
    case 'search': return { skill: 'search', op: 'search', query: args.query };
    case 'hydrate': return { skill: 'search', op: 'hydrate', bids: args.bids };
    case 'closeout': return { skill: 'closeout', issue: args.issue };
    case 'apply': return { skill: 'apply', verdictId: args.verdictId };
    case 'decide': return { skill: 'decide', decisionId: args.decisionId };
    case 'run-start': return { skill: 'run-start', agent: args.agent };
    case 'adjudicate': {
      const { command, ...input } = args;
      return { skill: command, ...input };
    }
  }
};

const GIT_MISSING = 'data-agent: git could not be started — is git installed?';
const GIT_TIMEOUT = `data-agent: git timed out after ${DEPLOYED_GIT_TIMEOUT_MS / 1000} s — cannot compare commits`;
// Replacement refs would let a local `git replace` rewrite the history the proof reads.
const GIT_SAFE = ['--no-replace-objects'];
const SHALLOW_HINT = 'data-agent: shallow clone — run git fetch --unshallow';

/**
 * Whether the running revision contains `commit` and has settled: 0 yes, 20 no, 21 not proven, 22 not settled yet. "Not proven" is
 * every way of not knowing — the service names no revision, the clone is shallow (or cannot say),
 * git cannot compare (commit missing locally, ambiguous, git absent). Only git's own exit status 1
 * from `merge-base --is-ancestor` means "not an ancestor"; a failure is never read as "no". The commit
 * must also be an ancestor of `origin/main` (checked after the shallow check, before the comparison
 * with the service): otherwise it is 21, whether or not the service has it.
 */
/** `uptime` is usable whole seconds or null; `rawUptime` is what /healthz said, for the message. */
type Health = { revision: string | null; uptime: number | null; rawUptime: number | null };
type Preamble = { ok: true; health: Health & { revision: string } } | { ok: false; health: Health; stderr: string[] };

/**
 * What `--contains` and `--same-code` both check before comparing anything with the service: /healthz
 * answered and named a revision, the clone is not shallow (or cannot say), and `commit` is on origin/main.
 */
async function deployedPreamble(commit: string, deps: DeployedDeps): Promise<Preamble> {
  const raw = await deps.health();
  // Whole seconds >= 0, or unknown: a fraction or a negative number is the service being broken.
  const uptime = raw.uptimeSeconds !== null && Number.isInteger(raw.uptimeSeconds) && raw.uptimeSeconds >= 0
    ? raw.uptimeSeconds : null;
  const health: Health = { revision: raw.revision, uptime, rawUptime: raw.uptimeSeconds };
  const no = (stderr: string[]): Preamble => ({ ok: false, health, stderr });
  if (raw.problem !== undefined) return no([raw.problem]);
  if (raw.revision === null) {
    return no(['data-agent: the service names no code revision (an older service, a deploy from a dirty tree, or a failed REVISION write)']);
  }
  const shallow = deps.run('git', [...GIT_SAFE, 'rev-parse', '--is-shallow-repository']);
  // The first git call is where a missing git shows up, so the "not installed" line belongs here.
  if (shallow.status === null) return no([shallow.timedOut === true ? GIT_TIMEOUT : GIT_MISSING]);
  if (shallow.status !== 0) {
    return no([`data-agent: git rev-parse failed (exit ${shallow.status}) — is this a git checkout?`]);
  }
  if (shallow.stdout.trim() === 'true') return no([SHALLOW_HINT]);
  if (shallow.stdout.trim() !== 'false') {
    return no(['data-agent: git rev-parse --is-shallow-repository answered unexpectedly — cannot compare commits']);
  }
  // Before the comparison with the service: a branch head that a rebase-merge replaced is on no
  // branch of main, so "is it in the service" would answer 20 for it forever.
  const onMain = deps.run('git', [...GIT_SAFE, 'merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main']);
  if (onMain.status === 1) {
    return no([`data-agent: ${commit} is not on origin/main — pass the merge commit of the fix (merge_commit_sha), not the branch head; or origin/main is stale: git fetch origin main`]);
  }
  if (onMain.status !== 0) {
    if (onMain.timedOut === true) return no([GIT_TIMEOUT]);
    return no([`data-agent: git could not compare ${commit} with origin/main (exit ${onMain.status}) — run git fetch origin main (and make sure the commit is fetched)`]);
  }
  return { ok: true, health: { ...health, revision: raw.revision } };
}

/**
 * Whether the running revision contains `commit` and has settled: 0 yes, 20 no, 21 not proven, 22 not settled yet. "Not proven" is
 * every way of not knowing — the service names no revision, the clone is shallow (or cannot say),
 * git cannot compare (commit missing locally, ambiguous, git absent). Only git's own exit status 1
 * from `merge-base --is-ancestor` means "not an ancestor"; a failure is never read as "no". The commit
 * must also be an ancestor of `origin/main` (checked after the shallow check, before the comparison
 * with the service): otherwise it is 21, whether or not the service has it.
 */
async function runDeployed(commit: string, deps: DeployedDeps): Promise<CommandOutcome> {
  const pre = await deployedPreamble(commit, deps);
  const { revision, uptime } = pre.health;
  const line = (contains: boolean | null, settled: boolean | null = null) =>
    JSON.stringify({ revision, contains, settled, uptimeSeconds: uptime });
  const notProven = (stderr: string[] = []): CommandOutcome =>
    ({ exitCode: DEPLOYED_EXIT_CODES.NOT_PROVEN, stdout: line(null), stderr });
  if (!pre.ok) return notProven(pre.stderr);
  const ancestry = deps.run('git', [...GIT_SAFE, 'merge-base', '--is-ancestor', commit, pre.health.revision]);
  const { status } = ancestry;
  if (status === 0) {
    if (uptime === null) {
      return {
        exitCode: DEPLOYED_EXIT_CODES.NOT_PROVEN, stdout: line(true),
        stderr: [`data-agent: the fix is deployed, but /healthz gives no usable uptimeSeconds (${String(pre.health.rawUptime)}) — the service is older than this check or broken`],
      };
    }
    if (uptime < SETTLE_SECONDS) {
      return {
        exitCode: DEPLOYED_EXIT_CODES.NOT_SETTLED, stdout: line(true, false),
        stderr: [`data-agent: the fix is deployed but not settled — wait ${SETTLE_SECONDS - uptime} s (a failed deploy is rolled back within this window)`],
      };
    }
    return { exitCode: 0, stdout: line(true, true), stderr: [] };
  }
  if (status === 1) return { exitCode: DEPLOYED_EXIT_CODES.NOT_DEPLOYED, stdout: line(false), stderr: [] };
  if (ancestry.timedOut === true) return notProven([GIT_TIMEOUT]);
  return notProven([`data-agent: git could not compare ${commit} with ${revision} (exit ${status}) — is the commit fetched?`]);
}

/** At most this many shipping paths are printed; `shippingTruncated: true` says there were more. */
export const SAME_CODE_MAX_SHOWN = 20;

/**
 * Whether the running revision R runs the same code as `commit` M, by the predicate merge-deploy uses
 * (docs/superpowers/specs/2026-12/2026-12-08-no-fix-verdicts-same-code-design.md): R and M on one line of
 * history and no path between them that `deploy/ships.sh` (from M) marks SHIP under the `deploy/rsync-filter`
 * of either commit, all read from git objects, not the working tree. 0 same code and settled, 20 different code (diverged, or
 * something that ships differs), 21 not proven, 22 same code but not settled yet. A failure is never "same".
 */
async function runSameCode(commit: string, deps: DeployedDeps): Promise<CommandOutcome> {
  const pre = await deployedPreamble(commit, deps);
  const { revision, uptime } = pre.health;
  const line = (sameCode: boolean | null, shipping: string[] | null, settled: boolean | null = null) =>
    JSON.stringify({
      revision, sameCode, settled, uptimeSeconds: uptime,
      shipping: shipping === null ? null : shipping.slice(0, SAME_CODE_MAX_SHOWN),
      ...(shipping !== null && shipping.length > SAME_CODE_MAX_SHOWN ? { shippingTruncated: true } : {}),
    });
  const notProven = (stderr: string[]): CommandOutcome =>
    ({ exitCode: DEPLOYED_EXIT_CODES.NOT_PROVEN, stdout: line(null, null), stderr });
  const gitFailed = (what: string, res: { status: number | null; timedOut?: boolean }): CommandOutcome =>
    notProven([res.timedOut === true ? GIT_TIMEOUT : `data-agent: ${what} failed (exit ${String(res.status)}) — cannot tell whether the code is the same`]);
  if (!pre.ok) return notProven(pre.stderr);
  const r = pre.health.revision;

  let shipping: string[] = [];
  if (r !== commit) {
    const back = deps.run('git', [...GIT_SAFE, 'merge-base', '--is-ancestor', r, commit]);
    if (back.status !== 0 && back.status !== 1) return gitFailed(`git merge-base --is-ancestor ${r} ${commit}`, back);
    if (back.status === 1) {
      const ahead = deps.run('git', [...GIT_SAFE, 'merge-base', '--is-ancestor', commit, r]);
      if (ahead.status !== 0 && ahead.status !== 1) return gitFailed(`git merge-base --is-ancestor ${commit} ${r}`, ahead);
      if (ahead.status === 1) {
        return {
          exitCode: DEPLOYED_EXIT_CODES.NOT_DEPLOYED, stdout: line(false, null),
          stderr: [`data-agent: ${r} and ${commit} are on different lines of history — not the same code`],
        };
      }
    }
    // --no-renames: with rename detection --name-only names only a rename's destination, so moving
    // src/x.ts to docs/ would read as SKIP although rsync --delete removes src/x.ts (as in merge-deploy).
    // --no-relative: a diff.relative setting run from a subdirectory would hide paths outside it.
    // --ignore-submodules=none: a diff.ignoreSubmodules setting would hide a changed submodule pointer.
    // `--` after the two shas: a file named like a sha must not make git read it as a path.
    const diff = deps.run('git', [...GIT_SAFE, '-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-relative',
      '--ignore-submodules=none', '--name-only', r, commit, '--']);
    if (diff.status !== 0) return gitFailed('git diff', diff);
    const asked = diff.stdout.split('\n').filter((l) => l.length > 0);
    // Git still C-quotes a path with a tab, newline, quote or backslash; such a line is not the path itself,
    // so nothing can be said about it here, whatever the predicate would answer.
    const quoted = asked.find((path) => path.startsWith('"'));
    if (quoted !== undefined) return notProven([`data-agent: git quoted a changed path (${shown(quoted)}) — cannot tell whether the code is the same`]);
    const predicate = deps.run('git', [...GIT_SAFE, 'show', `${commit}:deploy/ships.sh`]);
    if (predicate.status !== 0) return gitFailed(`git show ${commit}:deploy/ships.sh`, predicate);
    // Both filters, as merge-deploy classifies: a filter at M that stopped shipping something must not
    // be the only judge of whether that something differs.
    const shipsUnder: Set<string>[] = [];
    for (const at of [commit, r]) {
      const filter = deps.run('git', [...GIT_SAFE, 'show', `${at}:deploy/rsync-filter`]);
      if (filter.status !== 0) return gitFailed(`git show ${at}:deploy/rsync-filter`, filter);
      const withFiles = deps.withFiles ?? withPrivateFiles;
      let verdict: ReturnType<DeployedDeps['run']>;
      try {
        verdict = withFiles({ 'ships.sh': predicate.stdout, 'rsync-filter': filter.stdout },
          (paths) => deps.run('bash', [paths['ships.sh'], paths['rsync-filter']], diff.stdout));
      } catch (err) {
        return notProven([`data-agent: could not write the predicate's temporary files (${formatError(err)}) — cannot tell whether the code is the same`]);
      }
      if (verdict.status !== 0) {
        return notProven([verdict.timedOut === true
          ? 'data-agent: deploy/ships.sh timed out — cannot tell whether the code is the same'
          : `data-agent: deploy/ships.sh refused the diff (exit ${String(verdict.status)}) — cannot tell whether the code is the same`]);
      }
      const lines = verdict.stdout.split('\n').filter((l) => l.length > 0);
      const odd = lines.find((l) => !/^(SHIP|SKIP) ./.test(l));
      if (odd !== undefined) return notProven([`data-agent: deploy/ships.sh printed an unexpected line: ${shown(odd)}`]);
      // merge-deploy's I2: an answer for fewer paths, or about other paths, says nothing — never "nothing ships".
      const answered = lines.map((l) => l.slice('SHIP '.length));
      if (answered.length !== asked.length || answered.some((path, i) => path !== asked[i])) {
        return notProven([`data-agent: deploy/ships.sh answered for ${answered.length} path(s) other than the ${asked.length} asked about — cannot tell whether the code is the same`]);
      }
      shipsUnder.push(new Set(lines.filter((l) => l.startsWith('SHIP ')).map((l) => l.slice('SHIP '.length))));
    }
    shipping = asked.filter((path) => shipsUnder.some((set) => set.has(path)));
  }
  if (shipping.length > 0) {
    return {
      exitCode: DEPLOYED_EXIT_CODES.NOT_DEPLOYED, stdout: line(false, shipping),
      stderr: [`data-agent: ${shipping.length} path(s) that ship differ between ${r} and ${commit} — not the same code`],
    };
  }
  if (uptime === null) {
    return {
      exitCode: DEPLOYED_EXIT_CODES.NOT_PROVEN, stdout: line(true, shipping),
      stderr: [`data-agent: the code is the same, but /healthz gives no usable uptimeSeconds (${String(pre.health.rawUptime)}) — the service is older than this check or broken`],
    };
  }
  if (uptime < SETTLE_SECONDS) {
    return {
      exitCode: DEPLOYED_EXIT_CODES.NOT_SETTLED, stdout: line(true, shipping, false),
      stderr: [`data-agent: the code is the same but not settled — wait ${SETTLE_SECONDS - uptime} s (a failed deploy is rolled back within this window)`],
    };
  }
  return { exitCode: 0, stdout: line(true, shipping, true), stderr: [] };
}

const failure = (err: unknown): CommandOutcome => ({ exitCode: 1, stdout: null, stderr: [formatError(err)] });

/** Runs one parsed command or usage failure. Never throws: a runtime failure is exit 1 with nothing on stdout. */
export async function runCommand(argv: string[], deps: CommandDeps): Promise<CommandOutcome> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') return { exitCode: 2, stdout: null, stderr: [args.reason, USAGE] };
  try {
    if (args.command === 'deployed') {
      if (deps.deployed === undefined) throw new Error('data-agent: the deployed command needs its health and git dependencies');
      return 'sameCode' in args ? await runSameCode(args.sameCode, deps.deployed) : await runDeployed(args.contains, deps.deployed);
    }
    const result = await deps.client.runSkill(payloadFor(args));
    if (result.refusal !== undefined) {
      return { exitCode: REFUSAL_EXIT_CODES[result.refusal], stdout: JSON.stringify({ refused: result.refusal }), stderr: [] };
    }
    if (args.command === 'snapshot') {
      // fetchSnapshot asks for the task itself; hand it the answer already in hand.
      const report = await fetchSnapshot({
        runSkill: async () => result,
        downloadFile: (url) => deps.client.downloadFile(url),
        writeAtomic: deps.writeAtomic,
      }, args.out);
      return { exitCode: 0, stdout: JSON.stringify(report), stderr: [] };
    }
    if (result.state !== 'TASK_STATE_COMPLETED') {
      const detail = result.message === undefined ? '' : `: ${result.message}`;
      throw new Error(`data-agent: ${args.command} task ended as ${result.state}${detail}`);
    }
    if (result.data.length !== 1) {
      throw new Error(`data-agent: ${args.command} returned ${result.data.length} data parts, expected 1`);
    }
    const line: unknown = JSON.stringify(result.data[0]);
    if (typeof line !== 'string') throw new Error(`data-agent: ${args.command} returned a data part that is not JSON`);
    return { exitCode: 0, stdout: line, stderr: [] };
  } catch (err) {
    return failure(err);
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') { console.error(`${args.reason}\n${USAGE}`); return 2; }
  const baseUrl = process.env.DATA_AGENT_URL;
  if (!baseUrl) { console.error('DATA_AGENT_URL is not set'); return 2; }
  // In the cloud the proxy attaches the real bearer and overrides this header (spec probe П5),
  // so the placeholder is enough there; on the owner's host the real token comes from the env.
  const token = pickToken(process.env.DATA_AGENT_TOKEN);
  const outcome = await runCommand(argv, {
    client: createDataAgentClient(baseUrl, token), writeAtomic: writeFileAtomic,
    // /healthz is public: `deployed` works with no DATA_AGENT_TOKEN, and never sends one.
    deployed: {
      health: () => readServiceRevision(baseUrl),
      run: (command, commandArgs, input) => runLocal(command, commandArgs, DEPLOYED_GIT_TIMEOUT_MS, input),
    },
  });
  if (outcome.stdout !== null) console.log(outcome.stdout);
  for (const line of outcome.stderr) console.error(line);
  return outcome.exitCode;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(formatError(err)); process.exit(1); });
}
