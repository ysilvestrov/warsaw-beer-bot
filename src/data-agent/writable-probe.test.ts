import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWritableNow, isApplyWritable, type WritableProbeFs } from './writable-probe';

const DB = '/var/lib/bot/bot.db';
const WAL = '/var/lib/bot/bot.db-wal';
const SHM = '/var/lib/bot/bot.db-shm';
const DIR = '/var/lib/bot';

// A stand-in file system: `existing` paths exist, `writable` paths pass W_OK, every other check
// fails as fs.accessSync does (it throws). No real file is touched and no mode is involved.
function fakeFs(existing: string[], writable: string[]): WritableProbeFs {
  return {
    exists: (path) => existing.includes(path),
    access: (path) => { if (!writable.includes(path)) throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES' }); },
  };
}

test.each([
  ['the database and both side files are writable', [DB, WAL, SHM], [DB, WAL, SHM], true],
  ['the database file is read-only', [DB, WAL, SHM], [WAL, SHM, DIR], false],
  ['the -wal file is read-only', [DB, WAL, SHM], [DB, SHM, DIR], false],
  ['the -shm file is read-only', [DB, WAL, SHM], [DB, WAL, DIR], false],
  ['the side files are absent and the directory is writable', [DB], [DB, DIR], true],
  ['the side files are absent and the directory is not writable', [DB], [DB], false],
  ['the -wal file exists and is writable, the -shm file is absent and the directory is not writable', [DB, WAL], [DB, WAL], false],
  ['the database file does not exist', [], [DIR], false],
])('%s → %s', (_label, existing, writable, expected) => {
  expect(isApplyWritable(DB, fakeFs(existing, writable))).toBe(expected);
});

test('asks for write access, and only write access, on each path it checks', () => {
  const asked: [string, number][] = [];
  isApplyWritable(DB, { exists: () => false, access: (path, mode) => { asked.push([path, mode]); } });
  // fs.constants.W_OK is 2 on every platform Node supports.
  expect(asked).toEqual([[DB, 2], [DIR, 2], [DIR, 2]]);
});

// The real file system, with the default fs functions. Mode-based: assumes the gate runs as a
// non-root user (root passes every W_OK check), as the repository's other mode tests do.
describe('on the real file system (as a non-root user)', () => {
  function realDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'wbb-writable-probe-'));
    const path = join(dir, 'bot.db');
    writeFileSync(path, '');
    return path;
  }

  test('a writable file in a writable directory with no side files → true', () => {
    expect(isApplyWritable(realDb())).toBe(true);
  });

  test('a database file with mode 0444 → false', () => {
    const path = realDb();
    chmodSync(path, 0o444);
    expect(isApplyWritable(path)).toBe(false);
  });

  test('a -shm file with mode 0444 → false', () => {
    const path = realDb();
    writeFileSync(`${path}-wal`, '');
    writeFileSync(`${path}-shm`, '');
    chmodSync(`${path}-shm`, 0o444);
    expect(isApplyWritable(path)).toBe(false);
  });
});

// AI review round 1, finding 6: after bot.db is replaced under a running service, `apply` refuses
// until a restart; the answer's applyWritable says so first, without asking the file system.
describe('applyWritableNow: the database the service holds, and the file system', () => {
  test('a replaced database file → false, and the file system is not asked', () => {
    const asked: string[] = [];
    const probe = applyWritableNow(DB, () => false, { exists: () => true, access: (path) => { asked.push(path); } });
    expect({ writable: probe(), asked }).toEqual({ writable: false, asked: [] });
  });

  test.each([
    ['writable', [DB, WAL, SHM], true],
    ['read-only', [], false],
  ])('the same database file, %s', (_label, writable, expected) => {
    expect(applyWritableNow(DB, () => true, fakeFs([DB, WAL, SHM], writable))()).toBe(expected);
  });
});
