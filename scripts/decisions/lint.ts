/**
 * The CI check of decision files (spec docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md,
 * «Файл рішення»). Merging a PR that adds `decisions/<id>.json` is the human's consent to a write in the
 * production database, so:
 *   (a) every `decisions/*.json` passes the service's own schema, with the id taken from its file name,
 *       is a regular file of at most 64 KiB, and the directory holds nothing else but a regular README.md;
 *   (b) with `--base <ref>`: a PR that adds, changes or deletes a decision file changes nothing outside
 *       `decisions/` — consent to a pin must never also be consent to code, or the other way round;
 *   (c) at most one pin file per `beer.id`: a redone decision carries a new date in its name, and a
 *       superseded file left beside it would be executed first (files run in name order);
 *   (d) remap files (spec 2026-12-08-agent-decisions-remap-design.md): a row moves out of one issue
 *       at most once (one file per row and `from`), and the moves of one row form no cycle — a
 *       reverse remap deletes the forward file, which would otherwise, as standing consent, move the
 *       row back again;
 *   (e) release files (spec 2026-12-26-weekly-decisions-design.md): at most one per row and `from`; a
 *       release out of an issue is a move to "no issue" (0) and counts in the cycles of (d) together
 *       with the remaps. One of `from` 0 moves nothing.
 *
 * Usage: npm run -s decisions:lint -- [--base <ref>]   (from the repository root)
 * Exit:  0 and `decisions: <n> file(s) ok`; 1 and one line per problem; 2 on bad arguments.
 *
 * The data-agent re-checks (b) on its own from GitHub before it writes (src/data-agent/merge-proof.ts),
 * so a PR that weakened this file would still not get its decision executed.
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DECISION_ID_RE, parseDecisionFile, type ReleaseDecision, type RemapDecision } from '../../src/domain/decision-file';

export const DIR = 'decisions';
const README = `${DIR}/README.md`;
// A real decision is well under 2 KiB. GitHub's contents API stops sending a file's content above
// 1 MB, and the service refuses such a file for good (decision_not_merged): a merged approval that
// could never run. The limit sits far below that.
const MAX_BYTES = 64 * 1024;

/** Problems of the files in `<root>/decisions/` (empty when all are valid), and how many decision files there are. */
export function lintDirectory(root: string): { count: number; problems: string[] } {
  const dir = join(root, DIR);
  let names: string[];
  try {
    // lstat, not stat: a symlink named `decisions` would make this check read files that live, and
    // change, elsewhere in the tree.
    if (lstatSync(dir).isSymbolicLink()) return { count: 0, problems: [`${DIR}: a symlink, not a real directory`] };
    names = readdirSync(dir).sort();
  } catch (e) {
    // No directory at all carries no decision; anything else (a file named `decisions`, no permission) is a problem.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { count: 0, problems: [] };
    return { count: 0, problems: [`${DIR}: cannot be read as a directory`] };
  }
  let count = 0;
  const problems: string[] = [];
  const fileOfBeer = new Map<number, string>();
  const moves: Moving[] = [];
  for (const name of names) {
    const path = `${DIR}/${name}`;
    if (path === README) {
      // lstat: a directory under this name would hide everything in it from the checks below, a
      // symlink would point anywhere.
      if (!lstatSync(join(dir, name)).isFile()) problems.push(`${path}: not a regular file`);
      continue;
    }
    const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : null;
    if (id === null || !DECISION_ID_RE.test(id)) {
      problems.push(`${path}: not a decision file (only <YYYY-MM-DD>-pin-<beer_id>.json, <YYYY-MM-DD>-remap-<from>-<to>.json, <YYYY-MM-DD>-release-<from>.json and README.md belong in ${DIR}/)`);
      continue;
    }
    // A symlink or a directory under a decision name is never read through.
    const entry = lstatSync(join(dir, name));
    if (!entry.isFile()) {
      problems.push(`${path}: not a regular file`);
      continue;
    }
    count++;
    if (entry.size > MAX_BYTES) {
      problems.push(`${path}: ${entry.size} bytes, more than the ${MAX_BYTES} a decision file may have`);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      problems.push(`${path}: not valid JSON`);
      continue;
    }
    let decision;
    try {
      decision = parseDecisionFile(raw, id);
    } catch (e) {
      problems.push(`${path}: ${(e as Error).message}`);
      continue;
    }
    if (decision.kind !== 'pin') {
      moves.push({ path, d: decision });
      continue;
    }
    const beerId = decision.beer.id;
    const first = fileOfBeer.get(beerId);
    if (first === undefined) fileOfBeer.set(beerId, path);
    else problems.push(`${path}: decides beer ${beerId} again (${first}); at most one decision per beer in ${DIR}/`);
  }
  problems.push(...moveProblems(moves));
  return { count, problems };
}

type Moving = { path: string; d: RemapDecision | ReleaseDecision };

