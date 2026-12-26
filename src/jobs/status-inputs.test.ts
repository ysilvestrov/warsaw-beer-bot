import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { setJobState } from '../storage/job_state';
import { saveStatusSnapshot } from '../storage/status_snapshots';
import { recordHandlerFailure } from '../storage/handler_failures';
import { collectStatusInputs, previousWarsawDay } from './status-inputs';
import { collectStatus } from '../storage/stats';
import { CANARY_STATE_KEY } from './enrich-orphans';
import { SEVERITY_LAST_RESULT_KEY, SEVERITY_LAST_RUN_KEY } from './orphan-severity';
import { TRIAGE_LAST_RESULT_KEY, TRIAGE_LAST_RUN_KEY } from './orphan-triage';
import { UNLOCK_LAST_RESULT_KEY, UNLOCK_LAST_RUN_KEY } from './unlock-fixed-orphans';
import { BUG_REPORT_PAUSED_KEY } from './bug-report-worker';
import { FEST_MENU_LAST_KEY } from './fest-poll';
import { KEEPALIVE_LAST_KEY } from './fest-friend-feed';
import { addCoverage } from '../storage/fest_coverage';
import { GREEN_METRICS } from '../domain/status/test-inputs';

// Keep the real collectStatus; the #902 test hooks one call to publish a monitor sample mid-report.
vi.mock('../storage/stats', async (importActual) => {
  const actual = await importActual<typeof import('../storage/stats')>();
  return { ...actual, collectStatus: vi.fn(actual.collectStatus) };
});

const NOW = new Date('2026-10-06T07:00:00.000Z');
const DATE = '2026-10-06';
// This dev host is the production host: no test may fall back to the real default paths.
const missing = {
  testDiagnosticsPath: join(tmpdir(), 'wbb-status-inputs-missing', 'summary.json'),
  hostPatchPath: join(tmpdir(), 'wbb-status-inputs-missing', 'host-patch.json'),
};

function emptyDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

test('canary: absent → never ran; valid → value; malformed → unavailable', () => {
  const db = emptyDb();
  const absent = collectStatusInputs(db, NOW, DATE, missing).canary;
  setJobState(db, CANARY_STATE_KEY, JSON.stringify({ ok: false, at: '2026-10-06T03:30:10.000Z' }));
  const valid = collectStatusInputs(db, NOW, DATE, missing).canary;
  setJobState(db, CANARY_STATE_KEY, '{"ok":"yes"}');
  const malformed = collectStatusInputs(db, NOW, DATE, missing).canary;
  const raws = ['garbage', 'null', '{"ok":false,"at":"nope"}'];
  const broken = raws.map((raw) => {
    setJobState(db, CANARY_STATE_KEY, raw);
    return collectStatusInputs(db, NOW, DATE, missing).canary;
  });
  expect(broken).toEqual(raws.map(() => ({ ok: false, reason: 'стан канарки пошкоджено' })));
  expect([absent, valid, malformed]).toEqual([
    { ok: true, value: null },
    { ok: true, value: { ok: false, at: '2026-10-06T03:30:10.000Z' } },
    { ok: false, reason: 'стан канарки пошкоджено' },
  ]);
});

test('triage and unlock: ran today only when their run key is today; stale results are ignored', () => {
  const db = emptyDb();
  setJobState(db, TRIAGE_LAST_RUN_KEY, DATE);
  setJobState(db, TRIAGE_LAST_RESULT_KEY, JSON.stringify({ date: DATE, line: 'Тріаж: 7 рядків', saturated: 'Насичені: #452 (14) — усього 1' }));
  setJobState(db, UNLOCK_LAST_RUN_KEY, '2026-10-05');
  setJobState(db, UNLOCK_LAST_RESULT_KEY, JSON.stringify({ date: '2026-10-05', withheld: [{ beerId: 1, issueNumber: 2 }] }));
  const i = collectStatusInputs(db, NOW, DATE, missing);
  expect([i.triage, i.unlock]).toEqual([
    { ranToday: true, line: 'Тріаж: 7 рядків', saturated: 'Насичені: #452 (14) — усього 1' },
    { ranToday: false, withheld: [] },
  ]);
});

test('unlock result for today with an invalid row is unreadable, not zero withheld', () => {
  const db = emptyDb();
  setJobState(db, UNLOCK_LAST_RUN_KEY, DATE);
  setJobState(db, UNLOCK_LAST_RESULT_KEY, JSON.stringify({ date: DATE, withheld: [{ beerId: 1, issueNumber: 2 }, { beerId: -3, issueNumber: 4 }] }));
  expect(collectStatusInputs(db, NOW, DATE, missing).unlock).toEqual({ ranToday: true, withheld: null });
});

