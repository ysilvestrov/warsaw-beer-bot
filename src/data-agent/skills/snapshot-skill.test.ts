import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { openReadOnlyDb } from '../db';
import pino from 'pino';
import { createSnapshotFile, findReusableSnapshot, retainSnapshots, snapshotFilePath, snapshotSkill, sweepSnapshotDir } from './snapshot-skill';

// A file source the build opens through `openSource`, as in production; `writer` is the test's
// own handle for seeding. `opened` lists every connection handed out, so a test can check each
// was closed.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-state-'));
  const dbPath = join(dir, 'bot.db');
  const writer = openDb(dbPath);
  migrate(writer);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  const opened: DB[] = [];
  const openSource = () => { const db = openReadOnlyDb(dbPath); opened.push(db); return db; };
  return { writer, openSource, opened, stateDir: join(dir, 'state') };
}

test('writes a gzip whose checksum and size it reports', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  const bytes = readFileSync(file.path);
  expect({ sha256: file.sha256, bytes: file.bytes })
    .toEqual({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
});

test('the gzip unpacks into a database holding the copied rows', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  const unpacked = join(stateDir, 'check.db');
  writeFileSync(unpacked, gunzipSync(readFileSync(file.path)));
  const snap = new Database(unpacked, { readonly: true });
  expect(snap.prepare('SELECT slug, name, city FROM pubs').all())
    .toEqual([{ slug: 'p', name: 'Pub', city: 'warszawa' }]);
});

test('leaves only the gzip and its metadata behind, not the uncompressed database', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  expect(readdirSync(join(stateDir, 'snapshots')).sort()).toEqual([`${file.id}.db.gz`, `${file.id}.json`]);
});

test('the metadata file holds the checksum, the size and the report of the build', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  const stored: unknown = JSON.parse(readFileSync(join(stateDir, 'snapshots', `${file.id}.json`), 'utf8'));
  expect(stored).toEqual({ sha256: file.sha256, bytes: file.bytes, builtAt: file.builtAt, report: file.report });
});

// A clock an hour ahead: every file just written is past the download window, so only the count
// decides what retention keeps.
const anHourLater = () => Date.now() + 60 * 60 * 1000;

test('keeps the newest files up to the limit and removes the older ones', async () => {
  const { openSource, stateDir } = setup();
  const first = await createSnapshotFile(openSource, stateDir, 2, undefined, anHourLater);
  const second = await createSnapshotFile(openSource, stateDir, 2, undefined, anHourLater);
  const third = await createSnapshotFile(openSource, stateDir, 2, undefined, anHourLater);
  expect({
    first: snapshotFilePath(stateDir, first.id),
    second: snapshotFilePath(stateDir, second.id),
    third: snapshotFilePath(stateDir, third.id),
  }).toEqual({ first: null, second: second.path, third: third.path });
});

test('resolves no path for an id that is not a UUID', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '../../etc/passwd')).toBe(null);
});

test('resolves no path for a UUID that was never issued', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '00000000-0000-4000-8000-000000000000')).toBe(null);
});

test('resolves no path for a UUID-named symlink, even to a readable file', () => {
  const { stateDir } = setup();
  const dir = join(stateDir, 'snapshots');
  mkdirSync(dir, { recursive: true });
  const outside = join(stateDir, 'outside.txt');
  writeFileSync(outside, 'not a snapshot');
  const id = '00000000-0000-4000-8000-000000000001';
  symlinkSync(outside, join(dir, `${id}.db.gz`));
  expect(snapshotFilePath(stateDir, id)).toBe(null);
});

test('the snapshot directory is owner-only, and so are the gzip and its metadata', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  const mode = (path: string) => statSync(path).mode & 0o777;
  expect({
    dir: mode(join(stateDir, 'snapshots')), gz: mode(file.path), json: mode(join(stateDir, 'snapshots', `${file.id}.json`)),
  }).toEqual({ dir: 0o700, gz: 0o600, json: 0o600 });
});

