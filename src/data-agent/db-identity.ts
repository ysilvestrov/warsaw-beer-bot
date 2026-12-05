import { statSync } from 'node:fs';

/**
 * The two fields of a stat that name a file: its device and its inode, as bigints. A Number would
 * round an inode above 2^53 and could read two files as one (AI review round 2, finding 12).
 */
export interface FileIdentity { dev: bigint; ino: bigint }

/** The identity of the file at `path` now; throws as statSync does when it cannot be stat-ed. */
export function fileIdentity(path: string): FileIdentity {
  const { dev, ino } = statSync(path, { bigint: true });
  return { dev, ino };
}

const sameFile = (a: FileIdentity, b: FileIdentity): boolean => a.dev === b.dev && a.ino === b.ino;

// Whether `path` still names the file `first` identified; a path that cannot be stat-ed any more
// is not the same database.
function stillNames(path: string, first: FileIdentity, stat: (p: string) => FileIdentity): () => boolean {
  return () => {
    try {
      return sameFile(stat(path), first);
    } catch {
      return false;
    }
  };
}

/**
 * Records the identity (dev, ino) of the file at `path` now and returns whether the same path still
 * names that file. `apply` opens by path, so after a file is renamed over that path (a restore, a
 * manual copy) it and the long-lived read handle would see different databases (AI review round 1,
 * finding 6). Stats only: opens no database.
 */
export function databaseIdentity(path: string, stat: (p: string) => FileIdentity = fileIdentity): () => boolean {
  return stillNames(path, stat(path), stat);
}

/**
 * Opens the service's long-lived handle on `path` with `open` and pins the identity of the file it
 * opened: the identity is taken BEFORE and AFTER the open, and the two must agree, or the handle is
 * closed and the start fails (AI review round 2, finding 5). A file renamed over the path on either
 * side of the open moves one of the two stats off the other. A stat that throws after the open
 * closes the handle too (finding 9). What remains is a double swap between the two stats (replaced,
 * then the original put back): the stats agree while the handle may hold the interloper. That takes
 * two renames inside one open call by someone who can rename in the bot's directory, which is the
 * bot's own user or root (the installer refuses any other writer); accepted.
 * Returns the handle and whether `path` still names the file it opened.
 */
export function openPinned<T extends { close: () => void }>(
  path: string, open: (p: string) => T, stat: (p: string) => FileIdentity = fileIdentity,
): { db: T; sameDatabase: () => boolean } {
  const before = stat(path);
  const db = open(path);
  try {
    if (!sameFile(stat(path), before)) {
      throw new Error(`the database file ${path} was replaced while it was being opened (its dev/ino before and after the open differ); start the service again`);
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return { db, sameDatabase: stillNames(path, before, stat) };
}
