import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIX_BRANCH_RE, MARKER_PREFIX, bumpKind, checksState, ecosystemOf, fixEligible, gateOutcome, needsReview,
  parseFixBranch, parseMarker, reconcile, renderMarker,
  type Attempt, type BumpKind, type Ecosystem, type Marker,
} from './core';

/**
 * The reviewer agent's command line over the pure functions in core.ts. It reads only files the agent
 * saved from `gh api` and never touches the network. stdout is exactly one JSON line; exit 0 on success,
 * 2 for wrong arguments or an unreadable input (the reason goes to stderr).
 */
const USAGE = [
  'stdout is exactly one JSON line; use "npm run -s" so npm prints nothing of its own',
  'usage:',
  '  npm run -s deps-reviewer -- state --pr-json <f> --comments-json <f> --checks-json <f>',
  '  npm run -s deps-reviewer -- marker --head <sha> --checks-json <f> --attempt <none|pr|failed|retry>',
  '  npm run -s deps-reviewer -- bump --from <version> --to <version>',
  '  npm run -s deps-reviewer -- eligible --ecosystem <e> --kinds <k,k> --ci-failed <true|false> --breaking <true|false> --attempt <a>',
  '  npm run -s deps-reviewer -- gate-outcome --log <file>',
  '  npm run -s deps-reviewer -- reconcile --agent-prs-json <f> --source-json-dir <dir>',
].join('\n');

const AGENT_SLUG = 'claude';
const AGENT_ASSOCIATION = 'OWNER';
const ATTEMPTS: readonly string[] = ['none', 'pr', 'failed', 'retry'];
const KINDS: readonly string[] = ['major', 'minor', 'patch', 'unknown'];
const ECOSYSTEMS: readonly string[] = ['root-npm', 'extension-npm', 'docker', 'github-actions', 'unknown'];

/** A violation of the command line or of an input file; its message is printed before the usage text. */
class UsageError extends Error {}

/** Each subcommand's flags, all required; docs/agent/deps-reviewer.md must pass exactly these. */
export const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  state: ['--pr-json', '--comments-json', '--checks-json'],
  marker: ['--head', '--checks-json', '--attempt'],
  bump: ['--from', '--to'],
  eligible: ['--ecosystem', '--kinds', '--ci-failed', '--breaking', '--attempt'],
  'gate-outcome': ['--log'],
  reconcile: ['--agent-prs-json', '--source-json-dir'],
};

/** The subcommands this CLI accepts; docs/agent/deps-reviewer.md must call exactly these. */
export const SUBCOMMANDS: readonly string[] = Object.keys(COMMAND_FLAGS);

const FLAG_LIKE = /^--[A-Za-z][A-Za-z0-9-]*$/;

/** Strict, order-independent flags: every flag of the command is required, none repeats, none is unknown. */
function readFlags(command: string, rest: string[]): Map<string, string> {
  const allowed = COMMAND_FLAGS[command];
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    if (!name.startsWith('--')) throw new UsageError(`unexpected argument: ${JSON.stringify(name)}`);
    if (!allowed.includes(name)) throw new UsageError(`unknown flag for ${command}: ${JSON.stringify(name)}`);
    if (flags.has(name)) throw new UsageError(`${name} given more than once`);
    if (i + 1 >= rest.length || FLAG_LIKE.test(rest[i + 1])) throw new UsageError(`${name} needs a value`);
    flags.set(name, rest[i + 1]);
  }
  for (const name of allowed) {
    if (!flags.has(name)) throw new UsageError(`missing required flag: ${name}`);
  }
  return flags;
}

function oneOf<T extends string>(text: string, flag: string, list: readonly string[]): T {
  if (!list.includes(text)) throw new UsageError(`${flag} must be one of ${list.join(', ')}: ${JSON.stringify(text)}`);
  return text as T;
}

function bool(text: string, flag: string): boolean {
  if (text !== 'true' && text !== 'false') throw new UsageError(`${flag} must be true or false: ${JSON.stringify(text)}`);
  return text === 'true';
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new UsageError(`cannot read ${path}`);
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readText(path));
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`${path} is not valid JSON`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function checksFrom(path: string): Record<string, string> {
  const json = readJson(path);
  const runs = isObject(json) ? json.check_runs : undefined;
  if (!Array.isArray(runs)) throw new UsageError(`${path} has no check_runs list`);
  const total = isObject(json) ? json.total_count : undefined;
  if (typeof total === 'number' && total !== runs.length) {
    throw new UsageError(`${path} lists ${runs.length} of ${total} check runs: the snapshot is incomplete`);
  }
  const list = runs.map((r) => {
    const ok = isObject(r) && typeof r.id === 'number' && typeof r.name === 'string'
      && (r.conclusion === null || typeof r.conclusion === 'string');
    if (!ok) throw new UsageError(`${path} has a check run without a numeric id, a name or a conclusion`);
    const run = r as { id: number; name: string; conclusion: string | null };
    return { id: run.id, name: run.name, conclusion: run.conclusion };
  });
  return checksState(list);
}

type Comment = { id: number; createdAt: number; marker: Marker };

/**
 * The agent's own comments carrying a readable marker: made by the `claude` app on the owner's account
 * (`author_association` OWNER), not merely quoting one.
 */