test('the raw database is created owner-only while it exists', async () => {
  const { openSource, stateDir } = setup();
  const modes: number[] = [];
  // The gzip's writer runs while the raw database is still on disk: record its mode from there.
  const spyingWrite = (path: string) => {
    modes.push(statSync(path.replace(/\.gz\.tmp$/, '')).mode & 0o777);
    return createWriteStream(path, { mode: 0o600 });
  };
  await createSnapshotFile(openSource, stateDir, 3, spyingWrite);
  expect(modes).toEqual([0o600]);
});

// A pruning step that fails must not turn a published artifact into a failed task.
// Root ignores permission bits, so the read-only directory would not refuse the unlinks.
test.skipIf(process.getuid?.() === 0)('old entries that cannot be removed are each reported, and the build stands', async () => {
  const { openSource, stateDir } = setup();
  const dir = join(stateDir, 'snapshots');
  mkdirSync(dir, { recursive: true });
  const longAgo = new Date(Date.parse('2026-01-01T00:00:00.000Z'));
  for (const name of ['old1.db.gz', 'old2.db.gz']) {
    writeFileSync(join(dir, name), 'x');
    utimesSync(join(dir, name), longAgo, longAgo);
  }
  const errors: unknown[] = [];
  // The clock is read twice: for builtAt, then just before retention runs. The directory turns
  // read-only on the second read, so every unlink of retention is refused.
  const turnsReadOnlyOnSecondRead = [() => {}, () => chmodSync(dir, 0o500)];
  const readOnlyAtRetention = () => { turnsReadOnlyOnSecondRead.shift()?.(); return anHourLater(); };
  let built;
  try {
    built = await createSnapshotFile(openSource, stateDir, 1, undefined, readOnlyAtRetention, (err) => { errors.push(err); });
  } finally {
    chmodSync(dir, 0o700);
  }
  expect({ errors, left: readdirSync(dir).sort() }).toEqual({
    errors: [expect.objectContaining({ code: 'EACCES' }), expect.objectContaining({ code: 'EACCES' })],
    left: [`${built.id}.db.gz`, `${built.id}.json`, 'old1.db.gz', 'old2.db.gz'].sort(),
  });
});

test('a gzip write that fails part-way leaves nothing behind', async () => {
  const { openSource, stateDir } = setup();
  // A destination that lands ten bytes on disk, then fails as a full disk would.
  const failingWrite = (path: string) => new Writable({
    write(chunk: Buffer, _encoding, callback) {
      writeFileSync(path, chunk.subarray(0, 10));
      callback(new Error('disk full'));
    },
  });
  await expect(createSnapshotFile(openSource, stateDir, 3, failingWrite)).rejects.toThrow('disk full');
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([]);
});

test('retention counts only finished gzips, not another run\'s temporary file', async () => {
  const { openSource, stateDir } = setup();
  mkdirSync(join(stateDir, 'snapshots'), { recursive: true });
  writeFileSync(join(stateDir, 'snapshots', 'other.db.gz.tmp'), 'in progress');
  await createSnapshotFile(openSource, stateDir, 1, undefined, anHourLater);
  const newest = await createSnapshotFile(openSource, stateDir, 1, undefined, anHourLater);
  expect(readdirSync(join(stateDir, 'snapshots')).sort())
    .toEqual([`${newest.id}.db.gz`, `${newest.id}.json`, 'other.db.gz.tmp']);
});

test('reports the schema head and the row count of each copied table', async () => {
  const { writer, openSource, stateDir } = setup();
  writer.prepare('INSERT INTO schema_version (version) VALUES (9001)').run();
  const file = await createSnapshotFile(openSource, stateDir);
  expect({ schemaVersion: file.report.schemaVersion, pubs: file.report.tables.pubs, beers: file.report.tables.beers })
    .toEqual({ schemaVersion: 9001, pubs: 1, beers: 0 });
});

test('a source that fails to close does not replace the error that failed the build', async () => {
  const { writer, openSource, stateDir } = setup();
  writer.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  const failingClose = () => {
    const db = openSource();
    db.close = () => { throw new Error('close failed'); };
    return db;
  };
  await expect(createSnapshotFile(failingClose, stateDir))
    .rejects.toThrow('snapshot: beers has columns outside the allowlist: secret_note');
});

