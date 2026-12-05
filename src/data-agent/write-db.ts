import Database from 'better-sqlite3';
import type { DB } from '../storage/db';

// The data-agent's only writable handle on bot.db, and only the `apply` and `decide` skills get it:
// opened for one call and closed at its end (src/data-agent/import-graph.test.ts holds who may import
// this). No migrations, no `journal_mode`: the bot owns the schema and the journal; this handle only
// writes rows through `applyVerdicts` and `pinMatch`. A file the service may not write still opens here: SQLite
// falls back to read-only, and the first write fails with SQLITE_READONLY, which `apply` refuses.
//
// busy_timeout 1000 ms, set here (better-sqlite3's default is 5000): this handle is synchronous on
// the service's event loop, so while it waits nothing else is served — not /healthz, not a search.
// Upgrading `applyVerdicts`'s deferred read transaction to a write does not wait at all: SQLite
// does not call the busy handler there, so while the bot holds the write lock the upgrade fails at
// once with SQLITE_BUSY (measured: 1 ms, in WAL and in delete mode), and `apply` refuses as `busy`.
// The COMMIT can wait: in rollback-journal (delete) mode it needs an exclusive lock and waits for
// every reader through the busy handler (measured: 5009 ms with the default, a reader holding a read
// transaction; AI review round 1, finding 8). bot.db runs in WAL, where readers do not block a
// commit, but this opener does not set the journal mode and must not stall if the file is in
// another. After the timeout the commit fails with SQLITE_BUSY: `apply` refuses as `busy`, the
// transaction rolled back, and the same id can be sent again.
export function openWritableDb(path: string): DB {
  return new Database(path, { fileMustExist: true, timeout: 1000 });
}
