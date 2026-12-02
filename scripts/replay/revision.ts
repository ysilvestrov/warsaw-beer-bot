import { execFileSync } from 'node:child_process';

export interface CodeRevision { commit: string; dirty: boolean }

const CANNOT = 'replay: cannot read the code revision';

const runGit = (args: string[]): string => execFileSync('git', args, { encoding: 'utf8' });

/**
 * The commit of the checkout the tool runs from, and whether tracked files differ from it. Untracked
 * files are ignored on purpose: the agent's own scratch and output files are untracked and say
 * nothing about which code produced an answer.
 */
export function readCodeRevision(run: (args: string[]) => string = runGit): CodeRevision {
  try {
    const commit = run(['rev-parse', 'HEAD']).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('not a commit');
    const dirty = run(['status', '--porcelain', '--untracked-files=no']).trim().length > 0;
    return { commit, dirty };
  } catch {
    throw new Error(CANNOT);
  }
}
