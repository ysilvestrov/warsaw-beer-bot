/**
 * The agent's check of a remap or release decision file against a snapshot of the bot's database, by the
 * service's own code (spec docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md,
 * «Агент»): the same schema (`parseDecisionFile`), the same reading of each row (`examineRemap`), the
 * same reading of a release's rows (`examineRelease`), the
 * same reading of the issue the rows move to (`readIssue`, from a saved `GET issues/<to>` answer) and
 * the same scope check (`targetScope`, `fitsScope`). What `decide` would refuse, this refuses first, so
 * the owner is never asked to approve a remap the service is sure to turn down.
 *
 * Usage: npm run -s decisions:check-remap -- --snapshot <db> --file <decisions file> [--issue <json>]
 *   --file   a file named `<id>.json`, the id checked against it as the service does;
 *   --issue  for a remap only: the body of `GET repos/ysilvestrov/warsaw-beer-bot/issues/<to>` saved to a file.
 * Prints one line: `check: ok` (exit 0), or `check: <what>` (exit 1) — the first thing that does not
 * hold: `file` (the schema, with the message), `rows.on_to` (a row already on `to`: nothing to propose),
 * `rows.done` (a release row that already has what the file asks for),
 * a `RemapStaleField` or `ReleaseStaleField` of the service (`rows.*`, `to.*`), or `to.unavailable` (the saved answer is not
 * one the service could judge on, unreadable or not JSON). Exit 2 on bad arguments or a snapshot that
 * cannot be opened, with the reason on stderr.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import Database from 'better-sqlite3';
import { parseDecisionFile } from '../../src/domain/decision-file';
import { readIssue } from '../../src/data-agent/github-issue';
import { examineRelease } from '../../src/data-agent/skills/decide-release';
import { examineRemap, fitsScope, targetScope } from '../../src/data-agent/skills/decide-remap';
import type { DB } from '../../src/storage/db';

export interface CheckArgs { snapshot: string; file: string; issue: string | null }

const USAGE = 'usage: npm run -s decisions:check-remap -- --snapshot <db> --file <decisions file> [--issue <json>]';

/** `null` for arguments this command does not take. */
export function parseArgs(argv: string[]): CheckArgs | null {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    // A value that looks like a flag is a missing value, never a path.
    if (!['--snapshot', '--file', '--issue'].includes(flag) || value === undefined || value === '' || value.startsWith('--') || flags.has(flag)) return null;
    flags.set(flag, value);
  }
  const snapshot = flags.get('--snapshot');
  const file = flags.get('--file');
  if (snapshot === undefined || file === undefined) return null;
  return { snapshot, file, issue: flags.get('--issue') ?? null };
}

/** The verdict line for a file against a snapshot, and against the saved issue answer when given. */
export async function check(args: CheckArgs): Promise<string> {
  const name = basename(args.file);
  if (!name.endsWith('.json')) return 'check: file — not a <id>.json file';
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(args.file, 'utf8'));
  } catch {
    // Not the error's text: it would repeat the path, which may hold anything, a newline included.
    return 'check: file — not readable JSON';
  }
  let decision;
  try {
    decision = parseDecisionFile(raw, name.slice(0, -'.json'.length));
  } catch (e) {
    // The schema's messages name fields only, never a value of the file.
    return `check: file — ${(e as Error).message}`;
  }
  if (decision.kind === 'pin') return 'check: file — not a remap or release decision';
  if (decision.kind === 'release' && args.issue !== null) return 'check: file — a release moves rows to no issue';
  const db = new Database(args.snapshot, { readonly: true, fileMustExist: true }) as unknown as DB;
  try {
    if (decision.kind === 'release') {
      const released = examineRelease(db, decision);
      if (released.kind === 'stale') return `check: ${released.field}`;
      return released.release.length === decision.rows.length ? 'check: ok' : 'check: rows.done';
    }
    const state = examineRemap(db, decision);
    if (state.kind === 'stale') return `check: ${state.field}`;
    // A proposal moves every row it names; a row already on `to` means the file is not what to propose.
    if (state.move.length !== decision.rows.length || state.clear.length > 0) return 'check: rows.on_to';
    if (args.issue === null) return 'check: ok';
    // An empty, truncated or unreadable saved answer is not one the service could judge on either.
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(args.issue, 'utf8'));
    } catch {
      return 'check: to.unavailable';
    }
    const issue = await readIssue(decision.to, { fetch: async () => ({ status: 200, json: async () => saved }) });
    if (!issue.ok && issue.reason === 'github_unavailable') return 'check: to.unavailable';
    const target = targetScope(issue as Exclude<typeof issue, { ok: false; reason: 'github_unavailable' }>);
    if (!target.ok) return `check: ${target.field}`;
    return fitsScope(state.move, target.scope) ? 'check: ok' : 'check: to.scope';
  } finally {
    db.close();
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args === null) {
    console.error(USAGE);
    return 2;
  }
  let line: string;
  try {
    line = await check(args);
  } catch (e) {
    console.error(`decisions:check-remap: ${(e as Error).message}`);
    return 2;
  }
  console.log(line);
  return line === 'check: ok' ? 0 : 1;
}

if (require.main === module) void main().then((code) => { process.exitCode = code; });