test('a gzip write that fails before creating its file still reports its own error', async () => {
  const { openSource, stateDir } = setup();
  const failsAtOnce = () => new Writable({ write(_chunk, _encoding, callback) { callback(new Error('no space')); } });
  await expect(createSnapshotFile(openSource, stateDir, 3, failsAtOnce)).rejects.toThrow('no space');
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([]);
});

test('the source connection it opened is closed after a successful build', async () => {
  const { openSource, opened, stateDir } = setup();
  await createSnapshotFile(openSource, stateDir);
  expect(opened.map((db) => db.open)).toEqual([false]);
});

test('the source connection it opened is closed after a failed build', async () => {
  const { writer, openSource, opened, stateDir } = setup();
  writer.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  await expect(createSnapshotFile(openSource, stateDir))
    .rejects.toThrow('snapshot: beers has columns outside the allowlist: secret_note');
  expect({ open: opened.map((db) => db.open), left: readdirSync(join(stateDir, 'snapshots')) })
    .toEqual({ open: [false], left: [] });
});

describe('retention keeps a file a slow client may still be downloading', () => {
  const NOW = Date.parse('2026-12-01T12:00:00.000Z');
  const MIN = 60_000;
  // Four finished gzips, the newest a minute old and each one older by a minute, up to `oldest`.
  function four(oldestAgeMin: number) {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    const ages: [string, number][] = [['a.db.gz', 1], ['b.db.gz', 2], ['c.db.gz', 3], ['d.db.gz', oldestAgeMin]];
    for (const [name, age] of ages) {
      writeFileSync(join(dir, name), 'x');
      const at = new Date(NOW - age * MIN);
      utimesSync(join(dir, name), at, at);
    }
    return { stateDir, dir };
  }

  test('four files whose oldest is 14 minutes old all stay', () => {
    const { stateDir, dir } = four(14);
    expect({ removed: retainSnapshots(stateDir, NOW), left: readdirSync(dir).sort() })
      .toEqual({ removed: [], left: ['a.db.gz', 'b.db.gz', 'c.db.gz', 'd.db.gz'] });
  });

  test('the same four with the oldest 16 minutes old leave the newest three', () => {
    const { stateDir, dir } = four(16);
    expect({ removed: retainSnapshots(stateDir, NOW), left: readdirSync(dir).sort() })
      .toEqual({ removed: ['d.db.gz'], left: ['a.db.gz', 'b.db.gz', 'c.db.gz'] });
  });

  test('a file exactly 15 minutes old is past the window', () => {
    const { stateDir } = four(15);
    expect(retainSnapshots(stateDir, NOW)).toEqual(['d.db.gz']);
  });

  // Finished gzips named by letter, aged in minutes (a negative age is a future mtime).
  function aged(ages: [string, number][]) {
    const { openSource, stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    for (const [name, age] of ages) {
      writeFileSync(join(dir, name), 'x');
      const at = new Date(NOW - age * MIN);
      utimesSync(join(dir, name), at, at);
    }
    return { openSource, stateDir, dir };
  }
  const TWELVE: [string, number][] = [
    ['a.db.gz', 1], ['b.db.gz', 2], ['c.db.gz', 3], ['d.db.gz', 4], ['e.db.gz', 5], ['f.db.gz', 6],
    ['g.db.gz', 7], ['h.db.gz', 8], ['i.db.gz', 9], ['j.db.gz', 10], ['k.db.gz', 11], ['l.db.gz', 12],
  ];

  test('twelve files all younger than the window: exactly the ten newest stay', () => {
    const { stateDir, dir } = aged(TWELVE);
    expect({ removed: retainSnapshots(stateDir, NOW).sort(), left: readdirSync(dir).sort() }).toEqual({
      removed: ['k.db.gz', 'l.db.gz'],
      left: ['a.db.gz', 'b.db.gz', 'c.db.gz', 'd.db.gz', 'e.db.gz', 'f.db.gz', 'g.db.gz', 'h.db.gz', 'i.db.gz', 'j.db.gz'],
    });
  });

  test('five files whose two oldest are past the window leave three', () => {
    const { stateDir, dir } = aged([['a.db.gz', 1], ['b.db.gz', 2], ['c.db.gz', 3], ['d.db.gz', 16], ['e.db.gz', 17]]);
    expect({ removed: retainSnapshots(stateDir, NOW).sort(), left: readdirSync(dir).sort() })
      .toEqual({ removed: ['d.db.gz', 'e.db.gz'], left: ['a.db.gz', 'b.db.gz', 'c.db.gz'] });
  });

  // Equal mtimes: the name decides, never the order the directory lists them in.
  test('among files of equal mtime the names sorting first stay', () => {
    const names = ['h', 'c', 'f', 'a', 'g', 'd', 'b', 'e'].map((n): [string, number] => [`${n}.db.gz`, 20]);
    const { stateDir, dir } = aged(names);
    expect({ removed: retainSnapshots(stateDir, NOW, 2).sort(), left: readdirSync(dir).sort() }).toEqual({
      removed: ['c.db.gz', 'd.db.gz', 'e.db.gz', 'f.db.gz', 'g.db.gz', 'h.db.gz'], left: ['a.db.gz', 'b.db.gz'],
    });
  });

  test('the file a build just wrote stays even when twelve others carry newer mtimes', async () => {
    // Every seeded file is dated ~70 days past NOW (and past the real clock that stamps the build),
    // so by mtime the new build is the oldest of thirteen.
    const { openSource, stateDir, dir } = aged(TWELVE.map(([name, age]): [string, number] => [name, age - 100_000]));
    const built = await createSnapshotFile(openSource, stateDir, 3, undefined, () => NOW);
    expect(readdirSync(dir).sort()).toEqual([
      `${built.id}.db.gz`, `${built.id}.json`, 'a.db.gz', 'b.db.gz', 'c.db.gz', 'd.db.gz', 'e.db.gz', 'f.db.gz', 'g.db.gz', 'h.db.gz', 'i.db.gz',
    ].sort());
  });

  test('a build keeps every file younger than the window, beyond the count', async () => {
    const { openSource, stateDir } = setup();
    const files = [];
    for (let i = 0; i < 4; i += 1) files.push(await createSnapshotFile(openSource, stateDir));
    expect(files.map((f) => snapshotFilePath(stateDir, f.id))).toEqual(files.map((f) => f.path));
  });
});

describe('sweepSnapshotDir', () => {
  test('removes the leftovers of a crash, one by one, and keeps finished gzips', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    for (const name of ['a.db', 'b.db.tmp', 'b.db.tmp-journal', 'c.db.gz.tmp', 'd.db.gz']) writeFileSync(join(dir, name), 'x');
    const removed = sweepSnapshotDir(stateDir);
    expect({ removed: removed.sort(), left: readdirSync(dir) })
      .toEqual({ removed: ['a.db', 'b.db.tmp', 'b.db.tmp-journal', 'c.db.gz.tmp'], left: ['d.db.gz'] });
  });

  test('removes a metadata file whose gzip is gone and a metadata temp file, keeps a pair and a lone gzip', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    for (const name of ['p.db.gz', 'p.json', 'q.db.gz', 'r.json', 's.json.tmp']) writeFileSync(join(dir, name), 'x');
    const removed = sweepSnapshotDir(stateDir);
    expect({ removed: removed.sort(), left: readdirSync(dir).sort() })
      .toEqual({ removed: ['r.json', 's.json.tmp'], left: ['p.db.gz', 'p.json', 'q.db.gz'] });
  });

  test('a directory that does not exist yet has nothing to sweep', () => {
    const { stateDir } = setup();
    expect(sweepSnapshotDir(stateDir)).toEqual([]);
  });

  test('leaves alone a directory whose name ends like a leftover', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(join(dir, 'odd.db'), { recursive: true });
    expect({ removed: sweepSnapshotDir(stateDir), left: readdirSync(dir) }).toEqual({ removed: [], left: ['odd.db'] });
  });
});

