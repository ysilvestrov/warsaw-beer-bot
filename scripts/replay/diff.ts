import type { LinkAnswer, LinksReplay } from './links';

/** A replay file as read back: one written before revisions existed has none. */
export type ReplayFile = Omit<LinksReplay, 'codeRevision'> & { codeRevision?: LinksReplay['codeRevision'] };

export interface LinksDiff {
  compared: number;
  changed: { id: string; before: LinkAnswer; after: LinkAnswer }[];
  onlyInBefore: string[];
  onlyInAfter: string[];
}

const byNumericId = (a: string, b: string) => Number(a) - Number(b);

/**
 * Compares the answers two code trees gave on ONE snapshot. Different `codeSchemaHead`s are
 * expected (a fix may add a migration); different snapshots are not comparable at all. Two files
 * from one clean commit prove nothing (the same code answered twice), so they are refused; a dirty
 * tree is not one commit, and a file with no revision cannot be checked.
 */
export function diffLinks(before: ReplayFile, after: ReplayFile): LinksDiff {
  if (before.snapshotSha256 !== after.snapshotSha256) {
    throw new Error('replay: the two files come from different snapshots');
  }
  const [b, a] = [before.codeRevision, after.codeRevision];
  if (b !== undefined && a !== undefined && b.commit === a.commit && !b.dirty && !a.dirty) {
    throw new Error(`replay: both files were produced by the same commit ${b.commit.slice(0, 7)}`);
  }
  const ids = [...new Set([...Object.keys(before.results), ...Object.keys(after.results)])].sort(byNumericId);
  const diff: LinksDiff = { compared: 0, changed: [], onlyInBefore: [], onlyInAfter: [] };
  for (const id of ids) {
    const inBefore = Object.hasOwn(before.results, id);
    const inAfter = Object.hasOwn(after.results, id);
    if (!inAfter) { diff.onlyInBefore.push(id); continue; }
    if (!inBefore) { diff.onlyInAfter.push(id); continue; }
    diff.compared++;
    if (before.results[id] !== after.results[id]) {
      diff.changed.push({ id, before: before.results[id], after: after.results[id] });
    }
  }
  return diff;
}
