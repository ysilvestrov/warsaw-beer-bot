import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatLinksReplay, replayLinks, type LinkAnswer, type LinksReplay } from './links';
import { diffLinks, type ReplayFile } from './diff';

// Without -s npm prints its own header lines on stdout before the JSON line.
const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s replay:links -- --snapshot <file> --out <file>',
  '  npm run -s replay:diff -- --before <file> --after <file>',
].join('\n');

export type ReplayArgs =
  | { command: 'links'; snapshot: string; out: string }
  | { command: 'diff'; before: string; after: string }
  | { command: 'usage'; reason: string };

const COMMANDS: Record<string, readonly string[]> = {
  links: ['--snapshot', '--out'],
  diff: ['--before', '--after'],
};

/** Strict, order-independent flags, all required and non-empty: anything else is usage. */
export function parseReplayArgs(argv: string[]): ReplayArgs {
  const usage: ReplayArgs = { command: 'usage', reason: USAGE };
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(COMMANDS, command)) return usage;
  const spec = COMMANDS[command];
  if (rest.length !== spec.length * 2) return usage;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const [name, value] = [rest[i], rest[i + 1]];
    if (!spec.includes(name) || flags.has(name) || value.length === 0) return usage;
    flags.set(name, value);
  }
  if (command === 'diff') return { command, before: flags.get('--before')!, after: flags.get('--after')! };
  const [snapshot, out] = [flags.get('--snapshot')!, flags.get('--out')!];
  // The atomic write would replace the evidence itself with its own answer.
  if (resolve(snapshot) === resolve(out)) return { command: 'usage', reason: `--out must not be the snapshot file\n${USAGE}` };
  return { command: 'links', snapshot, out };
}

export function writeFileAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* the temporary file was never created */ }
    throw err;
  }
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isAnswer = (v: unknown): v is LinkAnswer => v === null || v === 'drop' || (Number.isSafeInteger(v) && (v as number) > 0);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isRevision = (v: unknown): boolean =>
  isRecord(v) && typeof v.commit === 'string' && /^[0-9a-f]{40}$/.test(v.commit) && typeof v.dirty === 'boolean';

function parseReplayFile(path: string, text: string): ReplayFile {
  const notReplay = new Error(`replay: ${path} is not a replay:links file`);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw notReplay; }
  if (!isRecord(value) || typeof value.snapshotSha256 !== 'string') throw notReplay;
  if (!isCount(value.snapshotSchemaVersion) || !isCount(value.codeSchemaHead)) throw notReplay;
  // Absent is a file from a tree older than revisions; present must be well formed.
  if (Object.hasOwn(value, 'codeRevision') && !isRevision(value.codeRevision)) throw notReplay;
  const { counts, results } = value;
  if (!isRecord(counts) || !['replayed', 'pinned', 'noTapRow', 'emptyRef'].every((k) => isCount(counts[k]))) throw notReplay;
  if (!isRecord(results) || !Object.values(results).every(isAnswer)) throw notReplay;
  return value as unknown as ReplayFile;
}

export interface CliDeps {
  replay: (snapshotPath: string) => Promise<LinksReplay>;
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

/** Runs one parsed command. Never throws: a runtime failure is exit 1 with nothing on stdout. */
export async function runCli(argv: string[], deps: CliDeps): Promise<CliOutcome> {
  const args = parseReplayArgs(argv);
  if (args.command === 'usage') return { exitCode: 2, stdout: null, stderr: [args.reason] };
  try {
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
    const revisions = [before.codeRevision, after.codeRevision];
    const dirty = revisions.some((r) => r?.dirty === true);
    const stderr = [
      ...(revisions.some((r) => r === undefined) ? [NO_REVISION_WARNING] : []),
      ...(dirty ? [DIFF_DIRTY_WARNING] : []),
      ...(diff.compared === 0 ? ['replay: nothing was compared — 0 replayable links; this result proves nothing'] : []),
      ...diff.changed.map((c) => `changed ${c.id}: ${show(c.before)} -> ${show(c.after)}`),
      ...diff.onlyInBefore.map((id) => `only in before ${id}: ${show(before.results[id])}`),
      ...diff.onlyInAfter.map((id) => `only in after ${id}: ${show(after.results[id])}`),
    ];
    const sha7 = (r: ReplayFile['codeRevision']) => r?.commit.slice(0, 7) ?? 'unknown';
    const summary = {
      before: sha7(before.codeRevision), after: sha7(after.codeRevision), dirty,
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

export interface Io { out: (line: string) => void; err: (line: string) => void }

export async function main(argv: string[], deps: CliDeps, io: Io): Promise<number> {
  const outcome = await runCli(argv, deps);
  if (outcome.stdout !== null) io.out(outcome.stdout);
  for (const line of outcome.stderr) io.err(line);
  return outcome.exitCode;
}

if (require.main === module) {
  const deps: CliDeps = { replay: replayLinks, writeAtomic: writeFileAtomic, readFile: (path) => readFileSync(path) };
  const io: Io = { out: (line) => console.log(line), err: (line) => console.error(line) };
  main(process.argv.slice(2), deps, io).then(
    (code) => process.exit(code),
    (err) => { console.error(String(err)); process.exit(1); },
  );
}
