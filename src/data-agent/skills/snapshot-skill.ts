import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';;
import { join } from 'node:path';
import { Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { z } from 'zod';
import type { DB } from '../../storage/db';
import { buildSnapshot, type SnapshotReport } from '../snapshot';
import type { SkillDef } from './registry';

export interface SnapshotFile {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
  builtAt: string;
  report: SnapshotReport;
}

/** Opens the destination of the gzip; injectable only so that a failing write can be tested. */
export type OpenWrite = (path: string) => Writable;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dirOf = (stateDir: string) => join(stateDir, 'snapshots');
// What a build leaves only when the process dies part-way: the raw database, its temp file, that
// temp file's rollback journal (the output runs in DELETE journal mode, never WAL, so no -wal or
// -shm can exist), and the gzip's temp file. A finished `*.db.gz` never matches.
// A metadata file's temp file (`<id>.json.tmp`) is one too. A `<id>.json` is a leftover only when its
// gzip is gone (checked in the sweep itself).
const LEFTOVER = /\.(?:db|db\.tmp|db\.tmp-journal|db\.gz\.tmp|json\.tmp)$/;
const GZ_SUFFIX = '.db.gz';
const metaName = (gzName: string) => `${gzName.slice(0, -GZ_SUFFIX.length)}.json`;

// A cleanup step on the failure path: its own error must never replace the one that failed the
// build, so it is swallowed (no logger here; the original error reaches the skill's log).
const bestEffort = (step: () => void) => {
  try { step(); } catch { /* the original error propagates instead */ }
};

/**
 * Removes crash leftovers from `<stateDir>/snapshots/`, one file at a time; returns their names:
 * build debris, metadata temp files, and a `<id>.json` whose gzip is gone. A gzip without its
 * metadata is left alone (it can still be downloaded by whoever holds its URL).
 */
export function sweepSnapshotDir(stateDir: string): string[] {
  const dir = dirOf(stateDir);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const gzips = new Set(files.filter((name) => name.endsWith(GZ_SUFFIX)));
  const names = files.filter((name) =>
    LEFTOVER.test(name) || (name.endsWith('.json') && !gzips.has(`${name.slice(0, -'.json'.length)}${GZ_SUFFIX}`)));
  for (const name of names) unlinkSync(join(dir, name));
  return names;
}

/** A finished gzip younger than this may be kept beyond the count: a slow client may be fetching it. */
export const SNAPSHOT_DOWNLOAD_WINDOW_MS = 15 * 60 * 1000;
/** How many young files may be kept beyond the count; a caller building in a loop meets this bound. */
export const SNAPSHOT_YOUNG_EXTRA = 7;

/** A plain (non-bigint) lstat's mtimeMs from the exact nanoseconds: whole seconds and the rest. */
function plainMtimeMs(ns: bigint): number {
  const sec = ns / 1_000_000_000n;
  const rest = ns % 1_000_000_000n;
  return rest < 0n ? Number(sec - 1n) * 1e3 + Number(rest + 1_000_000_000n) / 1e6 : Number(sec) * 1e3 + Number(rest) / 1e6;
}

/** Finished-gzip candidates: only regular files (lstat); a link or directory is skipped, and so is an entry that vanished between readdir and lstat (ENOENT). Any other lstat error propagates. */
function gzipEntries(dir: string): { name: string; mtimeMs: number; mtimeNs: bigint; size: number }[] {
  const out: { name: string; mtimeMs: number; mtimeNs: bigint; size: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(GZ_SUFFIX)) continue;
    let st;
    try {
      st = lstatSync(join(dir, name), { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    // mtimeNs is exact, for reuse. mtimeMs is computed the way Node computes a plain lstat's
    // mtimeMs (seconds * 1e3 + nanoseconds / 1e6), so retention orders and windows exactly as before.
    if (st.isFile()) out.push({ name, mtimeMs: plainMtimeMs(st.mtimeNs), mtimeNs: st.mtimeNs, size: Number(st.size) });
  }
  return out;
}

/**
 * Retention of finished gzips: the newest `keep` by mtime, plus at most SNAPSHOT_YOUNG_EXTRA more
 * among those younger than the download window (the newest of them), so never more than
 * `keep + 7` files. `justWritten` counts as the newest whatever its mtime: the file a build has
 * just answered with is never the one that goes. Equal mtimes are ordered by name, so the order is
 * total. An entry that cannot be removed is handed to `onError` and skipped; the rest still go.
 * Returns the names removed.
 */
export function retainSnapshots(
  stateDir: string, now: number, keep = 3, justWritten?: string, onError: (err: unknown) => void = () => {},
): string[] {
  const dir = dirOf(stateDir);
  const all = gzipEntries(dir)
    .map(({ name, mtimeMs }) => ({ name, mtime: mtimeMs }))
    .sort((a, b) => (a.name === justWritten ? -1 : b.name === justWritten ? 1
      : b.mtime - a.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
  const older = all.slice(keep);
  const young = older.filter((f) => now - f.mtime < SNAPSHOT_DOWNLOAD_WINDOW_MS).slice(0, SNAPSHOT_YOUNG_EXTRA);
  const removed: string[] = [];
  for (const old of older.filter((f) => !young.includes(f))) {
    try {
      unlinkSync(join(dir, old.name));
    } catch (err) {
      onError(err);
      continue;
    }
    removed.push(old.name);
    bestEffort(() => unlinkSync(join(dir, metaName(old.name))));
  }
  return removed;
}

const Metadata = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1),
  // When the data was read, so a caller handed a reused file can tell how old it is.
  builtAt: z.string().refine((text) => !Number.isNaN(Date.parse(text))),
  report: z.object({
    tables: z.record(z.string(), z.number().int().min(0)),
    schemaVersion: z.number().int().min(1),
  }),
});
type SnapshotMetadata = z.infer<typeof Metadata>;

const meta = (dir: string, id: string) => join(dir, `${id}.json`);

function writeMetadata(dir: string, id: string, data: SnapshotMetadata): void {
  const tmp = `${meta(dir, id)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, meta(dir, id));
}

/** The metadata stored beside a gzip, or null when it is missing or not what this code writes. */
function readMetadata(dir: string, id: string): SnapshotMetadata | null {
  try {
    const parsed = Metadata.safeParse(JSON.parse(readFileSync(meta(dir, id), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Whole milliseconds of a nanosecond timestamp, rounded down (also before 1970). */
function wholeMs(ns: bigint): number {
  const ms = ns / 1_000_000n;
  return Number(ns % 1_000_000n < 0n ? ms - 1n : ms);
}

/**
 * The newest finished snapshot (by mtime, as retention orders them) when it is younger than
 * `windowMs` and has valid metadata, or null. Age exactly equal to the window is too old; a file dated in the
 * future (a clock step) is not trusted either. Nothing is touched: the mtime a reuse leaves alone
 * is what stops polling from keeping a snapshot alive forever. Age is measured at the clock's
 * precision, in whole milliseconds of the exact mtimeNs: the file's sub-millisecond digits, which
 * `nowMs` lacks, would otherwise date a file written within the same millisecond in the future,
 * and so would float64 `mtimeMs`, which rounds the last ~122 ns of a millisecond up to the next
 * one (#1077). The newest is still picked by the full mtimeNs, equal ones by name.
 */
export function findReusableSnapshot(stateDir: string, nowMs: number, windowMs: number): (SnapshotMetadata & { id: string }) | null {
  const dir = dirOf(stateDir);
  if (windowMs <= 0 || !existsSync(dir)) return null;
  const [newest] = gzipEntries(dir)
    .map(({ name, mtimeNs, size }) => ({ name, size, mtimeNs, age: nowMs - wholeMs(mtimeNs) }))
    .filter((f) => f.age >= 0)
    .sort((a, b) => (b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1
      : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // Only the newest is considered: one that is too old, or has no valid metadata, means a build,
  // never a fallback to an older file.
  if (newest === undefined || newest.age >= windowMs) return null;
  const id = newest.name.slice(0, -GZ_SUFFIX.length);
  const stored = readMetadata(dir, id);
  // A gzip whose size differs from what the metadata recorded is damaged: build a fresh one.
  return stored === null || stored.bytes !== newest.size ? null : { id, ...stored };
}

// Counts and hashes the packed bytes as they pass on their way to disk, so the gzip is never read
// back whole into memory.
function digestTap() {
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  return { tap, result: () => ({ sha256: hash.digest('hex'), bytes }) };
}

// The source connection is this build's own (opened here, closed in `finally`): buildSnapshot
// holds a read transaction and a statement iterator on it across event-loop turns. The gzip is
// streamed to `<id>.db.gz.tmp` and renamed into place, so a write that fails part-way never
// leaves a truncated file under the name the file route serves.
export async function createSnapshotFile(
  openSource: () => DB,
  stateDir: string,
  keep = 3,
  openWrite: OpenWrite = (path) => createWriteStream(path, { mode: 0o600 }),
  now: () => number = Date.now,
  /** Told when retention fails after the gzip is published: the build itself stands. */
  onRetentionError: (err: unknown) => void = () => {},
): Promise<SnapshotFile> {
  const dir = dirOf(stateDir);
  // Owner-only: the files hold rows of the bot's database and are served only behind the token.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const raw = join(dir, `${id}.db`);
  const path = join(dir, `${id}.db.gz`);
  const tmp = `${path}.tmp`;
  let report: SnapshotReport;
  let digest: { sha256: string; bytes: number };
  const builtAt = new Date(now()).toISOString();
  try {
    const src = openSource();
    try {
      report = await buildSnapshot(src, raw);
    } catch (err) {
      bestEffort(() => src.close());
      throw err;
    }
    src.close();
    const { tap, result } = digestTap();
    await pipeline(createReadStream(raw), createGzip(), tap, openWrite(tmp));
    digest = result();
    renameSync(tmp, path);
    // After the gzip is in place: a gzip without metadata is never reused, a metadata file never
    // exists without its gzip.
    writeMetadata(dir, id, { ...digest, builtAt, report });
  } catch (err) {
    bestEffort(() => { if (existsSync(raw)) unlinkSync(raw); });
    bestEffort(() => { if (existsSync(tmp)) unlinkSync(tmp); });
    bestEffort(() => { if (existsSync(path)) unlinkSync(path); });
    bestEffort(() => { if (existsSync(`${meta(dir, id)}.tmp`)) unlinkSync(`${meta(dir, id)}.tmp`); });
    throw err;
  }
  // Success: the gzip is in place, only the raw database is left to remove.
  try {
    unlinkSync(raw);
  } catch (err) {
    onRetentionError(err);
  }
  // The gzip is published: a pruning failure is reported, never turned into a failed task.
  try {
    retainSnapshots(stateDir, now(), keep, `${id}.db.gz`, onRetentionError);
  } catch (err) {
    onRetentionError(err);
  }
  return { id, path, ...digest, builtAt, report };
}

export function snapshotFilePath(stateDir: string, id: string): string | null {
  if (!UUID.test(id)) return null;
  const path = join(dirOf(stateDir), `${id}.db.gz`);
  // lstat, not exists: only a regular file is served, never a symlink to somewhere else.
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true ? path : null;
}

/**
 * The `snapshot` skill: takes no input, answers one file part that the file route serves. One
 * build at a time; a call during a build is refused as busy by the registry.
 */
export function snapshotSkill(deps: {
  openSource: () => DB;
  stateDir: string;
  publicUrl: string;
  /** Test seam only: production writes the gzip with `createWriteStream`. */
  openWrite?: OpenWrite;
  /** Test seam only: retention's and the reuse window's clock. */
  now?: () => number;
  /** A snapshot younger than this is answered again instead of rebuilt; 0 (the default here) never reuses. */
  reuseSeconds?: number;
}): SkillDef<Record<string, never>> {
  return {
    id: 'snapshot',
    input: z.strictObject({}),
    maxConcurrent: 1,
    run: async (_input, ctx) => {
      const clock = deps.now ?? Date.now;
      // Inside `run`, so `maxConcurrent: 1` covers the reuse decision as well as the build.
      const reusable = findReusableSnapshot(deps.stateDir, clock(), (deps.reuseSeconds ?? 0) * 1000);
      const file = reusable !== null
        ? { ...reusable, reused: true }
        : {
          ...(await createSnapshotFile(deps.openSource, deps.stateDir, 3, deps.openWrite, deps.now, (err) => {
            ctx.log.warn({ err }, 'data-agent: snapshot retention failed');
          })),
          reused: false,
        };
      return {
        kind: 'completed',
        parts: [{
          content: { $case: 'url', value: `${deps.publicUrl}/files/snapshots/${file.id}` },
          metadata: {
            sha256: file.sha256, bytes: file.bytes, schemaVersion: file.report.schemaVersion, tables: file.report.tables,
            builtAt: file.builtAt, reused: file.reused,
          },
          filename: 'snapshot.db.gz',
          mediaType: 'application/gzip',
        }],
      };
    },
  };
}
