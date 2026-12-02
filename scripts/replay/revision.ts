import { execFileSync } from 'node:child_process';

export interface CodeRevision { commit: string; dirty: boolean }

const CANNOT = 'replay: cannot read the code revision';

const runGit = (args: string[]): string => execFileSync('git', args, { encoding: 'utf8' });

/**
 * The commit of the checkout the tool runs from, and whether the code differs from it: a tracked file
 * changed, or an untracked file under `src/` or `scripts/`. Other untracked files are ignored on
 * purpose: the agent's scratch and output files (in the ignored `tmp/`) say nothing about which code
 * produced an answer.
 */
export function readCodeRevision(run: (args: string[]) => string = runGit): CodeRevision {
  try {
    const commit = run(['rev-parse', 'HEAD']).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('not a commit');
    const tracked = run(['status', '--porcelain', '--untracked-files=no']).trim().length > 0;
    // A new, uncommitted source file changes what the code does just as an edit does.
    const untrackedCode = run(['status', '--porcelain', '--untracked-files=all', '--', 'src', 'scripts'])
      .split('\n').some((line) => line.startsWith('??'));
    return { commit, dirty: tracked || untrackedCode };
  } catch {
    throw new Error(CANNOT);
  }
}
