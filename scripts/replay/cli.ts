import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pickToken, REFUSAL_EXIT_CODES, writeFileAtomic as writeBytesAtomic } from '../data-agent-client/cli';
import { remoteSearchFor, type RemoteSearchOptions } from '../data-agent-client/remote-search';
import type { BeerSearch } from '../../src/sources/untappd/search';
import type { ProbeScope } from '../../src/jobs/adjudicate-issue-rows';
import { formatLinksReplay, replayLinks, type LinkAnswer, type LinksReplay } from './links';
import { diffLinks, type ReplayFile } from './diff';
import { formatIssueReplay, replayIssue, type IssueReplayDeps, type IssueReplayOutcome } from './issue';
import { diffIssueReplays, parseIssueReplayFile, type IssueReplayFile } from './issue-diff';

// Without -s npm prints its own header lines on stdout before the JSON line.
const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s replay:links -- --snapshot <file> --out <file>',
  '  npm run -s replay:diff -- --before <file> --after <file>',
  '  npm run -s replay:issue -- --snapshot <file> (--issue <n> | --beer-ids <n,n,...>) --out <file> [--calls-per-row <n>] [--max-rows <n>]',
  '  npm run -s replay:issue-diff -- --before <file> --after <file>',
  'replay:issue reaches Untappd only through the data-agent: DATA_AGENT_URL (and DATA_AGENT_TOKEN on a host without the proxy)',
].join('\n');

const DEFAULT_CALLS_PER_ROW = 8;

export type ReplayArgs =
  | { command: 'links'; snapshot: string; out: string }
  | { command: 'diff'; before: string; after: string }
  | { command: 'issue'; snapshot: string; scope: ProbeScope; out: string; callsPerRow: number; maxRows: number | null }
  | { command: 'issue-diff'; before: string; after: string }
  | { command: 'usage'; reason: string };

type FlagSpec = Record<string, { required: boolean }>;
const REQUIRED = { required: true };
const COMMANDS: Record<string, FlagSpec> = {
  links: { '--snapshot': REQUIRED, '--out': REQUIRED },
  diff: { '--before': REQUIRED, '--after': REQUIRED },
  issue: { '--snapshot': REQUIRED, '--issue': { required: false }, '--beer-ids': { required: false }, '--out': REQUIRED, '--calls-per-row': { required: false }, '--max-rows': { required: false } },
  'issue-diff': { '--before': REQUIRED, '--after': REQUIRED },
};

/** A usage violation; its message is the one-line reason printed before the usage text. */
class UsageError extends Error {}

const MAX_SHOWN = 40;
const shown = (text: string): string => JSON.stringify(text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text);

/** A bare option token, as opposed to a value that merely begins with dashes. */
const FLAG_LIKE = /^--[A-Za-z][A-Za-z0-9-]*$/;

/** Strict, order-independent flags with non-empty values; every violation names what was wrong. */
function readFlags(command: string, spec: FlagSpec, rest: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    if (!name.startsWith('--')) throw new UsageError(`unexpected argument: ${shown(name)}`);
    if (!Object.hasOwn(spec, name)) throw new UsageError(`unknown flag for ${command}: ${shown(name)}`);
    if (flags.has(name)) throw new UsageError(`${name} given more than once`);
    if (i + 1 >= rest.length || FLAG_LIKE.test(rest[i + 1])) throw new UsageError(`${name} needs a value`);
    if (rest[i + 1].length === 0) throw new UsageError(`${name} must not be empty`);
    flags.set(name, rest[i + 1]);
  }
  for (const [name, { required }] of Object.entries(spec)) {
    if (required && !flags.has(name)) throw new UsageError(`missing required flag: ${name}`);
  }
  return flags;
}

/** True when both names reach one file: the OS resolves symlinks and `..` itself. A stat error (absent, vanished) is "not the same". */
function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    const [x, y] = [statSync(a), statSync(b)];
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function positive(flag: string, text: string): number {
  const n = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(`${flag} must be a positive integer: ${shown(text)}`);
  }
  return n;
}

/** Exactly one of `--issue <n>` and `--beer-ids <n,n,...>` (distinct ids, rows without an issue). */
function scopeOf(flags: Map<string, string>): ProbeScope {
  const [issue, ids] = [flags.get('--issue'), flags.get('--beer-ids')];
  if ((issue === undefined) === (ids === undefined)) throw new UsageError('exactly one of --issue and --beer-ids is required');
  if (issue !== undefined) return positive('--issue', issue);
  const beerIds = ids!.split(',').map((id) => positive('--beer-ids', id));
  if (new Set(beerIds).size !== beerIds.length) throw new UsageError('--beer-ids must not repeat an id');
  return { beerIds };
}

