import Database from 'better-sqlite3';
import type { DB } from '../storage/db';

// The one way the data-agent opens bot.db. Read-only at the SQLite level: no skill, however
// wrong, can write through this handle (spec probe П4).
export function openReadOnlyDb(path: string): DB {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  return db;
}
