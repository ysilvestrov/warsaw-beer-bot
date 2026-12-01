import { createHash } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createDataAgentClient, type DataAgentClient, type SkillResult } from './client';
import type { RefusalReason } from '../../src/data-agent/skills/refusal';

const USAGE = [
  'usage:',
  '  npm run data-agent -- snapshot --out <file>',
  '  npm run data-agent -- search --query <text>',
  '  npm run data-agent -- hydrate --bids <n,n,...>',
  '  npm run data-agent -- adjudicate --issue <n> [--limit <n>] [--after-beer-id <n>]',
  '  npm run data-agent -- closeout --issue <n>',
].join('\n');

export type CliArgs =
  | { command: 'snapshot'; out: string }
  | { command: 'search'; query: string }
  | { command: 'hydrate'; bids: number[] }
  | { command: 'adjudicate'; issue: number; limit?: number; afterBeerId?: number }
  | { command: 'closeout'; issue: number }
  | { command: 'usage'; reason: string };

/** The process exit code for each refusal reason; the closed list lives in the refusal module. */
export const REFUSAL_EXIT_CODES: Record<RefusalReason, number> = {
  invalid_input: 10,
  busy: 11,
  circuit_open: 12,
  budget_exhausted: 13,
  canary_failed: 14,
};

const MAX_BIDS = 50;
const DIGITS = /^[0-9]+$/;

/** A plain decimal integer of at least `min`, or null. */
function wholeNumber(text: string, min: number): number | null {
  if (!DIGITS.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= min ? n : null;
}

function bidList(text: string): number[] | null {
  const items = text.split(',').map((item) => wholeNumber(item, 1));
  const bids = items.filter((n): n is number => n !== null);
  if (bids.length !== items.length || bids.length > MAX_BIDS || new Set(bids).size !== bids.length) return null;
  return bids;
}

type FlagSpec = { required: boolean };
const COMMANDS: Record<string, Record<string, FlagSpec>> = {
  snapshot: { '--out': { required: true } },
  search: { '--query': { required: true } },
  hydrate: { '--bids': { required: true } },
  adjudicate: { '--issue': { required: true }, '--limit': { required: false }, '--after-beer-id': { required: false } },
  closeout: { '--issue': { required: true } },
};

/** Strict, order-independent flags: an unknown or repeated flag, or a flag without a value, gives null. */
function readFlags(spec: Record<string, FlagSpec>, rest: string[]): Map<string, string> | null {
  const flags = new Map<string, string>();
  if (rest.length % 2 !== 0) return null;
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    if (!(name in spec) || flags.has(name)) return null;
    flags.set(name, rest[i + 1]);
  }
  for (const [name, { required }] of Object.entries(spec)) {
    if (required && !flags.has(name)) return null;
  }
  return flags;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const usage: CliArgs = { command: 'usage', reason: USAGE };
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(COMMANDS, command)) return usage;
  const flags = readFlags(COMMANDS[command], rest);
  if (flags === null) return usage;
  const number = (flag: string, min: number): number | null | undefined => {
    const text = flags.get(flag);
    return text === undefined ? undefined : wholeNumber(text, min);
  };
  switch (command) {
    case 'snapshot': {
      const out = flags.get('--out')!;
      return out.length > 0 ? { command, out } : usage;
    }
    case 'search': {
      const query = flags.get('--query')!;
      return query.length > 0 ? { command, query } : usage;
    }
    case 'hydrate': {
      const bids = bidList(flags.get('--bids')!);
      return bids === null ? usage : { command, bids };
    }
    case 'closeout': {
      const issue = number('--issue', 1);
      return typeof issue === 'number' ? { command, issue } : usage;
    }
    default: {
      const issue = number('--issue', 1);
      const limit = number('--limit', 1);
      const afterBeerId = number('--after-beer-id', 0);
      if (typeof issue !== 'number' || limit === null || afterBeerId === null) return usage;
      return {
        command: 'adjudicate', issue,
        ...(limit === undefined ? {} : { limit }),
        ...(afterBeerId === undefined ? {} : { afterBeerId }),
      };
    }
  }
}

export function writeFileAtomic(path: string, data: Buffer): void {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* the temporary file was never created */ }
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

export interface SnapshotDeps {
  runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>;
  downloadFile: (url: string) => Promise<Buffer>;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: Buffer) => void;
}

export async function fetchSnapshot(
  deps: SnapshotDeps, out: string,
): Promise<{ bytes: number; sha256: string; schemaVersion: number }> {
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
  let plain: Buffer;
  try { plain = gunzipSync(packed); } catch (err) {
    throw new Error('data-agent: snapshot is not a valid gzip', { cause: err });
  }
  deps.writeAtomic(out, plain);
  return { bytes: plain.length, sha256: file.sha256, schemaVersion };
}

export interface CommandDeps {
  client: Pick<DataAgentClient, 'runSkill' | 'downloadFile'>;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: Buffer) => void;
}

export interface CommandOutcome {
  exitCode: number;
  /** The single JSON line for stdout, or null when nothing may be printed. */
  stdout: string | null;
  stderr: string[];
}

const payloadFor = (args: Exclude<CliArgs, { command: 'usage' }>): Record<string, unknown> => {
  switch (args.command) {
    case 'snapshot': return { skill: 'snapshot' };
    case 'search': return { skill: 'search', op: 'search', query: args.query };
    case 'hydrate': return { skill: 'search', op: 'hydrate', bids: args.bids };
    case 'closeout': return { skill: 'closeout', issue: args.issue };
    case 'adjudicate': {
      const { command, ...input } = args;
      return { skill: command, ...input };
    }
  }
};

const failure = (err: unknown): CommandOutcome => ({ exitCode: 1, stdout: null, stderr: [formatError(err)] });

/** Runs one parsed command or usage failure. Never throws: a runtime failure is exit 1 with nothing on stdout. */
export async function runCommand(argv: string[], deps: CommandDeps): Promise<CommandOutcome> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') return { exitCode: 2, stdout: null, stderr: [args.reason] };
  try {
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
    return { exitCode: 0, stdout: JSON.stringify(result.data[0]), stderr: [] };
  } catch (err) {
    return failure(err);
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') { console.error(args.reason); return 2; }
  const baseUrl = process.env.DATA_AGENT_URL;
  if (!baseUrl) { console.error('DATA_AGENT_URL is not set'); return 2; }
  // In the cloud the proxy attaches the real bearer and overrides this header (spec probe П5),
  // so the placeholder is enough there; on the owner's host the real token comes from the env.
  const token = pickToken(process.env.DATA_AGENT_TOKEN);
  const outcome = await runCommand(argv, { client: createDataAgentClient(baseUrl, token), writeAtomic: writeFileAtomic });
  if (outcome.stdout !== null) console.log(outcome.stdout);
  for (const line of outcome.stderr) console.error(line);
  return outcome.exitCode;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(formatError(err)); process.exit(1); });
}