type Plant = (db: DB, sentinel: string) => void;

// Each row hides the sentinel where the snapshot must not carry it: a table outside the
// allowlist, a replaced column of an allowlisted table, and both operator columns of a reopened row.
const PLANTS: [string, string, Plant][] = [
  ['a table outside the allowlist', 'SENTINEL-7f3a9c-table', (db, s) => {
    db.prepare(`INSERT INTO job_state (key, value) VALUES ('probe', ?)`).run(s);
  }],
  ['beers.untappd_id_source', 'SENTINEL-7f3a9c-source', (db, s) => {
    // The column has a CHECK on its values; the probe needs an arbitrary string there.
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`UPDATE beers SET untappd_id_source = ?`).run(s);
    db.pragma('ignore_check_constraints = OFF');
  }],
  ['both operator columns of a reopened disposition', 'SENTINEL-7f3a9c-operator', (db, s) => {
    db.prepare(
      `INSERT INTO legacy_orphan_dispositions
         (beer_id, issue_number, card_brewery, card_name, brewery_text, name_text, abv_key,
          failure_source_url, reason, evidence_url, operator, inactive_at,
          reopened_at, reopening_reason, reopening_evidence_url, reopening_operator)
       VALUES (1, 7, 'PINTA', 'Atak', 'pinta', 'atak', '6.1', 'http://s', 'r', 'http://e',
          ?, '2026-01-01', '2026-02-01', 'back', 'http://r', ?)`,
    ).run(s, s);
  }],
];