function parseArgs(argv: string[]): Exclude<ReplayArgs, { command: 'usage' }> {
  const [command, ...rest] = argv;
  if (command === undefined) throw new UsageError('missing command');
  if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`unknown command: ${shown(command)}`);
  const flags = readFlags(command, COMMANDS[command], rest);
  const flag = (name: string): string => flags.get(name)!;
  if (command === 'diff' || command === 'issue-diff') return { command, before: flag('--before'), after: flag('--after') };
  const [snapshot, out] = [flag('--snapshot'), flag('--out')];
  // The atomic write would replace the evidence itself with its own answer.
  if (sameFile(snapshot, out)) throw new UsageError('--out must not be the snapshot file');
  if (command === 'links') return { command, snapshot, out };
  const callsPerRow = flags.has('--calls-per-row') ? positive('--calls-per-row', flag('--calls-per-row')) : DEFAULT_CALLS_PER_ROW;
  const maxRows = flags.has('--max-rows') ? positive('--max-rows', flag('--max-rows')) : null;
  return { command: 'issue', snapshot, scope: scopeOf(flags), out, callsPerRow, maxRows };
}

/** Parses argv; a usage violation comes back as its reason line followed by the usage text. */
export function parseReplayArgs(argv: string[]): ReplayArgs {
  try {
    return parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) return { command: 'usage', reason: `${err.message}\n${USAGE}` };
    throw err;
  }
}

/** Same staging as the data-agent client: a file already at `<path>.tmp` (or any other name) is never opened. */
export function writeFileAtomic(path: string, data: string): void {
  writeBytesAtomic(path, Buffer.from(data));
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isAnswer = (v: unknown): v is LinkAnswer => v === null || v === 'drop' || (Number.isSafeInteger(v) && (v as number) > 0);
const isSha256 = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isRevision = (v: unknown): boolean =>
  isRecord(v) && typeof v.commit === 'string' && /^[0-9a-f]{40}$/.test(v.commit) && typeof v.dirty === 'boolean';

function parseReplayFile(path: string, text: string): ReplayFile {
  const notReplay = new Error(`replay: ${path} is not a replay:links file`);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw notReplay; }
  if (!isRecord(value) || !isSha256(value.snapshotSha256)) throw notReplay;
  if (!isCount(value.snapshotSchemaVersion) || !isCount(value.codeSchemaHead)) throw notReplay;
  // Absent is a file from a tree older than revisions; present must be well formed.
  if (Object.hasOwn(value, 'codeRevision') && !isRevision(value.codeRevision)) throw notReplay;
  const { counts, results } = value;
  if (!isRecord(counts) || !['replayed', 'pinned', 'noTapRow', 'emptyRef'].every((k) => isCount(counts[k]))) throw notReplay;
  if (!isRecord(results) || !Object.values(results).every(isAnswer)
    || !Object.keys(results).every((k) => /^[1-9][0-9]*$/.test(k) && Number.isSafeInteger(Number(k)))) throw notReplay;
  return value as unknown as ReplayFile;
}

/** What the command line decides about one replay:issue run; the remote search is bound elsewhere. */
export interface IssueRun { snapshotPath: string; workDir: string; scope: ProbeScope; callsPerRow: number; maxRows: number | null }

export interface CliDeps {
  replay: (snapshotPath: string) => Promise<LinksReplay>;
  /** replay:issue bound to this process's one remote client; null when DATA_AGENT_URL is unset. */
  issueReplay: ((run: IssueRun) => Promise<IssueReplayOutcome>) | null;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: string) => void;
  readFile: (path: string) => Buffer;
}

export interface CliOutcome {
  exitCode: number;
  /** The single JSON line for stdout, or null when nothing may be printed. */
  stdout: string | null;
  stderr: string[];
}

const DIRTY_WARNING = 'replay: working tree is dirty — this file does not describe a commit';
const DIFF_DIRTY_WARNING = 'replay: a file was produced by a dirty working tree — it does not describe a commit';
const NO_REVISION_WARNING = 'replay: a file carries no code revision';

