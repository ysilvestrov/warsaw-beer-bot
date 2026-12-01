import Database from 'better-sqlite3';
import type { DB } from '../storage/db';
import { SNAPSHOT_ALLOWLIST, type SnapshotAllowlist } from './snapshot-allowlist';

export interface SnapshotReport {
  tables: Record<string, number>;
  schemaVersion: number;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

// Builds the snapshot constructively: an empty database that receives only the columns the
// allowlist names. Never "copy everything, then delete" — a bug in the deleting half would ship
// the whole production database.
export function buildSnapshot(
  src: DB,
  outPath: string,
  allowlist: SnapshotAllowlist = SNAPSHOT_ALLOWLIST,
): SnapshotReport {
  const out = new Database(outPath);
  try {
    out.pragma('journal_mode = DELETE');
    // Allowlist order is not FK order, and the snapshot is a projection of rows, not a live schema.
    out.pragma('foreign_keys = OFF');
    const tables: Record<string, number> = {};
    // One read transaction: every table is read from the same point in time.
    src.transaction(() => {
      for (const [table, policy] of Object.entries(allowlist)) {
        const meta = src.prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
        ).get(table) as { sql: string } | undefined;
        if (!meta) throw new Error(`snapshot: table ${table} is missing in the source`);
        const actual = (src.pragma(`table_info(${quote(table)})`) as { name: string }[]).map((c) => c.name);
        const lacking = Object.keys(policy).filter((name) => !actual.includes(name));
        if (lacking.length > 0) {
          throw new Error(`snapshot: ${table} lacks allowlisted columns: ${lacking.join(', ')}`);
        }
        const outside = actual.filter((name) => !(name in policy));
        if (outside.length > 0) {
          throw new Error(`snapshot: ${table} has columns outside the allowlist: ${outside.join(', ')}`);
        }
        out.exec(meta.sql);
        const copied = actual.filter((name) => policy[name] === 'copy');
        const replaced = actual.filter((name) => policy[name] !== 'copy');
        const select = src.prepare(`SELECT ${copied.map(quote).join(', ')} FROM ${quote(table)}`).raw();
        const columns = [...copied, ...replaced];
        const insert = out.prepare(
          `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        );
        const constants = replaced.map((name) => (policy[name] as { replace: string | number | null }).replace);
        let count = 0;
        out.transaction(() => {
          for (const row of select.iterate() as IterableIterator<unknown[]>) {
            insert.run(...row, ...constants);
            count += 1;
          }
        })();
        tables[table] = count;
        const indexes = src.prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        ).all(table) as { sql: string }[];
        for (const index of indexes) out.exec(index.sql);
      }
    })();
    const head = src.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number };
    return { tables, schemaVersion: head.v };
  } finally {
    out.close();
  }
}
