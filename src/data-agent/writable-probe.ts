import { accessSync, constants, existsSync } from 'node:fs';
import { dirname } from 'node:path';

/** The two file-system calls the probe makes; tests pass a stand-in. */
export interface WritableProbeFs {
  /** Throws when `path` is not accessible in `mode`, as fs.accessSync does. */
  access: (path: string, mode: number) => void;
  exists: (path: string) => boolean;
}

const realFs: WritableProbeFs = { access: accessSync, exists: existsSync };

/**
 * Whether `apply` could write the database at `dbPath` right now, as far as the file system says:
 * the database file is writable for this process, and each of `<db>-wal` and `<db>-shm` either
 * exists and is writable, or does not exist and the directory is writable (SQLite would have to
 * create it). Checked with access(W_OK), never by opening the database: inside the unit's mount
 * namespace that reflects `ReadOnlyPaths=` too, which a `sudo -u … test -w` from outside does not
 * see. A snapshot: a file that appears or disappears between two checks reads as not writable.
 */
export function isApplyWritable(dbPath: string, fs: WritableProbeFs = realFs): boolean {
  const writable = (path: string): boolean => {
    try {
      fs.access(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  const sideFileOk = (path: string): boolean => (fs.exists(path) ? writable(path) : writable(dirname(dbPath)));
  return writable(dbPath) && sideFileOk(`${dbPath}-wal`) && sideFileOk(`${dbPath}-shm`);
}

/**
 * The `applyWritable` the service reports: false while the database file at `dbPath` is no longer
 * the one the service opened at start (`sameDatabase`, from `databaseIdentity`), since `apply`
 * refuses then until a restart — without asking the file system; otherwise `isApplyWritable`.
 */
export function applyWritableNow(dbPath: string, sameDatabase: () => boolean, fs: WritableProbeFs = realFs): () => boolean {
  return () => sameDatabase() && isApplyWritable(dbPath, fs);
}
