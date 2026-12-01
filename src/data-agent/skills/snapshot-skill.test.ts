import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { openDb, type DB } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { openReadOnlyDb } from '../db';
import { createSnapshotFile, retainSnapshots, snapshotFilePath, sweepSnapshotDir } from './snapshot-skill';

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

test('leaves only the gzip behind, not the uncompressed database', async () => {
  const { openSource, stateDir } = setup();
  const file = await createSnapshotFile(openSource, stateDir);
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([`${file.id}.db.gz`]);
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
    .toEqual([`${newest.id}.db.gz`, 'other.db.gz.tmp']);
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

  test('the file a build just wrote stays even when twelve others carry newer mtimes', async () => {
    // Every seeded file is dated ~70 days past NOW (and past the real clock that stamps the build),
    // so by mtime the new build is the oldest of thirteen.
    const { openSource, stateDir, dir } = aged(TWELVE.map(([name, age]): [string, number] => [name, age - 100_000]));
    const built = await createSnapshotFile(openSource, stateDir, 3, undefined, () => NOW);
    expect(readdirSync(dir).sort()).toEqual([
      `${built.id}.db.gz`, 'a.db.gz', 'b.db.gz', 'c.db.gz', 'd.db.gz', 'e.db.gz', 'f.db.gz', 'g.db.gz', 'h.db.gz', 'i.db.gz',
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
