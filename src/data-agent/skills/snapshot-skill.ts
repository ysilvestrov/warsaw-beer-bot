import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { DB } from '../../storage/db';
import { buildSnapshot, type SnapshotReport } from '../snapshot';

export interface SnapshotFile {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
  report: SnapshotReport;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dirOf = (stateDir: string) => join(stateDir, 'snapshots');

export function createSnapshotFile(db: DB, stateDir: string, keep = 3): SnapshotFile {
  const dir = dirOf(stateDir);
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const raw = join(dir, `${id}.db`);
  const path = join(dir, `${id}.db.gz`);
  let report: SnapshotReport;
  try {
    report = buildSnapshot(db, raw);
    writeFileSync(path, gzipSync(readFileSync(raw)));
  } finally {
    if (existsSync(raw)) unlinkSync(raw);
  }
  const packed = readFileSync(path);
  // Retention: newest `keep` by mtime, id as the tie-break so the order is total.
  const all = readdirSync(dir).filter((name) => name.endsWith('.db.gz'))
    .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || (a.name === `${id}.db.gz` ? -1 : b.name === `${id}.db.gz` ? 1 : 0));
  for (const old of all.slice(keep)) unlinkSync(join(dir, old.name));
  return { id, path, sha256: createHash('sha256').update(packed).digest('hex'), bytes: packed.length, report };
}

export function snapshotFilePath(stateDir: string, id: string): string | null {
  if (!UUID.test(id)) return null;
  const path = join(dirOf(stateDir), `${id}.db.gz`);
  return existsSync(path) ? path : null;
}
