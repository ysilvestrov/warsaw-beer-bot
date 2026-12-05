import Database from 'better-sqlite3';
import type { DB } from '../storage/db';

// The data-agent's only writable handle on bot.db, and only the `apply` skill gets it: opened for
// one call and closed at its end (src/data-agent/import-graph.test.ts holds who may import this).
// No migrations, no `journal_mode`: the bot owns the schema and the journal; this handle only
// writes rows through `applyVerdicts`. A file the service may not write still opens here: SQLite
// falls back to read-only, and the first write fails with SQLITE_READONLY, which `apply` refuses.
export function openWritableDb(path: string): DB {
  const db = new Database(path, { fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
