import Database from 'better-sqlite3';
import { existsSync, renameSync, unlinkSync } from 'node:fs';
import type { DB } from '../storage/db';
import { SNAPSHOT_ALLOWLIST, type SnapshotAllowlist } from './snapshot-allowlist';

export interface SnapshotReport {
  tables: Record<string, number>;
  schemaVersion: number;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

// Builds the snapshot constructively: an empty database that receives only the columns the
// allowlist names. Never "copy everything, then delete" — a bug in the deleting half would ship
// the whole production database.
//
// Cooperative: every `yieldEvery` copied rows (counted across tables) it hands the event loop a
// turn, so health checks and other tasks keep answering while a large database is copied.
//
// `src` must be a connection that nobody else uses until the returned promise settles: the build
// holds an explicit read transaction and an open statement iterator on it across those turns, and
// any other statement on the same connection would either see the transaction or find it busy.
export async function buildSnapshot(
  src: DB,
  outPath: string,
  allowlist: SnapshotAllowlist = SNAPSHOT_ALLOWLIST,
  opts: { yieldEvery?: number } = {},
): Promise<SnapshotReport> {
  const yieldEvery = opts.yieldEvery ?? 2000;
  const tmpPath = `${outPath}.tmp`;
  for (const path of [outPath, tmpPath]) {
    if (existsSync(path)) throw new Error(`snapshot: output path already exists: ${path}`);
  }
  let out: InstanceType<typeof Database> | undefined;
  try {
    // One read transaction: validation, every table and the schema head see the same point in
    // time. A deferred BEGIN takes its WAL snapshot at the first read, not at BEGIN, so that first
    // read (the validation below) runs synchronously right after it, before any yield: nothing a
    // writer commits after this call started can get in. `transaction()` cannot be used here — it
    // must not span an await.
    src.exec('BEGIN');
    // Validate everything first: nothing is created until the whole allowlist is known to fit.
    const plans = Object.entries(allowlist).map(([table, policy]) => {
      const meta = src.prepare(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ).get(table) as { sql: string } | undefined;
      if (!meta) throw new Error(`snapshot: table ${table} is missing in the source`);
      const actual = (src.pragma(`table_info(${quote(table)})`) as { name: string }[]).map((c) => c.name);
      const lacking = Object.keys(policy).filter((name) => !actual.includes(name));
      if (lacking.length > 0) {
        throw new Error(`snapshot: ${table} lacks allowlisted columns: ${lacking.join(', ')}`);
      }
      const outside = actual.filter((name) => !Object.hasOwn(policy, name));
      if (outside.length > 0) {
        throw new Error(`snapshot: ${table} has columns outside the allowlist: ${outside.join(', ')}`);
      }
      return { table, policy, meta, actual };
    });
    out = new Database(tmpPath);
    out.pragma('journal_mode = DELETE');
    // Allowlist order is not FK order, and the snapshot is a projection of rows, not a live schema.
    out.pragma('foreign_keys = OFF');
    const dst = out;
    // The destination is this build's own file, so its write transaction may span the yields too;
    // closing the handle on failure rolls it back.
    dst.exec('BEGIN');
    const tables: Record<string, number> = {};
    let sinceYield = 0;
    for (const { table, policy, meta, actual } of plans) {
      dst.exec(meta.sql);
      const copied = actual.filter((name) => policy[name] === 'copy');
      const replaced = actual.filter((name) => policy[name] !== 'copy');
      // A replaced column keeps NULL where the source is NULL, so row-level CHECKs copied with the DDL hold.
      const projection = [
        ...copied.map(quote),
        ...replaced.map((name) => `CASE WHEN ${quote(name)} IS NULL THEN NULL ELSE ? END`),
      ].join(', ');
      const constants = replaced.map((name) => (policy[name] as { replace: string | number | null }).replace);
      const select = src.prepare(`SELECT ${projection} FROM ${quote(table)}`).raw();
      const columns = [...copied, ...replaced];
      const insert = dst.prepare(
        `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      );
      let count = 0;
      // `for…of` calls the iterator's `return()` on any abrupt exit (a failed insert, a throw
      // after a yield), which resets the statement: the connection is no longer busy, so the
      // ROLLBACK below can run and no WAL read lock outlives the call.
      for (const row of select.iterate(...constants) as IterableIterator<unknown[]>) {
        insert.run(...row);
        count += 1;
        sinceYield += 1;
        if (sinceYield >= yieldEvery) {
          sinceYield = 0;
          await yieldToLoop();
        }
      }
      tables[table] = count;
      const indexes = src.prepare(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
      ).all(table) as { sql: string }[];
      // Building an index sorts the whole table in one synchronous call (~30 ms for 66k rows), so
      // each one gets a fresh turn of its own rather than sharing a slice with the last rows.
      for (const index of indexes) {
        await yieldToLoop();
        sinceYield = 0;
        dst.exec(index.sql);
      }
    }
    const head = src.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number };
    src.exec('COMMIT');
    dst.exec('COMMIT');
    out.close();
    out = undefined;
    renameSync(tmpPath, outPath);
    return { tables, schemaVersion: head.v };
  } catch (err) {
    try {
      if (src.inTransaction) src.exec('ROLLBACK');
    } finally {
      // The temp file goes even if the ROLLBACK itself fails.
      out?.close();
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
    throw err;
  }
}
