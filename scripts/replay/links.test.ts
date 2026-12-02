import { afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../../src/storage/db';
import { migrate } from '../../src/storage/schema';
import { buildSnapshot } from '../../src/data-agent/snapshot';
import { listBeerCatalog } from '../../src/jobs/refresh-ontap';
import { formatLinksReplay, replayLinks } from './links';
import { gzipSync } from 'node:zlib';
import { fetchSnapshot } from '../data-agent-client/cli';
import { runCli, writeFileAtomic } from './cli';
import type { CodeRevision } from './revision';

// The matcher the replay calls, replaceable per test and restored after each: the test below needs the
// same snapshot to get a different answer from the code under replay, which no real code change gives.
const matcher = vi.hoisted(() => ({
  real: null as unknown as (...args: unknown[]) => unknown,
  impl: null as unknown as (...args: unknown[]) => unknown,
}));
vi.mock('../../src/domain/matcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/domain/matcher')>();
  matcher.real = actual.matchPrepared as (...args: unknown[]) => unknown;
  matcher.impl = matcher.real;
  return { ...actual, matchPrepared: (...args: unknown[]) => matcher.impl(...args) };
});
afterEach(() => { matcher.impl = matcher.real; });

const REVISION: CodeRevision = { commit: 'c0ffee0123456789abcdef0123456789abcdef01', dirty: false };
const opts = { codeRevision: REVISION };

function insertBeer(db: DB, b: { brewery: string; name: string; abv: number | null }): number {
  return Number(db.prepare(
    `INSERT INTO beers (name, brewery, abv, normalized_name, normalized_brewery) VALUES (?, ?, ?, ?, ?)`,
  ).run(b.name, b.brewery, b.abv, b.name.toLowerCase(), b.brewery.toLowerCase()).lastInsertRowid);
}

function insertSnapshot(db: DB, pubId: number, at: string): number {
  return Number(db.prepare('INSERT INTO tap_snapshots (pub_id, snapshot_at) VALUES (?, ?)').run(pubId, at).lastInsertRowid);
}

function insertTap(db: DB, snapshotId: number, t: { beer_ref: string; brewery_ref: string | null; abv: number | null }): void {
  db.prepare(
    `INSERT INTO taps (snapshot_id, tap_number, beer_ref, brewery_ref, abv, ibu, style, u_rating)
     VALUES (?, 1, ?, ?, ?, NULL, NULL, NULL)`,
  ).run(snapshotId, t.beer_ref, t.brewery_ref, t.abv);
}

function insertLink(
  db: DB, l: { id: number; ontap_ref: string; brewery_ref: string; beer: number | null; reviewed?: 0 | 1; merged_at?: string },
): void {
  db.prepare(
    `INSERT INTO match_links (id, ontap_ref, brewery_ref, untappd_beer_id, confidence, reviewed_by_user, merged_at)
     VALUES (?, ?, ?, ?, 1.0, ?, ?)`,
  ).run(l.id, l.ontap_ref, l.brewery_ref, l.beer, l.reviewed ?? 0, l.merged_at ?? null);
}

function deactivate(db: DB, beerId: number): void {
  db.prepare(
    `INSERT INTO legacy_orphan_dispositions (beer_id, issue_number, card_brewery, card_name, card_abv,
       brewery_text, name_text, abv_key, failure_source_url, reason, evidence_url, operator, inactive_at)
     VALUES (?, 700, 'Zamkniety Browar', 'Stary Sierota', NULL, 'zamkniety browar', 'stary sierota', '',
       'https://example.test/src', 'gone', 'https://example.test/evidence', 'owner', '2026-11-01T00:00:00Z')`,
  ).run(beerId);
}