const show = (v: LinkAnswer) => JSON.stringify(v);

const MAX_RUN_SKEW_MS = 6 * 60 * 60 * 1000;

const sha7 = (r: ReplayFile['codeRevision']) => r?.commit.slice(0, 7) ?? 'unknown';

/**
 * The revision fields that lead every comparison's stdout, then the snapshot both files were made on
 * (the diff has already refused two snapshots), and the warnings that go with them.
 */
function revisionsOf(before: ReplayFile | IssueReplayFile, after: ReplayFile | IssueReplayFile) {
  const revisions = [before.codeRevision, after.codeRevision];
  const dirty = revisions.some((r) => r?.dirty === true);
  return {
    head: { before: sha7(before.codeRevision), after: sha7(after.codeRevision), dirty, snapshotSha256: before.snapshotSha256 },
    warnings: [
      ...(revisions.some((r) => r === undefined) ? [NO_REVISION_WARNING] : []),
      ...(dirty ? [DIFF_DIRTY_WARNING] : []),
    ],
  };
}

async function runIssue(args: Extract<ReplayArgs, { command: 'issue' }>, issueReplay: NonNullable<CliDeps['issueReplay']>, deps: CliDeps): Promise<CliOutcome> {
  const outcome = await issueReplay({
    snapshotPath: args.snapshot, workDir: dirname(resolve(args.out)), scope: args.scope, callsPerRow: args.callsPerRow, maxRows: args.maxRows,
  });
  if ('refused' in outcome) {
    return { exitCode: REFUSAL_EXIT_CODES[outcome.refused], stdout: JSON.stringify({ refused: outcome.refused }), stderr: [] };
  }
  if ('canaryFailed' in outcome) {
    return { exitCode: REFUSAL_EXIT_CODES.canary_failed, stdout: JSON.stringify({ canaryFailed: true }), stderr: [] };
  }
  deps.writeAtomic(args.out, formatIssueReplay(outcome));
  const { issue, counts, stoppedBy, maxRows, snapshotSchemaVersion, codeSchemaHead } = outcome;
  return {
    exitCode: 0,
    stdout: JSON.stringify({ issue, counts, stoppedBy, maxRows, snapshotSchemaVersion, codeSchemaHead, schemaMismatch: snapshotSchemaVersion !== codeSchemaHead }),
    stderr: [
      ...(outcome.codeRevision.dirty ? [DIRTY_WARNING] : []),
      ...(counts.probed === 0 ? ['replay: no row was probed — this result proves nothing'] : []),
    ],
  };
}

function runIssueDiff(args: Extract<ReplayArgs, { command: 'issue-diff' }>, deps: CliDeps): CliOutcome {
  const before = parseIssueReplayFile(args.before, deps.readFile(args.before).toString('utf8'));
  const after = parseIssueReplayFile(args.after, deps.readFile(args.after).toString('utf8'));
  const diff = diffIssueReplays(before, after);
  const { head, warnings } = revisionsOf(before, after);
  // Live search answers change from day to day: two runs far apart can differ without any code change.
  const [maxRowsBefore, maxRowsAfter] = [before.maxRows ?? null, after.maxRows ?? null];
  const skewed = Math.abs(Date.parse(after.probedAt) - Date.parse(before.probedAt)) > MAX_RUN_SKEW_MS;
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      issue: before.issue, ...head, maxRowsBefore, maxRowsAfter, probedAtBefore: before.probedAt, probedAtAfter: after.probedAt,
      paired: diff.paired, rescuedBefore: diff.rescuedBefore, rescuedAfter: diff.rescuedAfter,
      newlyRescued: diff.newlyRescued, lostRescue: diff.lostRescue, rescueMoved: diff.rescueMoved,
      rescuedAfterInconclusive: diff.rescuedAfterInconclusive, inconclusiveAfterRescued: diff.inconclusiveAfterRescued,
      notPaired: diff.notPaired, inconclusive: { before: diff.inconclusive.before, after: diff.inconclusive.after },
    }),
    stderr: [
      ...warnings,
      ...(maxRowsBefore !== maxRowsAfter
        ? [`replay: the two runs used different --max-rows (${maxRowsBefore ?? 'none'} vs ${maxRowsAfter ?? 'none'}) — only rows probed by both are compared`]
        : []),
      ...(skewed ? ['replay: the two runs are more than 6 hours apart — live search answers may have changed between them'] : []),
      ...(diff.paired === 0 ? ['replay: nothing was paired — this result proves nothing'] : []),
    ],
  };
}