test.each(PLANTS)('the gunzipped snapshot holds no byte of a sentinel hidden in %s', async (_where, sentinel, plant) => {
  const { writer, openSource, stateDir } = setup();
  writer.prepare(`INSERT INTO beers (name, brewery, normalized_name, normalized_brewery) VALUES ('B', 'PINTA', 'b', 'pinta')`).run();
  plant(writer, sentinel);
  const file = await createSnapshotFile(openSource, stateDir);
  expect(gunzipSync(readFileSync(file.path)).includes(Buffer.from(sentinel))).toBe(false);
});

describe('retention removes the metadata with its gzip', () => {
  const NOW = Date.parse('2026-12-01T12:00:00.000Z');
  const HOUR = 60 * 60_000;

  test('the files of the evicted gzip go, the pairs of the kept ones and a lone gzip stay', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    const ages: [string, number][] = [
      ['a.db.gz', 2], ['a.json', 2], ['b.db.gz', 3], ['b.json', 3], ['c.db.gz', 4], ['d.db.gz', 5], ['d.json', 5],
    ];
    for (const [name, hours] of ages) {
      writeFileSync(join(dir, name), 'x');
      const at = new Date(NOW - hours * HOUR);
      utimesSync(join(dir, name), at, at);
    }
    expect({ removed: retainSnapshots(stateDir, NOW, 3), left: readdirSync(dir).sort() })
      .toEqual({ removed: ['d.db.gz'], left: ['a.db.gz', 'a.json', 'b.db.gz', 'b.json', 'c.db.gz'] });
  });
});

