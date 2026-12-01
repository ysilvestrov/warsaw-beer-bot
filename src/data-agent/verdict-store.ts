import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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

/**
 * How long a verdict file is kept. `apply` refuses a file probed more than four hours ago, so an
 * older one can never be applied; a week leaves room to read it back when a fix is triaged.
 */
export const VERDICT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SWEPT = /\.json(?:\.tmp)?$/;

const verdictDir = (stateDir: string) => join(stateDir, 'verdicts');

// Files only, only in `<stateDir>/verdicts/`, only `*.json` and `*.json.tmp`, removed one at a time.
// A file that vanished between the listing and its turn is simply not counted.
function sweep(stateDir: string, now: Date, maxAgeMs: number, keep?: string): string[] {
  const dir = verdictDir(stateDir);
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !SWEPT.test(entry.name) || entry.name === keep) continue;
    const path = join(dir, entry.name);
    try {
      if (now.getTime() - statSync(path).mtimeMs <= maxAgeMs) continue;
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    removed.push(entry.name);
  }
  return removed;
}

/** Removes verdict files older than `maxAgeMs` by mtime; returns their names. */
export function sweepVerdictDir(stateDir: string, now: Date, maxAgeMs: number): string[] {
  return sweep(stateDir, now, maxAgeMs);
}

// Exactly what `randomUUID()` issues (lower-case v4). Checked before the id touches a path.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createVerdictStore(stateDir: string, opts: {
  now?: () => Date;
  maxAgeMs?: number;
  /** Told when the sweep after a save fails: the save itself has succeeded and stands. */
  onSweepError?: (err: unknown) => void;
} = {}): VerdictStore {
  const dir = verdictDir(stateDir);
  const now = opts.now ?? (() => new Date());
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
      // Never the file just written, whatever the clock says. A failing sweep must not turn a
      // saved verdict into a failed call: the id would be lost while the file stays.
      try {
        sweep(stateDir, now(), opts.maxAgeMs ?? VERDICT_MAX_AGE_MS, `${id}.json`);
      } catch (err) {
        opts.onSweepError?.(err);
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
