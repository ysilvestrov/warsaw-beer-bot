import { statSync } from 'node:fs';

/** The two fields of a stat that name a file: its device and its inode. */
export interface FileIdentity { dev: number | bigint; ino: number | bigint }

/**
 * Records the identity (dev, ino) of the file at `path` now and returns whether the same path still
 * names that file. start.ts calls it when it opens the long-lived read handle `adjudicate` and
 * `closeout` read through; `apply` opens by path, so after a file is renamed over that path (a
 * restore, a manual copy) the two would see different databases (AI review round 1, finding 6).
 * A path that cannot be stat-ed any more is not the same database. Stats only: opens no database.
 */
export function databaseIdentity(path: string, stat: (p: string) => FileIdentity = statSync): () => boolean {
  const first = stat(path);
  return () => {
    try {
      const now = stat(path);
      return now.dev === first.dev && now.ino === first.ino;
    } catch {
      return false;
    }
  };
}
