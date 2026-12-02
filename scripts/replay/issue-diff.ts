import type { IssueReplay } from './issue';

/** An issue replay as read back: one without a revision cannot be checked for "same commit". */
export type IssueReplayFile = Omit<IssueReplay, 'codeRevision'> & { codeRevision?: IssueReplay['codeRevision'] };

export interface IssueDiff {
  /** Rows probed in both files: the only rows compared. */
  paired: number;
  rescuedBefore: number;
  rescuedAfter: number;
  /** Paired rows unrescued before and rescued after, ascending. */
  newlyRescued: number[];
  /** Paired rows rescued before and unrescued after, ascending. */
  lostRescue: number[];
  /** Paired rows inconclusive before and rescued after: not proof of a rescue by the fix. */
  rescuedAfterInconclusive: number[];
  /** Paired rows rescued before and inconclusive after: not proof of a lost rescue. */
  inconclusiveAfterRescued: number[];
  /** Rows probed in exactly one of the two files. */
  notPaired: number;
  inconclusive: { before: number; after: number };
}

/**
 * Compares two probes of one issue on ONE snapshot by two code trees (origin/main and a fix branch).
 * A row that only one of them reached (a budget stop, a refusal) is not compared, only counted, so a
 * run that reached fewer rows cannot pass for one that rescued fewer. Refused, in this order: two
 * snapshots, two issues, two files from one clean commit (the same code answered twice).
 */
export function diffIssueReplays(before: IssueReplayFile, after: IssueReplayFile): IssueDiff {
  if (before.snapshotSha256 !== after.snapshotSha256) throw new Error('replay: the two files come from different snapshots');
  if (before.issue !== after.issue) throw new Error('replay: the two files are about different issues');
  const [b, a] = [before.codeRevision, after.codeRevision];
  if (b !== undefined && a !== undefined && b.commit === a.commit && !b.dirty && !a.dirty) {
    throw new Error(`replay: both files were produced by the same commit ${b.commit.slice(0, 7)}`);
  }
  const afterById = new Map(after.rows.map((r) => [r.beerId, r.verdict]));
  const diff: IssueDiff = {
    paired: 0, rescuedBefore: 0, rescuedAfter: 0, newlyRescued: [], lostRescue: [],
    rescuedAfterInconclusive: [], inconclusiveAfterRescued: [], notPaired: 0,
    inconclusive: { before: 0, after: 0 },
  };
  for (const row of [...before.rows].sort((x, y) => x.beerId - y.beerId)) {
    const then = row.verdict;
    const now = afterById.get(row.beerId);
    if (now === undefined) continue;
    diff.paired++;
    if (then === 'rescued') diff.rescuedBefore++;
    if (now === 'rescued') diff.rescuedAfter++;
    if (then === 'inconclusive') diff.inconclusive.before++;
    if (now === 'inconclusive') diff.inconclusive.after++;
    // Only a definite verdict on both sides is a transition; an inconclusive side is listed apart.
    if (then === 'unrescued' && now === 'rescued') diff.newlyRescued.push(row.beerId);
    if (then === 'rescued' && now === 'unrescued') diff.lostRescue.push(row.beerId);
    if (then === 'inconclusive' && now === 'rescued') diff.rescuedAfterInconclusive.push(row.beerId);
    if (then === 'rescued' && now === 'inconclusive') diff.inconclusiveAfterRescued.push(row.beerId);
  }
  diff.notPaired = before.rows.length + after.rows.length - 2 * diff.paired;
  return diff;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isPositive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRevision = (v: unknown): boolean =>
  isRecord(v) && typeof v.commit === 'string' && /^[0-9a-f]{40}$/.test(v.commit) && typeof v.dirty === 'boolean';
const VERDICTS: readonly unknown[] = ['rescued', 'unrescued', 'inconclusive'];
const STOPS: readonly unknown[] = [null, 'budget', 'refused'];
const COUNT_KEYS = ['rowsTotal', 'probed', 'rescued', 'unrescued', 'inconclusive', 'unreached', 'marked'];

const isRow = (v: unknown): boolean =>
  isRecord(v) && isPositive(v.beerId) && VERDICTS.includes(v.verdict) && typeof v.wasMarked === 'boolean';

/** Reads a replay:issue file back, refusing anything that is not one (a replay:links file included). */
export function parseIssueReplayFile(path: string, text: string): IssueReplayFile {
  const notReplay = new Error(`replay: ${path} is not a replay:issue file`);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw notReplay; }
  if (!isRecord(value) || typeof value.snapshotSha256 !== 'string' || !isPositive(value.issue)) throw notReplay;
  if (!isCount(value.snapshotSchemaVersion) || !isCount(value.codeSchemaHead) || typeof value.probedAt !== 'string') throw notReplay;
  // Absent is a file from a tree older than revisions; present must be well formed.
  if (Object.hasOwn(value, 'codeRevision') && !isRevision(value.codeRevision)) throw notReplay;
  if (!STOPS.includes(value.stoppedBy)) throw notReplay;
  const { rows, counts } = value;
  if (!Array.isArray(rows) || !rows.every(isRow)) throw notReplay;
  const ids = rows.map((r) => (r as { beerId: number }).beerId);
  if (new Set(ids).size !== ids.length) throw notReplay;
  if (!isRecord(counts) || !COUNT_KEYS.every((k) => isCount(counts[k])) || counts.probed !== rows.length) throw notReplay;
  return value as unknown as IssueReplayFile;
}