/** Runs one parsed command. Never throws: a runtime failure is exit 1 with nothing on stdout. */
export async function runCli(argv: string[], deps: CliDeps): Promise<CliOutcome> {
  const args = parseReplayArgs(argv);
  if (args.command === 'usage') return { exitCode: 2, stdout: null, stderr: [args.reason] };
  if (args.command === 'issue' && deps.issueReplay === null) {
    return { exitCode: 2, stdout: null, stderr: [`DATA_AGENT_URL is not set\n${USAGE}`] };
  }
  try {
    if (args.command === 'issue') return await runIssue(args, deps.issueReplay!, deps);
    if (args.command === 'issue-diff') return runIssueDiff(args, deps);
    if (args.command === 'links') {
      const replay = await deps.replay(args.snapshot);
      deps.writeAtomic(args.out, formatLinksReplay(replay));
      const { counts, snapshotSchemaVersion, codeSchemaHead } = replay;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ counts, snapshotSchemaVersion, codeSchemaHead, schemaMismatch: snapshotSchemaVersion !== codeSchemaHead }),
        stderr: replay.codeRevision.dirty ? [DIRTY_WARNING] : [],
      };
    }
    const before = parseReplayFile(args.before, deps.readFile(args.before).toString('utf8'));
    const after = parseReplayFile(args.after, deps.readFile(args.after).toString('utf8'));
    const diff = diffLinks(before, after);
    const { head, warnings } = revisionsOf(before, after);
    const stderr = [
      ...warnings,
      ...(diff.compared === 0 ? ['replay: nothing was compared — 0 replayable links; this result proves nothing'] : []),
      ...diff.changed.map((c) => `changed ${c.id}: ${show(c.before)} -> ${show(c.after)}`),
      ...diff.onlyInBefore.map((id) => `only in before ${id}: ${show(before.results[id])}`),
      ...diff.onlyInAfter.map((id) => `only in after ${id}: ${show(after.results[id])}`),
    ];
    const summary = {
      ...head,
      compared: diff.compared, changed: diff.changed.length,
      onlyInBefore: diff.onlyInBefore.length, onlyInAfter: diff.onlyInAfter.length,
    };
    // A link answered by one tree and not by the other (e.g. an empty-ref rule moved) is a change too.
    const anyChange = summary.changed + summary.onlyInBefore + summary.onlyInAfter > 0;
    return { exitCode: anyChange ? 3 : 0, stdout: JSON.stringify(summary), stderr };
  } catch (err) {
    return { exitCode: 1, stdout: null, stderr: [String(err)] };
  }
}

/**
 * replay:issue over the data-agent named by the environment: one remote client for the process, its
 * last reported search budget fed to the run (null until the first answer, which does not stop it).
 */
export function issueReplayFromEnv(
  env: Record<string, string | undefined>,
  connect: (baseUrl: string, token: string, opts: RemoteSearchOptions) => BeerSearch = remoteSearchFor,
  extra: Pick<IssueReplayDeps, 'codeRevision' | 'sleep' | 'now'> = {},
): CliDeps['issueReplay'] {
  const baseUrl = env.DATA_AGENT_URL;
  if (!baseUrl) return null;
  let budget: { search: number } | null = null;
  const search = connect(baseUrl, pickToken(env.DATA_AGENT_TOKEN), { onBudget: (remaining) => { budget = remaining; } });
  return (run) => replayIssue({ ...run, ...extra, search, budget: () => budget });
}

export interface Io { out: (line: string) => void; err: (line: string) => void }

export async function main(argv: string[], deps: CliDeps, io: Io): Promise<number> {
  const outcome = await runCli(argv, deps);
  if (outcome.stdout !== null) io.out(outcome.stdout);
  for (const line of outcome.stderr) io.err(line);
  return outcome.exitCode;
}

if (require.main === module) {
  const deps: CliDeps = {
    replay: replayLinks, writeAtomic: writeFileAtomic, readFile: (path) => readFileSync(path),
    issueReplay: issueReplayFromEnv(process.env),
  };
  const io: Io = { out: (line) => console.log(line), err: (line) => console.error(line) };
  main(process.argv.slice(2), deps, io).then(
    (code) => process.exit(code),
    (err) => { console.error(String(err)); process.exit(1); },
  );
}