/** Rules (d) and (e), over the remap and release files that passed the schema, in name order. */
function moveProblems(files: Moving[]): string[] {
  const problems: string[] = [];
  const firstOut = new Map<string, string>(); // `${kind} ${beerId} ${from}` → the file that moves it out
  const edges = new Map<number, { from: number; to: number; path: string }[]>();
  for (const { path, d } of files) {
    const to = d.kind === 'remap' ? d.to : 0;
    const what = d.kind === 'remap' ? 'moves' : 'releases';
    for (const row of d.rows) {
      const key = `${d.kind} ${row.beerId} ${d.from}`;
      const first = firstOut.get(key);
      if (first === undefined) firstOut.set(key, path);
      else problems.push(`${path}: ${what} beer ${row.beerId} out of #${d.from} again (${first}); at most one ${d.kind} per row and issue in ${DIR}/`);
      if (d.from === to) continue; // a release of a row without an issue: nothing moves
      const moves = edges.get(row.beerId);
      if (moves === undefined) edges.set(row.beerId, [{ from: d.from, to, path }]);
      else moves.push({ from: d.from, to, path });
    }
  }
  for (const [beerId, moves] of edges) {
    const cycle = findCycle(moves);
    if (cycle !== null) {
      problems.push(`${cycle.join(', ')}: move beer ${beerId} in a cycle; a decision that moves a row back deletes the file it reverses`);
    }
  }
  return problems;
}

/** The files of one cycle among a row's moves (sorted, distinct), or null when the moves form none. */
export function findCycle(moves: { from: number; to: number; path: string }[]): string[] | null {
  const out = new Map<number, { to: number; path: string }[]>();
  for (const m of moves) {
    const list = out.get(m.from);
    if (list === undefined) out.set(m.from, [m]);
    else list.push(m);
  }
  // Depth-first with an explicit stack: a long legitimate chain must not exhaust the call stack.
  const done = new Set<number>();
  for (const start of out.keys()) {
    if (done.has(start)) continue;
    // Each frame: an issue on the current path, the file that led to it, and the next edge to try.
    const stack: { issue: number; via: string | null; next: number }[] = [{ issue: start, via: null, next: 0 }];
    const onPath = new Set<number>([start]);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const edge = (out.get(top.issue) ?? [])[top.next++];
      if (edge === undefined) {
        stack.pop();
        onPath.delete(top.issue);
        done.add(top.issue);
        continue;
      }
      if (onPath.has(edge.to)) {
        const at = stack.findIndex((f) => f.issue === edge.to);
        const files = [...stack.slice(at + 1).map((f) => f.via as string), edge.path];
        return [...new Set(files)].sort();
      }
      if (done.has(edge.to)) continue;
      stack.push({ issue: edge.to, via: edge.path, next: 0 });
      onPath.add(edge.to);
    }
  }
  return null;
}

const isDecisionChange = (path: string) => path.startsWith(`${DIR}/`) && path !== README;

/** Problems of a PR's changed paths: a decision file changed together with anything outside `decisions/`. */
export function lintChangedPaths(paths: string[]): string[] {
  const decisions = paths.filter(isDecisionChange);
  if (decisions.length === 0) return [];
  return paths
    .filter((p) => !p.startsWith(`${DIR}/`))
    .map((p) => `${p}: changed together with a decision file (${decisions.join(', ')}); a PR that carries a decision carries nothing else`);
}

export type Git = (args: string[]) => string;

const realGit = (cwd: string): Git => (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The paths a PR changed against `base`, from the merge base (`<base>...HEAD`). Renames are split into
 * a deletion and an addition (`--no-renames`), so moving a file into `decisions/` still names its source;
 * `core.quotePath=false` keeps a non-ASCII path raw instead of C-quoted.
 */
export function changedPaths(git: Git, base: string): string[] {
  return git(['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', `${base}...HEAD`, '--'])
    .split('\n')
    .filter((p) => p !== '');
}

export function lint(i: { root: string; base: string | null; git?: Git }): { code: 0 | 1; lines: string[] } {
  const { count, problems } = lintDirectory(i.root);
  if (i.base !== null) {
    try {
      problems.push(...lintChangedPaths(changedPaths(i.git ?? realGit(i.root), i.base)));
    } catch {
      problems.push(`cannot list the paths changed against ${i.base} (is its history fetched?)`);
    }
  }
  if (problems.length > 0) return { code: 1, lines: problems };
  return { code: 0, lines: [`decisions: ${count} file(s) ok`] };
}

const USAGE = 'usage: npm run -s decisions:lint -- [--base <ref>]';

/** `null` for arguments this command does not take. A ref that starts with `-` would be read by git as an option. */
export function parseArgs(argv: string[]): { base: string | null } | null {
  if (argv.length === 0) return { base: null };
  if (argv.length === 2 && argv[0] === '--base' && argv[1] !== '' && !argv[1].startsWith('-')) return { base: argv[1] };
  return null;
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  if (args === null) {
    console.error(USAGE);
    return 2;
  }
  const r = lint({ root: process.cwd(), base: args.base });
  for (const line of r.lines) console.log(line);
  return r.code;
}

if (require.main === module) process.exitCode = main();
