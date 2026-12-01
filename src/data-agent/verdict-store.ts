import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseVerdictFile } from '../jobs/adjudicate-apply';
import type { VerdictFile } from '../jobs/adjudicate-issue-rows';

// Verdict files the `adjudicate` skill produced. They stay on the server (spec §2.2): the caller
// gets an id, never the verdicts. Files, not memory, so an id survives a restart.
export interface VerdictStore {
  /** Writes the file atomically and returns its id, a fresh UUID. */
  save(file: VerdictFile): string;
  /** The file under `id`; null for anything that is not an issued id or not a valid verdict file. */
  load(id: string): VerdictFile | null;
}

// Exactly what `randomUUID()` issues (lower-case v4). Checked before the id touches a path.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createVerdictStore(stateDir: string): VerdictStore {
  const dir = join(stateDir, 'verdicts');
  // Created at once, so an unwritable state directory fails at startup, not after a long probe.
  mkdirSync(dir, { recursive: true });

  return {
    save(file) {
      const id = randomUUID();
      const path = join(dir, `${id}.json`);
      const tmp = `${path}.tmp`;
      try {
        // Owner-only: the files name rows of the bot's database and are served to no one.
        writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
        renameSync(tmp, path);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* never written, or already renamed */ }
        throw err;
      }
      return id;
    },
    load(id) {
      if (!ID_RE.test(id)) return null;
      let text: string;
      try {
        text = readFileSync(join(dir, `${id}.json`), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
      try {
        return parseVerdictFile(JSON.parse(text));
      } catch {
        return null;
      }
    },
  };
}