test.each([
  ['unparseable JSON', '{'],
  ['a non-object', '"x"'],
  ['a non-array withheld', JSON.stringify({ date: DATE, withheld: 'none' })],
  ['a null row', JSON.stringify({ date: DATE, withheld: [null] })],
])('unlock result for today that is %s is unreadable', (_name, raw) => {
  const db = emptyDb();
  setJobState(db, UNLOCK_LAST_RESULT_KEY, raw);
  expect(collectStatusInputs(db, NOW, DATE, missing).unlock.withheld).toBeNull();
});

test('unlock result of another date with a broken withheld is nothing to report', () => {
  const db = emptyDb();
  setJobState(db, UNLOCK_LAST_RESULT_KEY, JSON.stringify({ date: '2026-10-05', withheld: 'broken' }));
  expect(collectStatusInputs(db, NOW, DATE, missing).unlock.withheld).toEqual([]);
});

test('missing monitor file is unavailable disk data and null disk metrics', () => {
  const i = collectStatusInputs(emptyDb(), NOW, DATE, missing);
  expect([i.disk, i.metrics.diskBytesAvailable, i.metrics.inodesFree]).toEqual([
    { ok: false, reason: 'дані монітора недоступні' }, null, null,
  ]);
});

test('#469: a missing host summary is "підсумок патчів хоста недоступний" and upstream is "ще не завантажено"', () => {
  const inputs = collectStatusInputs(emptyDb(), NOW, DATE, missing);
  expect([inputs.hostPatch, inputs.upstream.nodeEnd]).toEqual([
    { ok: false, reason: 'підсумок патчів хоста недоступний' },
    { ok: false, reason: 'графік підтримки Node ще не завантажено' },
  ]);
});