// The source the way production has it (openDb + migrate), the snapshot the way the data-agent builds it.
async function fixture() {
  const db = openDb(':memory:');
  migrate(db);
  const atak = insertBeer(db, { brewery: 'Pinta', name: 'Atak Chmielu', abv: 6.1 });
  const rocznikLight = insertBeer(db, { brewery: 'Kingpin', name: 'Rocznik Specjalny', abv: 3.0 });
  const rocznikStrong = insertBeer(db, { brewery: 'Kingpin', name: 'Rocznik Specjalny', abv: 5.0 });
  const sierota = insertBeer(db, { brewery: 'Zamkniety Browar', name: 'Stary Sierota', abv: null });
  deactivate(db, sierota);
  const canonical = Number(db.prepare(`INSERT INTO beers (untappd_id, name, brewery, normalized_name, normalized_brewery)
    VALUES (9001, 'Canonical', 'Elsewhere', 'canonical', 'elsewhere')`).run().lastInsertRowid);

  const pubId = Number(db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('kufle', 'Kufle', 'warszawa')`).run().lastInsertRowid);
  const older = insertSnapshot(db, pubId, '2026-11-20T10:00:00Z');
  const newer = insertSnapshot(db, pubId, '2026-11-27T10:00:00Z');

  insertTap(db, newer, { beer_ref: 'Atak Chmielu', brewery_ref: 'Pinta', abv: 6.1 });
  insertTap(db, newer, { beer_ref: 'Nieistniejace Piwo Xyz', brewery_ref: 'Browar Qwerty Zzz', abv: 4.4 });
  insertTap(db, newer, { beer_ref: 'Atak Chmielu', brewery_ref: 'Pinta Pinned', abv: 6.1 });
  insertTap(db, newer, { beer_ref: 'N/A', brewery_ref: 'Pinta', abv: null });
  insertTap(db, newer, { beer_ref: '   ', brewery_ref: 'Some Brewery', abv: null });
  // Two rows of one pair: the older one's ABV would pick the 5.0 vintage, the newer one's the 3.0 vintage.
  insertTap(db, older, { beer_ref: 'Rocznik Specjalny', brewery_ref: 'Kingpin', abv: 5.0 });
  insertTap(db, newer, { beer_ref: 'Rocznik Specjalny', brewery_ref: 'Kingpin', abv: 3.0 });
  insertTap(db, newer, { beer_ref: 'Stary Sierota', brewery_ref: 'Zamkniety Browar', abv: null });
  insertTap(db, newer, { beer_ref: 'Atak Chmielu', brewery_ref: null, abv: 6.1 });
  insertTap(db, newer, { beer_ref: 'Zupelnie Inne Piwo Qqq', brewery_ref: 'Browar Mmm Nnn', abv: 5.2 });

  insertLink(db, { id: 2, ontap_ref: 'Atak Chmielu', brewery_ref: 'Pinta', beer: atak });
  insertLink(db, { id: 3, ontap_ref: 'Nieistniejace Piwo Xyz', brewery_ref: 'Browar Qwerty Zzz', beer: null });
  insertLink(db, { id: 4, ontap_ref: 'Atak Chmielu', brewery_ref: 'Pinta Pinned', beer: atak, reviewed: 1 });
  insertLink(db, { id: 5, ontap_ref: 'Gone From Taps', brewery_ref: 'Pinta', beer: atak });
  insertLink(db, { id: 6, ontap_ref: 'N/A', brewery_ref: 'Pinta', beer: null });
  insertLink(db, { id: 7, ontap_ref: '   ', brewery_ref: 'Some Brewery', beer: null });
  insertLink(db, { id: 10, ontap_ref: 'Rocznik Specjalny', brewery_ref: 'Kingpin', beer: rocznikStrong });
  insertLink(db, { id: 11, ontap_ref: 'Stary Sierota', brewery_ref: 'Zamkniety Browar', beer: sierota });
  // A tap without a brewery is stored as NULL in `taps` and as '' in `match_links` (#632).
  insertLink(db, { id: 100, ontap_ref: 'Atak Chmielu', brewery_ref: '', beer: atak });
  // A remembered merge (#366) the matcher misses: production keeps the link, the replay says null.
  insertLink(db, { id: 101, ontap_ref: 'Zupelnie Inne Piwo Qqq', brewery_ref: 'Browar Mmm Nnn', beer: canonical, merged_at: '2026-11-01T00:00:00Z' });

  const dir = mkdtempSync(join(tmpdir(), 'wbb-replay-'));
  const snapshotPath = join(dir, 'snap.db');
  const report = await buildSnapshot(db, snapshotPath);
  return { db, dir, snapshotPath, schemaVersion: report.schemaVersion, ids: { atak, rocznikLight, rocznikStrong, sierota, canonical } };
}

test('answers every replayable link with the production matcher chain', async () => {
  const { snapshotPath, ids } = await fixture();
  const replay = await replayLinks(snapshotPath, opts);
  expect(replay.results).toEqual({
    2: ids.atak,
    3: null,
    7: 'drop',
    10: ids.rocznikLight,
    11: null,
    100: ids.atak,
    101: null,
  });
});

test('counts the links it does not replay by why', async () => {
  const { snapshotPath } = await fixture();
  const replay = await replayLinks(snapshotPath, opts);
  expect(replay.counts).toEqual({ replayed: 7, pinned: 1, noTapRow: 1, emptyRef: 1 });
});

test('a pinned link is counted, not answered', async () => {
  const { snapshotPath } = await fixture();
  const replay = await replayLinks(snapshotPath, opts);
  expect(Object.hasOwn(replay.results, '4')).toBe(false);
});

test('a link without a tap row and an empty ref are not answered', async () => {
  const { snapshotPath } = await fixture();
  const replay = await replayLinks(snapshotPath, opts);
  expect([Object.hasOwn(replay.results, '5'), Object.hasOwn(replay.results, '6')]).toEqual([false, false]);
});

test('names the snapshot by the sha256 of its file and reports both schema heads', async () => {
  const { snapshotPath, schemaVersion } = await fixture();
  const replay = await replayLinks(snapshotPath, opts);
  expect({
    snapshotSha256: replay.snapshotSha256,
    snapshotSchemaVersion: replay.snapshotSchemaVersion,
    codeSchemaHead: replay.codeSchemaHead,
  }).toEqual({
    snapshotSha256: createHash('sha256').update(readFileSync(snapshotPath)).digest('hex'),
    snapshotSchemaVersion: schemaVersion,
    codeSchemaHead: schemaVersion,
  });
});

test('records the code revision it was given', async () => {
  const { snapshotPath } = await fixture();
  expect((await replayLinks(snapshotPath, opts)).codeRevision).toEqual(REVISION);
});

test('without an injected revision it reads the real checkout\'s', async () => {
  const { snapshotPath } = await fixture();
  const { commit } = (await replayLinks(snapshotPath)).codeRevision;
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
});

test('leaves the snapshot file byte for byte as it was', async () => {
  const { snapshotPath } = await fixture();
  const before = readFileSync(snapshotPath);
  await replayLinks(snapshotPath, opts);
  expect(readFileSync(snapshotPath).equals(before)).toBe(true);
});

test('two runs give equal objects and byte-identical files', async () => {
  const { snapshotPath, dir } = await fixture();
  const [first, second] = [await replayLinks(snapshotPath, opts), await replayLinks(snapshotPath, opts)];
  const deps = { replay: (path: string) => replayLinks(path, opts), writeAtomic: writeFileAtomic, readFile: readFileSync, issueReplay: null };
  await runCli(['links', '--snapshot', snapshotPath, '--out', join(dir, 'a.json')], deps);
  await runCli(['links', '--snapshot', snapshotPath, '--out', join(dir, 'b.json')], deps);
  expect(second).toEqual(first);
  expect(readFileSync(join(dir, 'b.json')).equals(readFileSync(join(dir, 'a.json')))).toBe(true);
});

test('the file form pins field order, numeric key order, two-space indent and a trailing newline', () => {
  const text = formatLinksReplay({
    snapshotSha256: 'ab'.repeat(32),
    snapshotSchemaVersion: 51,
    codeSchemaHead: 52,
    codeRevision: { commit: 'ab'.repeat(20), dirty: true },
    counts: { replayed: 4, pinned: 0, noTapRow: 1, emptyRef: 2 },
    results: { 100: 3, 11: 'drop', 7: null, 10: 42 },
  });
  expect(text).toBe(`{
  "snapshotSha256": "${'ab'.repeat(32)}",
  "snapshotSchemaVersion": 51,
  "codeSchemaHead": 52,
  "codeRevision": {
    "commit": "${'ab'.repeat(20)}",
    "dirty": true
  },
  "counts": {
    "replayed": 4,
    "pinned": 0,
    "noTapRow": 1,
    "emptyRef": 2
  },
  "results": {
    "7": null,
    "10": 42,
    "11": "drop",
    "100": 3
  }
}
`);
});

test('a missing snapshot file fails instead of being created', async () => {
  const { dir } = await fixture();
  await expect(replayLinks(join(dir, 'absent.db'), opts)).rejects.toThrow(/ENOENT/);
});

// The one bot-code change of this task: listBeerCatalog is exported, its query is unchanged.
test('listBeerCatalog still lists every beer except the ones with an active disposition', async () => {
  const { db, ids } = await fixture();
  expect(listBeerCatalog(db).map((b) => b.id)).toEqual([ids.atak, ids.rocznikLight, ids.rocznikStrong, ids.canonical]);
});

// The chain the evidence rests on: the snapshot the client CLI writes (its `fileSha256`), the replay
// files built on that file (`snapshotSha256`) and the comparison of two of them all name ONE hash.
test('the client CLI\'s fileSha256, the replay\'s snapshotSha256 and the diff\'s snapshotSha256 are one value', async () => {
  const { snapshotPath, dir } = await fixture();
  const bytes = readFileSync(snapshotPath);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const packed = gzipSync(bytes);
  const fetched = join(dir, 'fetched.db');
  const report = await fetchSnapshot({
    runSkill: async () => ({
      state: 'TASK_STATE_COMPLETED', data: [],
      files: [{ url: 'https://agent.example/files/snapshots/1', sha256: createHash('sha256').update(packed).digest('hex'), bytes: packed.length, schemaVersion: 51 }],
    }),
    downloadFile: async () => packed,
    writeAtomic: (path: string, data: Buffer) => writeFileSync(path, data),
  }, fetched);
  const before = await replayLinks(fetched, { codeRevision: REVISION });
  const after = await replayLinks(fetched, { codeRevision: { commit: 'dead0123456789abcdef0123456789abcdef0123', dirty: false } });
  writeFileAtomic(join(dir, 'before.json'), formatLinksReplay(before));
  writeFileAtomic(join(dir, 'after.json'), formatLinksReplay(after));
  const diff = await runCli(['diff', '--before', join(dir, 'before.json'), '--after', join(dir, 'after.json')], {
    replay: async () => before, writeAtomic: writeFileAtomic, readFile: readFileSync, issueReplay: null,
  });
  expect([report.fileSha256, before.snapshotSha256, JSON.parse(diff.stdout!).snapshotSha256]).toEqual([expected, expected, expected]);
});

// The replay's reason to exist: the same snapshot, a different answer from the matcher under replay,
// and `replay:diff` names exactly that link.
test('a matcher that answers differently for one link on the same snapshot shows exactly that link as changed', async () => {
  const { snapshotPath, dir, ids } = await fixture();
  const first = await replayLinks(snapshotPath, opts);
  // Link 2 is the only tap of brewery "Pinta" named "Atak Chmielu" that is replayed: it answers the other Kingpin beer.
  matcher.impl = (input, ...rest) => {
    const { brewery, name } = input as { brewery: string; name: string };
    return brewery === 'Pinta' && name === 'Atak Chmielu'
      ? { id: ids.rocznikLight, confidence: 1 }
      : matcher.real(input, ...rest);
  };
  const second = await replayLinks(snapshotPath, { codeRevision: { commit: 'dead0123456789abcdef0123456789abcdef0123', dirty: false } });
  writeFileAtomic(join(dir, 'before.json'), formatLinksReplay(first));
  writeFileAtomic(join(dir, 'after.json'), formatLinksReplay(second));
  const diff = await runCli(['diff', '--before', join(dir, 'before.json'), '--after', join(dir, 'after.json')], {
    replay: async () => first, writeAtomic: writeFileAtomic, readFile: readFileSync, issueReplay: null,
  });
  expect(diff).toEqual({
    exitCode: 3,
    stdout: `{"before":"c0ffee0","after":"dead012","dirty":false,"snapshotSha256":"${first.snapshotSha256}","compared":7,"changed":1,"onlyInBefore":0,"onlyInAfter":0}`,
    stderr: [`changed 2: ${ids.atak} -> ${ids.rocznikLight}`],
  });
});
