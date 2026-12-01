import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import type { DB } from '../../storage/db';
import { buildSnapshot, type SnapshotReport } from '../snapshot';
import type { SkillDef } from './registry';

export interface SnapshotFile {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
  report: SnapshotReport;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dirOf = (stateDir: string) => join(stateDir, 'snapshots');

// The gzip is written to `<id>.db.gz.tmp` and renamed into place, so a write that fails part-way
// never leaves a truncated file under the name the file route serves. `writeFile` is injectable
// only so that failure can be tested.
export function createSnapshotFile(
  db: DB,
  stateDir: string,
  keep = 3,
  writeFile: (path: string, data: Buffer) => void = writeFileSync,
): SnapshotFile {
  const dir = dirOf(stateDir);
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const raw = join(dir, `${id}.db`);
  const path = join(dir, `${id}.db.gz`);
  const tmp = `${path}.tmp`;
  let report: SnapshotReport;
  try {
    report = buildSnapshot(db, raw);
    writeFile(tmp, gzipSync(readFileSync(raw)));
    renameSync(tmp, path);
  } finally {
    if (existsSync(raw)) unlinkSync(raw);
    if (existsSync(tmp)) unlinkSync(tmp);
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

/** The `snapshot` skill: takes no input, answers one file part that the file route serves. */
export function snapshotSkill(deps: { db: DB; stateDir: string; publicUrl: string }): SkillDef<Record<string, never>> {
  return {
    id: 'snapshot',
    input: z.strictObject({}),
    maxConcurrent: 1,
    run: async () => {
      const file = createSnapshotFile(deps.db, deps.stateDir);
      return {
        kind: 'completed',
        parts: [{
          content: { $case: 'url', value: `${deps.publicUrl}/files/snapshots/${file.id}` },
          metadata: { sha256: file.sha256, bytes: file.bytes, schemaVersion: file.report.schemaVersion, tables: file.report.tables },
          filename: 'snapshot.db.gz',
          mediaType: 'application/gzip',
        }],
      };
    },
  };
}