test('#469: a valid host summary four hours old is "збирач патчів мовчить"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-status-inputs-stale-'));
  try {
    chmodSync(dir, 0o755);
    const file = join(dir, 'summary.json');
    writeFileSync(file, JSON.stringify({
      version: 1,
      timestamp: NOW.getTime() / 1000 - 4 * 3600,
      kernel: { running: '6.8.0-142-generic', newest_installed: '6.8.0-142-generic' },
      reboot_required: null,
      livepatch: { state: 'nothing-to-apply', upgrade_required_date: '2027-10-02' },
      stale_services: [],
      unattended: { last_run: null, security_pending: 0 },
      packages: { nodejs: '24.21.0-1nodesource1', cloudflared: '2026.10.0', litestream: null },
    }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const inputs = collectStatusInputs(emptyDb(), NOW, DATE, { ...missing, hostPatchPath: file, hostPatchUid: process.getuid!() });
    expect(inputs.hostPatch).toEqual({ ok: false, reason: 'збирач патчів мовчить' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no repo → no bug-report channel; a repo → summary and paused state', () => {
  const db = emptyDb();
  const without = collectStatusInputs(db, NOW, DATE, missing).bugReports;
  const withRepo = collectStatusInputs(db, NOW, DATE, { ...missing, repo: 'o/r' }).bugReports;
  expect([without, withRepo?.paused, withRepo?.summary.processed]).toEqual([null, null, 0]);
});

test('history covers the 13 days before the report date and excludes today', () => {
  const db = emptyDb();
  for (const date of ['2026-09-22', '2026-09-23', '2026-10-05', '2026-10-06']) {
    saveStatusSnapshot(db, { date, metrics: GREEN_METRICS, colours: [], createdAt: `${date}T07:00:00.000Z` });
  }
  expect(collectStatusInputs(db, NOW, DATE, missing).history.map((s) => s.date)).toEqual(['2026-09-23', '2026-10-05']);
});

test('fest inputs are null without a current or upcoming fest', () => {
  expect(collectStatusInputs(emptyDb(), new Date('2027-06-01T07:00:00.000Z'), '2027-06-01', missing).fest).toBeNull();
});

test('persisted pause, unlock result and fest timestamps are carried through as written', () => {
  const db = emptyDb();
  setJobState(db, BUG_REPORT_PAUSED_KEY, '{"since":"2026-10-06T04:12:33.000Z","status":401}');
  setJobState(db, UNLOCK_LAST_RUN_KEY, DATE);
  setJobState(db, UNLOCK_LAST_RESULT_KEY, JSON.stringify({ date: DATE, withheld: [{ beerId: 38770, issueNumber: 452 }] }));
  setJobState(db, FEST_MENU_LAST_KEY, '2026-10-06T01:00:00.000Z');
  setJobState(db, KEEPALIVE_LAST_KEY, '2026-10-05T07:00:00.000Z');
  const i = collectStatusInputs(db, NOW, DATE, { ...missing, repo: 'o/r' });
  expect([i.bugReports?.paused, i.unlock, i.fest]).toEqual([
    { since: '2026-10-06T04:12:33.000Z', status: 401 },
    { ranToday: true, withheld: [{ beerId: 38770, issueNumber: 452 }] },
    { menuLastAt: '2026-10-06T01:00:00.000Z', menuCycleMs: 21_600_000,
      keepaliveLastAt: '2026-10-05T07:00:00.000Z', keepaliveCycleMs: 86_400_000, over: false, session: null },
  ]);
});

test('canary: a timestamp more than a minute in the future is unreadable; within a minute it is kept', () => {
  const db = emptyDb();
  setJobState(db, CANARY_STATE_KEY, JSON.stringify({ ok: true, at: '2026-10-06T07:01:00.000Z' }));
  const withinSkew = collectStatusInputs(db, NOW, DATE, missing).canary;
  setJobState(db, CANARY_STATE_KEY, JSON.stringify({ ok: true, at: '2026-10-06T07:01:01.000Z' }));
  const future = collectStatusInputs(db, NOW, DATE, missing).canary;
  expect([withinSkew, future]).toEqual([
    { ok: true, value: { ok: true, at: '2026-10-06T07:01:00.000Z' } },
    { ok: false, reason: 'стан канарки пошкоджено' },
  ]);
});

test('triage that ran today: a missing, unparseable, null, wrongly typed or other-date result is unreadable', () => {
  const db = emptyDb();
  setJobState(db, TRIAGE_LAST_RUN_KEY, DATE);
  const missingResult = collectStatusInputs(db, NOW, DATE, missing).triage;
  const read = (raw: string) => { setJobState(db, TRIAGE_LAST_RESULT_KEY, raw); return collectStatusInputs(db, NOW, DATE, missing).triage; };
  const unreadable = { ranToday: true, line: null, saturated: null, unreadable: true };
  expect([
    missingResult,
    read('garbage'),
    read('null'),
    read('{}'),
    read(JSON.stringify({ date: DATE, line: 7 })),
    read(JSON.stringify({ date: DATE, line: 'Тріаж: 7 рядків', saturated: 5 })),
    read(JSON.stringify({ date: '2026-10-05', line: 'Тріаж: 3 рядки' })),
    read(JSON.stringify({ date: DATE, line: 'Тріаж: 7 рядків' })),
  ]).toEqual([
    unreadable, unreadable, unreadable, unreadable, unreadable, unreadable, unreadable,
    { ranToday: true, line: 'Тріаж: 7 рядків', saturated: null },
  ]);
});

test('triage that has not run today: an old or missing result is nothing to report', () => {
  const db = emptyDb();
  setJobState(db, TRIAGE_LAST_RUN_KEY, '2026-10-05');
  const none = collectStatusInputs(db, NOW, DATE, missing).triage;
  setJobState(db, TRIAGE_LAST_RESULT_KEY, JSON.stringify({ date: '2026-10-05', line: 'Тріаж: 3 рядки' }));
  const old = collectStatusInputs(db, NOW, DATE, missing).triage;
  expect([none, old]).toEqual([
    { ranToday: false, line: null, saturated: null },
    { ranToday: false, line: null, saturated: null },
  ]);
});

test('canary: timestamps Date.parse accepts but toISOString never writes are unreadable', () => {
  const db = emptyDb();
  setJobState(db, CANARY_STATE_KEY, JSON.stringify({ ok: true, at: '0' }));
  const zero = collectStatusInputs(db, NOW, DATE, missing).canary;
  setJobState(db, CANARY_STATE_KEY, JSON.stringify({ ok: true, at: 'Mon, 05 Oct 2026 07:00:00 GMT' }));
  const rfc = collectStatusInputs(db, NOW, DATE, missing).canary;
  expect([zero, rfc]).toEqual([
    { ok: false, reason: 'стан канарки пошкоджено' },
    { ok: false, reason: 'стан канарки пошкоджено' },
  ]);
});

test('pause marker: unparseable, wrongly typed or future-dated is unreadable; absent is not paused', () => {
  const db = emptyDb();
  const opts = { ...missing, repo: 'o/r' };
  const read = () => { const b = collectStatusInputs(db, NOW, DATE, opts).bugReports; return [b?.paused, b?.pausedUnreadable]; };
  const absent = read();
  setJobState(db, BUG_REPORT_PAUSED_KEY, 'garbage');
  const garbage = read();
  setJobState(db, BUG_REPORT_PAUSED_KEY, 'null');
  const literalNull = read();
  setJobState(db, BUG_REPORT_PAUSED_KEY, JSON.stringify({ since: 'nope', status: 401 }));
  const badSince = read();
  setJobState(db, BUG_REPORT_PAUSED_KEY, JSON.stringify({ since: '2026-10-06T04:12:33.000Z', status: '401' }));
  const badStatus = read();
  setJobState(db, BUG_REPORT_PAUSED_KEY, JSON.stringify({ since: '2027-01-01T00:00:00.000Z', status: 401 }));
  const future = read();
  expect([absent, garbage, literalNull, badSince, badStatus, future]).toEqual([
    [null, false], [null, true], [null, true], [null, true], [null, true], [null, true],
  ]);
});

test('handlerFailures: the last 24 hours from now, grouped; a row a millisecond older is out', () => {
  const db = emptyDb();
  // NOW is 2026-10-06T07:00:00.000Z, so the window starts at 2026-10-05T07:00:00.000Z.
  recordHandlerFailure(db, { at: '2026-10-05T06:59:59.999Z', source: '/old', error: 'e' });
  recordHandlerFailure(db, { at: '2026-10-05T07:00:00.000Z', source: '/beers', error: 'long' });
  recordHandlerFailure(db, { at: '2026-10-06T06:00:00.000Z', source: '/beers', error: 'long' });
  expect(collectStatusInputs(db, NOW, DATE, missing).handlerFailures).toEqual({
    ok: true, value: [{ source: '/beers', error: 'long', count: 2 }],
  });
});

test('handlerFailures: an unreadable table is a value, not an exception', () => {
  const db = emptyDb();
  db.exec('DROP TABLE handler_failures');
  expect(collectStatusInputs(db, NOW, DATE, missing).handlerFailures).toEqual({
    ok: false, reason: 'таблицю збоїв не прочитано',
  });
});

// Image deployment core, Task 5: in a container there is no `ysi` account to resolve, so the
// operator UID comes from WBB_OPERATOR_UID and must reach the monitor reader without `id`.
test('testDiagnosticsUid is the trusted owner of the monitor file and `id` is never run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-status-inputs-uid-'));
  const spy = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
    throw new Error('id must not run when the operator UID is configured');
  });
  syncBuiltinESMExports();
  try {
    chmodSync(dir, 0o755);
    const file = join(dir, 'summary.json');
    writeFileSync(file, JSON.stringify({
      version: 1, timestamp: NOW.getTime() / 1000 - 60, inodes_free: 2_000_000, bytes_available: 32_212_254_720,
      runs_inventory_available: true, pending_runs: 0,
    }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const inputs = collectStatusInputs(emptyDb(), NOW, DATE, { ...missing, testDiagnosticsPath: file, testDiagnosticsUid: process.getuid!() });
    expect([inputs.disk, spy.mock.calls.length]).toEqual([
      { ok: true, value: { bytesAvailable: 32_212_254_720, inodesFree: 2_000_000, pendingRuns: 0 } }, 0,
    ]);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// #902: the monitor publishes every 5 min at :01 and the report's DB queries take ~1.3 s, so a sample
// stamped after the tick's `now` can land while the report runs. Read after the queries it was a
// "future" timestamp and turned the infra line yellow. The host-patch summary has the same shape.
test('#902: summaries published during the DB queries do not make the monitor or host-patch data unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-status-inputs-902-'));
  const { collectStatus: realCollect } = await vi.importActual<typeof import('../storage/stats')>('../storage/stats');
  const monitor = (offsetSeconds: number, inodes: number) => ({
    version: 1, timestamp: NOW.getTime() / 1000 + offsetSeconds, inodes_free: inodes, bytes_available: 32_212_254_720,
    runs_inventory_available: true, pending_runs: 0,
  });
  const hostPatch = (offsetSeconds: number) => ({
    version: 1,
    timestamp: NOW.getTime() / 1000 + offsetSeconds,
    kernel: { running: '6.8.0-142-generic', newest_installed: '6.8.0-142-generic' },
    reboot_required: null,
    livepatch: { state: 'nothing-to-apply', upgrade_required_date: '2027-10-02' },
    stale_services: [],
    unattended: { last_run: null, security_pending: 0 },
    packages: { nodejs: '24.21.0-1nodesource1', cloudflared: '2026.10.0', litestream: null },
  });
  // Atomic replace, as both collectors publish.
  const publish = (file: string, body: object) => {
    const next = `${file}.next`;
    writeFileSync(next, JSON.stringify(body), { mode: 0o644 });
    chmodSync(next, 0o644);
    renameSync(next, file);
  };
  try {
    chmodSync(dir, 0o755);
    const monitorFile = join(dir, 'summary.json');
    const hostFile = join(dir, 'host-patch.json');
    publish(monitorFile, monitor(-299, 2_000_000));
    publish(hostFile, hostPatch(-600));
    vi.mocked(collectStatus).mockImplementationOnce((db, now) => {
      publish(monitorFile, monitor(1.3, 1_999_999));
      publish(hostFile, hostPatch(1.3));
      return realCollect(db, now);
    });
    const inputs = collectStatusInputs(emptyDb(), NOW, DATE, {
      ...missing, testDiagnosticsPath: monitorFile, testDiagnosticsUid: process.getuid!(),
      hostPatchPath: hostFile, hostPatchUid: process.getuid!(),
    });
    expect([inputs.disk, inputs.hostPatch.ok]).toEqual([
      { ok: true, value: { bytesAvailable: 32_212_254_720, inodesFree: 2_000_000, pendingRuns: 0 } }, true,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The status judges the Node that runs the bot, not the host package (spec 2026-10-11 §10).
test('runtimeNode is the version of this process', () => {
  expect(collectStatusInputs(emptyDb(), NOW, DATE, missing).runtimeNode).toBe(process.versions.node);
});

describe('fest eyes in the status (#885)', () => {
  // WFP22 seed: session 2 is 2026-10-16 12:00–22:00 UTC, session 3 ends 2026-10-17 22:00; main venue 11142155.
  const MAIN = 11142155;
  const covered = () => {
    const db = emptyDb();
    addCoverage(db, MAIN, { from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T15:29:00.000Z' }, 'mcp_venue', '2026-10-16T15:29:00.000Z');
    addCoverage(db, MAIN, { from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T22:00:00.000Z' }, 'laptop', '2026-10-16T22:00:00.000Z');
    addCoverage(db, 2167060, { from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T22:00:00.000Z' }, 'mcp_venue', '2026-10-16T22:00:00.000Z');
    return db;
  };

  it('a session on now is judged up to now, with the spans of each eye on the main venue and the configured eyes', () => {
    const i = collectStatusInputs(covered(), new Date('2026-10-16T16:00:00.000Z'), '2026-10-16', { ...missing, festEyes: { mcp: true, server: false } });
    expect(i.fest?.session).toEqual({
      from: '2026-10-16T12:00:00.000Z', to: '2026-10-16T16:00:00.000Z',
      eyes: {
        mcp_venue: { enabled: true, spans: [{ from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T15:29:00.000Z' }] },
        server: { enabled: false, spans: [] },
        laptop: { enabled: true, spans: [{ from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T22:00:00.000Z' }] },
      },
      notices: [],
    });
  });

  it('alerts held quiet in the judged session are read with their time; one from an earlier session is not', () => {
    const db = covered();
    setJobState(db, 'fest_notice_at:mcp_down', '2026-10-16T15:40:00.000Z');
    setJobState(db, 'fest_notice_at:cookie', '2026-10-15T20:00:00.000Z');
    setJobState(db, 'fest_mcp_login_alert_at', '2026-10-16T15:00:00.000Z');
    const i = collectStatusInputs(db, new Date('2026-10-17T05:00:00.000Z'), '2026-10-17', missing);
    expect(i.fest?.session?.notices).toEqual([{ key: 'mcp_down', at: '2026-10-16T15:40:00.000Z' }]);
  });

  it('a laptop that covered only another fest venue counts as on, with no spans on the main one', () => {
    const db = emptyDb();
    addCoverage(db, 2167060, { from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T22:00:00.000Z' }, 'laptop', '2026-10-16T22:00:00.000Z');
    const i = collectStatusInputs(db, new Date('2026-10-17T05:00:00.000Z'), '2026-10-17', missing);
    expect(i.fest?.session?.eyes.laptop).toEqual({ enabled: true, spans: [] });
  });

  it('a laptop that covered the main venue counts as on even when the main venue is not among the fest venues', () => {
    const db = emptyDb();
    db.prepare('DELETE FROM fest_venues WHERE venue_id = ?').run(MAIN);
    addCoverage(db, MAIN, { from_at: '2026-10-16T12:00:00.000Z', to_at: '2026-10-16T13:00:00.000Z' }, 'laptop', '2026-10-16T13:00:00.000Z');
    const i = collectStatusInputs(db, new Date('2026-10-17T05:00:00.000Z'), '2026-10-17', missing);
    expect(i.fest?.session?.eyes.laptop.enabled).toBe(true);
  });

  it('a fest in session is judged over one that ended within the day', () => {
    const db = emptyDb();
    db.prepare(`INSERT INTO fests (slug, name, menu_venue_id, target_min_rating, target_style_patterns) VALUES ('next', 'Next', 42, 3.5, '[]')`).run();
    db.prepare(`INSERT INTO fest_sessions (fest_id, session_no, start_at, end_at) SELECT id, 1, '2026-10-18T10:00:00.000Z', '2026-10-18T20:00:00.000Z' FROM fests WHERE slug = 'next'`).run();
    const i = collectStatusInputs(db, new Date('2026-10-18T12:00:00.000Z'), '2026-10-18', missing);
    expect([i.fest?.session?.from, i.fest?.over]).toEqual(['2026-10-18T10:00:00.000Z', false]);
  });

  it('the next morning judges the session that ended in the night, whole', () => {
    const i = collectStatusInputs(covered(), new Date('2026-10-17T05:00:00.000Z'), '2026-10-17', missing);
    expect([i.fest?.session?.from, i.fest?.session?.to, i.fest?.over]).toEqual(['2026-10-16T12:00:00.000Z', '2026-10-16T22:00:00.000Z', false]);
  });

  it('the fest stays in the status for a day after its last session, then leaves', () => {
    const db = emptyDb();
    const after = (h: number) => collectStatusInputs(db, new Date(Date.parse('2026-10-17T22:00:00.000Z') + h * 3_600_000), '2026-10-18', missing).fest;
    expect([after(23)?.over, after(23)?.session?.to, after(25)]).toEqual([true, '2026-10-17T22:00:00.000Z', null]);
  });
});

// spec 2026-12-26-triage-severity-routing
test.each([
  [DATE, { date: DATE, changed: 2, owners: 1, error: null }, { ranToday: true, line: 'severity: 2 змінено, 1 твоїх', error: null }],
  ['2026-01-01', { date: DATE, changed: 0, owners: 0, error: 'boom' }, { ranToday: false, line: 'severity: 0 змінено, 0 твоїх', error: 'boom' }],
  ['2026-01-01', { date: '2026-01-01', changed: 5, owners: 0, error: 'old' }, { ranToday: false, line: null, error: null }],
])('severity last run %s with result %j', (lastRun, result, expected) => {
  const db = emptyDb();
  setJobState(db, SEVERITY_LAST_RUN_KEY, lastRun);
  setJobState(db, SEVERITY_LAST_RESULT_KEY, JSON.stringify(result));
  expect(collectStatusInputs(db, NOW, DATE, missing).severity).toEqual(expected);
});

// spec 2026-12-12-agent-daily-metrics: the agents' day is the previous Warsaw calendar day.
test.each([
  ['2026-10-06T07:00:00Z', { from: '2026-10-04T22:00:00.000Z', to: '2026-10-05T22:00:00.000Z' }],
  ['2026-12-12T08:00:00Z', { from: '2026-12-10T23:00:00.000Z', to: '2026-12-11T23:00:00.000Z' }],
  // 2026-03-29 is the 23-hour day (CET → CEST).
  ['2026-03-30T07:00:00Z', { from: '2026-03-28T23:00:00.000Z', to: '2026-03-29T22:00:00.000Z' }],
  // A moment just after Warsaw midnight still names the whole previous day.
  ['2026-12-11T23:00:00Z', { from: '2026-12-10T23:00:00.000Z', to: '2026-12-11T23:00:00.000Z' }],
])('previousWarsawDay(%s) is %j', (now, expected) => {
  expect(previousWarsawDay(new Date(now))).toEqual(expected);
});
