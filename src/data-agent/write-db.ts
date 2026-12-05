import Database from 'better-sqlite3';
import type { DB } from '../storage/db';

// The data-agent's only writable handle on bot.db, and only the `apply` skill gets it: opened for
// one call and closed at its end (src/data-agent/import-graph.test.ts holds who may import this).
// No migrations, no `journal_mode`: the bot owns the schema and the journal; this handle only
// writes rows through `applyVerdicts`. A file the service may not write still opens here: SQLite
// falls back to read-only, and the first write fails with SQLITE_READONLY, which `apply` refuses.
//
// No busy_timeout of its own: better-sqlite3's default (5 s) applies, and on `apply`'s path it
// does not wait anyway. `applyVerdicts` runs a deferred transaction that reads first; SQLite does
// not call the busy handler when it upgrades that read to a write, so while the bot holds the
// write lock the upgrade fails at once with SQLITE_BUSY (measured: 1 ms, in WAL and in delete
// mode), `apply` refuses as `busy`, nothing was written, and the same id can be sent again.
export function openWritableDb(path: string): DB {
  return new Database(path, { fileMustExist: true });
}
