import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 40 hex chars of the commit deploy.sh built this dist/ from; null when unknown. */
export type DeployedRevision = string | null;

export const REVISION_FILE = 'REVISION';

/** The compiled entry is dist/data-agent/index.js; deploy.sh writes REVISION one level up, in dist/. */
export const distDirOf = (entryDir: string): string => join(entryDir, '..');

const SHA = /^[0-9a-f]{40}$/;

/**
 * Reads <distDir>/REVISION once. Missing, empty, 'dirty' or not /^[0-9a-f]{40}$/ → null. Never
 * throws: the service names a revision only when it read one, and a guess is worse than `null`.
 */
export function readDeployedRevision(
  distDir: string,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): DeployedRevision {
  let text: string;
  try {
    text = readFile(join(distDir, REVISION_FILE));
  } catch {
    return null;
  }
  const sha = text.trim();
  return SHA.test(sha) ? sha : null;
}

/** The commit this process runs: release.json's sha in an image, dist/REVISION on the flat host. */
export const deployedCommit = (releaseSha: string | null, distDir: string): DeployedRevision =>
  releaseSha ?? readDeployedRevision(distDir);