describe('directory scans skip entries that are not regular files', () => {
  const NOW = Date.parse('2026-12-01T12:00:00.000Z');
  const HOUR = 60 * 60_000;

  test('retention prunes the old gzips although a dangling .db.gz link and a .db.gz directory are present', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling.db.gz'));
    mkdirSync(join(dir, 'folder.db.gz'));
    for (const [name, hours] of [['a.db.gz', 2], ['b.db.gz', 3], ['c.db.gz', 4], ['d.db.gz', 5]] as [string, number][]) {
      writeFileSync(join(dir, name), 'x');
      const at = new Date(NOW - hours * HOUR);
      utimesSync(join(dir, name), at, at);
    }
    expect(retainSnapshots(stateDir, NOW, 3)).toEqual(['d.db.gz']);
  });

  test('reuse ignores a dangling .db.gz link and answers with the real newest file', async () => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    symlinkSync(join(stateDir, 'snapshots', 'nowhere'), join(stateDir, 'snapshots', 'dangling.db.gz'));
    expect(findReusableSnapshot(stateDir, Date.now(), 60_000)?.id).toBe(made.id);
  });

  // #1077: the file's mtime carries sub-millisecond digits while the clock gives whole
  // milliseconds, so a snapshot written in the same millisecond as the reuse check looked dated in
  // the future. Each test pins the timestamp utimes really wrote, in exact nanoseconds.
  const onDisk = (path: string) => {
    const ns = statSync(path, { bigint: true }).mtimeNs;
    return { ms: Number(ns / 1_000_000n), subMsNs: Number(ns % 1_000_000n) };
  };

  test('reuse answers with a snapshot written later within the same millisecond as now', async () => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    utimesSync(made.path, (NOW + 0.5) / 1000, (NOW + 0.5) / 1000);
    expect({ onDisk: onDisk(made.path), id: findReusableSnapshot(stateDir, NOW, 60_000)?.id })
      .toEqual({ onDisk: { ms: NOW, subMsNs: 499_963 }, id: made.id });
  });

  test('reuse answers with a snapshot in the last nanoseconds of now, which float mtimeMs rounds up to the next millisecond', async () => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    utimesSync(made.path, (NOW + 1) / 1000, (NOW + 1) / 1000);
    expect({ onDisk: onDisk(made.path), floatMs: statSync(made.path).mtimeMs, id: findReusableSnapshot(stateDir, NOW, 60_000)?.id })
      .toEqual({ onDisk: { ms: NOW, subMsNs: 999_927 }, floatMs: NOW + 1, id: made.id });
  });

  test('reuse still refuses a snapshot dated in the millisecond after now', async () => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    utimesSync(made.path, (NOW + 1.5) / 1000, (NOW + 1.5) / 1000);
    expect({ onDisk: onDisk(made.path).ms, reused: findReusableSnapshot(stateDir, NOW, 60_000) })
      .toEqual({ onDisk: NOW + 1, reused: null });
  });

  // Reading the exact mtimeNs must not coarsen what retention sees: two files a few hundred
  // nanoseconds apart within one microsecond are still ordered by time, not by name.
  test('retention keeps the later of two files within one microsecond, whatever their names', () => {
    const { stateDir } = setup();
    const dir = join(stateDir, 'snapshots');
    mkdirSync(dir, { recursive: true });
    const base = NOW - 2 * HOUR;
    writeFileSync(join(dir, 'a.db.gz'), 'x');
    writeFileSync(join(dir, 'z.db.gz'), 'x');
    utimesSync(join(dir, 'a.db.gz'), (base + 0.0002) / 1000, (base + 0.0002) / 1000);
    utimesSync(join(dir, 'z.db.gz'), (base + 0.0007) / 1000, (base + 0.0007) / 1000);
    const ns = (name: string) => Number(statSync(join(dir, name), { bigint: true }).mtimeNs - BigInt(base) * 1_000_000n);
    expect({ a: ns('a.db.gz'), z: ns('z.db.gz'), removed: retainSnapshots(stateDir, NOW, 1) })
      .toEqual({ a: 238, z: 715, removed: ['a.db.gz'] });
  });

  // Whole-millisecond age makes two files of one millisecond equally old; the newest is still the
  // later mtime, never directory order. Both name orders run, so a pick by readdir order fails one.
  test.each([['a', 'b'], ['b', 'a']])('within one millisecond the later file without metadata (%s) wins over the earlier valid one: a build, no fallback', async (later, earlier) => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    const dir = join(stateDir, 'snapshots');
    copyFileSync(made.path, join(dir, `${earlier}.db.gz`));
    copyFileSync(join(dir, `${made.id}.json`), join(dir, `${earlier}.json`));
    writeFileSync(join(dir, `${later}.db.gz`), 'no metadata');
    unlinkSync(made.path);
    utimesSync(join(dir, `${earlier}.db.gz`), (NOW - 10 + 0.1) / 1000, (NOW - 10 + 0.1) / 1000);
    utimesSync(join(dir, `${later}.db.gz`), (NOW - 10 + 0.8) / 1000, (NOW - 10 + 0.8) / 1000);
    expect({ earlier: onDisk(join(dir, `${earlier}.db.gz`)).ms, later: onDisk(join(dir, `${later}.db.gz`)).ms, reused: findReusableSnapshot(stateDir, NOW, 60_000) })
      .toEqual({ earlier: NOW - 10, later: NOW - 10, reused: null });
  });

  test('reuse refuses a gzip whose size differs from the stored metadata', async () => {
    const { openSource, stateDir } = setup();
    const made = await createSnapshotFile(openSource, stateDir);
    writeFileSync(made.path, 'truncated');
    expect(findReusableSnapshot(stateDir, Date.now(), 60_000)).toBeNull();
  });
});