function agentComments(path: string): Comment[] {
  const json = readJson(path);
  if (!Array.isArray(json)) throw new UsageError(`${path} is not a list of comments`);
  const out: Comment[] = [];
  for (const c of json) {
    if (!isObject(c) || typeof c.id !== 'number' || typeof c.body !== 'string' || typeof c.created_at !== 'string') {
      throw new UsageError(`${path} has a comment without id, body or created_at`);
    }
    const app = c.performed_via_github_app;
    const slug = isObject(app) ? app.slug : undefined;
    if (slug !== AGENT_SLUG || c.author_association !== AGENT_ASSOCIATION || !c.body.includes(MARKER_PREFIX)) continue;
    const marker = parseMarker(c.body);
    const createdAt = Date.parse(c.created_at);
    if (marker === null) continue;
    if (Number.isNaN(createdAt)) throw new UsageError(`${path} has a comment with an unreadable created_at`);
    out.push({ id: c.id, createdAt, marker });
  }
  return out;
}

/** The later comment wins; on equal times the one further down the list. */
const latest = (list: Comment[]): Comment | null =>
  list.reduce<Comment | null>((best, c) => (best === null || c.createdAt >= best.createdAt ? c : best), null);

function stateCommand(flags: Map<string, string>): unknown {
  const pr = readJson(flags.get('--pr-json')!);
  const head = isObject(pr) ? pr.head : undefined;
  if (!isObject(head) || typeof head.sha !== 'string' || typeof head.ref !== 'string') {
    throw new UsageError('--pr-json has no head.sha and head.ref');
  }
  const checks = checksFrom(flags.get('--checks-json')!);
  const prev = latest(agentComments(flags.get('--comments-json')!));
  return {
    action: needsReview(prev?.marker ?? null, head.sha, checks) ? 'review' : 'skip',
    commentId: prev?.id ?? null,
    head: head.sha,
    ecosystem: ecosystemOf(head.ref),
    checks,
    attempt: prev?.marker.attempt ?? 'none',
  };
}

function reconcileCommand(flags: Map<string, string>): unknown {
  const prsPath = flags.get('--agent-prs-json')!;
  const prs = readJson(prsPath);
  if (!Array.isArray(prs)) throw new UsageError(`${prsPath} is not a list of pull requests`);
  const actions: { pr: number; source: number; action: string }[] = [];
  for (const p of prs) {
    const ref = isObject(p) && isObject(p.head) ? p.head.ref : undefined;
    if (!isObject(p) || typeof p.number !== 'number' || typeof ref !== 'string') {
      throw new UsageError(`${prsPath} has a pull request without number and head.ref`);
    }
    const source = FIX_BRANCH_RE.test(ref) ? parseFixBranch(ref) : null;
    if (source === null) continue;
    const sourcePath = join(flags.get('--source-json-dir')!, `${source}.json`);
    if (!existsSync(sourcePath)) throw new UsageError(`missing source pull request file ${source}.json for ${ref}`);
    const s = readJson(sourcePath);
    if (!isObject(s) || (s.state !== 'open' && s.state !== 'closed') || typeof s.merged !== 'boolean') {
      throw new UsageError(`${sourcePath} has no state (open|closed) and merged (boolean)`);
    }
    if (s.number !== source) throw new UsageError(`${sourcePath} is not pull request ${source}`);
    actions.push({ pr: p.number, source, action: reconcile({ state: s.state, merged: s.merged }) });
  }
  return { actions };
}

function runCommand(argv: string[]): unknown {
  const [command, ...rest] = argv;
  if (command === undefined) throw new UsageError('missing command');
  if (!SUBCOMMANDS.includes(command)) throw new UsageError(`unknown command: ${JSON.stringify(command)}`);
  const flags = readFlags(command, rest);
  const flag = (name: string): string => flags.get(name)!;
  switch (command) {
    case 'state':
      return stateCommand(flags);
    case 'marker':
      return {
        marker: renderMarker({
          head: flag('--head'),
          checks: checksFrom(flag('--checks-json')),
          attempt: oneOf<Attempt>(flag('--attempt'), '--attempt', ATTEMPTS),
        }),
      };
    case 'bump':
      return { kind: bumpKind(flag('--from'), flag('--to')) };
    case 'eligible': {
      const kinds = flag('--kinds').split(',').map((k) => oneOf<BumpKind>(k, '--kinds', KINDS));
      return {
        eligible: fixEligible({
          ecosystem: oneOf<Ecosystem>(flag('--ecosystem'), '--ecosystem', ECOSYSTEMS),
          kinds,
          ciFailed: bool(flag('--ci-failed'), '--ci-failed'),
          breakingHitsOurCode: bool(flag('--breaking'), '--breaking'),
          attempt: oneOf<Attempt>(flag('--attempt'), '--attempt', ATTEMPTS),
        }),
      };
    }
    case 'gate-outcome':
      return { outcome: gateOutcome(readText(flag('--log'))) };
    default:
      return reconcileCommand(flags);
  }
}

function main(argv: string[]): number {
  try {
    console.log(JSON.stringify(runCommand(argv)));
    return 0;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
}

if (require.main === module) {
  // exitCode, not exit(): exit() can cut a stdout write to a pipe that is still pending.
  process.exitCode = main(process.argv.slice(2));
}