describe('a raw database that cannot be removed after the publish', () => {
  test('the build still answers and reports the failure the way retention failures are reported', async () => {
    const { openSource, stateDir } = setup();
    const errors: unknown[] = [];
    // At the end of the gzip write the raw file is swapped for a non-empty directory, which unlink refuses.
    const openWrite = (path: string) => {
      const out = createWriteStream(path, { mode: 0o600 });
      const raw = path.replace(/\.db\.gz\.tmp$/, '.db');
      out.once('finish', () => {
        unlinkSync(raw);
        mkdirSync(raw);
        writeFileSync(join(raw, 'keep'), 'x');
      });
      return out;
    };
    const file = await createSnapshotFile(openSource, stateDir, 3, openWrite, Date.now, (err) => errors.push(err));
    expect({ id: typeof file.id, errors: errors.length }).toEqual({ id: 'string', errors: 1 });
  });
});

describe('the snapshot skill reuses a fresh snapshot', () => {
  const MIN = 60_000;
  const START = Date.parse('2026-12-01T12:00:00.000Z');
  const ctx = { log: pino({ level: 'silent' }) };

  // The clock is the test's; the file's mtime is set from it, as the real clock sets it in production.
  function rig(reuseSeconds: number) {
    const { openSource, opened, stateDir } = setup();
    let clock = START;
    const skill = snapshotSkill({
      openSource, stateDir, publicUrl: 'http://agent', reuseSeconds, now: () => clock,
    });
    const answer = async () => {
      const outcome = await skill.run({}, ctx);
      // A refusal has no parts: the metadata/url asserted by each test would then be undefined and fail.
      const [part] = (outcome as Extract<typeof outcome, { kind: 'completed' }>).parts;
      return { kind: outcome.kind, url: part.content?.value, metadata: part.metadata };
    };
    const stamp = (name: string, at: number) => {
      const date = new Date(at);
      utimesSync(join(stateDir, 'snapshots', name), date, date);
    };
    return {
      answer, opened, stateDir, stamp, openSource,
      advance: (ms: number) => { clock += ms; },
      gz: () => readdirSync(join(stateDir, 'snapshots')).filter((n) => n.endsWith('.db.gz')),
    };
  }

  test('a second call within the window answers with the same file and builds nothing', async () => {
    const r = rig(300);
    const first = await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(4 * MIN);
    const second = await r.answer();
    expect({ opened: r.opened.length, url: second.url, files: r.gz().length })
      .toEqual({ opened: 1, url: first.url, files: 1 });
  });

  test('the reused answer carries the metadata of the original and reused: true', async () => {
    const r = rig(300);
    const first = await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(MIN);
    const second = await r.answer();
    expect({ first: first.metadata?.reused, second: second.metadata })
      .toEqual({ first: false, second: { ...first.metadata, reused: true } });
  });

  test('the answer is a completed outcome', async () => {
    const r = rig(300);
    expect((await r.answer()).kind).toBe('completed');
  });

  test('a fresh build says when it was built, by the injected clock', async () => {
    const r = rig(300);
    expect((await r.answer()).metadata?.builtAt).toBe('2026-12-01T12:00:00.000Z');
  });

  test('a reuse four minutes later carries the original builtAt, not the later time', async () => {
    const r = rig(300);
    await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(4 * MIN);
    expect((await r.answer()).metadata?.builtAt).toBe('2026-12-01T12:00:00.000Z');
  });

  test('when the newest fresh file has no valid metadata a build happens, not a fallback to the older one', async () => {
    const r = rig(300);
    const older = await createSnapshotFile(r.openSource, r.stateDir);
    const newer = await createSnapshotFile(r.openSource, r.stateDir);
    r.stamp(`${older.id}.db.gz`, START - 3 * MIN);
    r.stamp(`${newer.id}.db.gz`, START - MIN);
    unlinkSync(join(r.stateDir, 'snapshots', `${newer.id}.json`));
    const answered = await r.answer();
    expect({ opened: r.opened.length, reused: answered.metadata?.reused, olderUsed: answered.url === `http://agent/files/snapshots/${older.id}` })
      .toEqual({ opened: 3, reused: false, olderUsed: false });
  });

  test('a call after the window builds a new snapshot', async () => {
    const r = rig(300);
    const first = await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(6 * MIN);
    const second = await r.answer();
    expect({ opened: r.opened.length, same: second.url === first.url, reused: second.metadata?.reused })
      .toEqual({ opened: 2, same: false, reused: false });
  });

  test('a file exactly as old as the window is not reused', async () => {
    const r = rig(300);
    await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(5 * MIN);
    await r.answer();
    expect(r.opened.length).toBe(2);
  });

  test('zero turns reuse off', async () => {
    const r = rig(0);
    await r.answer();
    r.stamp(r.gz()[0], START);
    await r.answer();
    expect(r.opened.length).toBe(2);
  });

  test('a reused answer does not renew the file: reused at 4 minutes, built again at 6', async () => {
    const r = rig(300);
    await r.answer();
    r.stamp(r.gz()[0], START);
    r.advance(4 * MIN);
    const atFour = await r.answer();
    r.advance(2 * MIN);
    const atSix = await r.answer();
    expect({ reusedAtFour: atFour.metadata?.reused, reusedAtSix: atSix.metadata?.reused, opened: r.opened.length })
      .toEqual({ reusedAtFour: true, reusedAtSix: false, opened: 2 });
  });

  test('a gzip without readable metadata is never reused', async () => {
    const r = rig(300);
    await r.answer();
    const [name] = r.gz();
    r.stamp(name, START);
    unlinkSync(join(r.stateDir, 'snapshots', name.replace('.db.gz', '.json')));
    r.advance(MIN);
    const second = await r.answer();
    expect({ opened: r.opened.length, reused: second.metadata?.reused }).toEqual({ opened: 2, reused: false });
  });

  test.each([
    ['not JSON', 'nope'],
    ['a wrong shape', JSON.stringify({ sha256: 'x', bytes: 'many' })],
  ])('metadata that is %s is treated as absent', async (_label, text) => {
    const r = rig(300);
    await r.answer();
    const [name] = r.gz();
    r.stamp(name, START);
    writeFileSync(join(r.stateDir, 'snapshots', name.replace('.db.gz', '.json')), text);
    r.advance(MIN);
    const second = await r.answer();
    expect({ opened: r.opened.length, reused: second.metadata?.reused }).toEqual({ opened: 2, reused: false });
  });

  test('a file from the future is not reused', async () => {
    const r = rig(300);
    await r.answer();
    r.stamp(r.gz()[0], START + 10 * MIN);
    await r.answer();
    expect(r.opened.length).toBe(2);
  });

  test('the newest of two fresh snapshots is the one reused', async () => {
    const r = rig(300);
    const older = await createSnapshotFile(r.openSource, r.stateDir);
    const newer = await createSnapshotFile(r.openSource, r.stateDir);
    r.stamp(`${older.id}.db.gz`, START - 3 * MIN);
    r.stamp(`${newer.id}.db.gz`, START - MIN);
    const answered = await r.answer();
    expect({ opened: r.opened.length, url: answered.url }).toEqual({ opened: 2, url: `http://agent/files/snapshots/${newer.id}` });
  });
});
