import pino from 'pino';
import { tmpdir } from 'node:os';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { loadEnv } from '../config/env';
import { join } from 'node:path';
import type { BugReportSummary } from '../domain/bug-report-types';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { buildBugReportLine, buildDailyReport, dailyStatus, dailyStatusEnvDeps, type DailyStatusDeps, shouldSendDailyStatus, EVENTS_FOOTER, resetDailyStatusFallbackForTests } from './daily-status';
import { getJobState, setJobState } from '../storage/job_state';
import { insertReport, markDone } from '../storage/bug_reports';
import { recordMatchUsage } from '../storage/api_usage';
import { listStatusSnapshots, saveStatusSnapshot } from '../storage/status_snapshots';
import { recordHandlerFailure } from '../storage/handler_failures';
import { GREEN_METRICS } from '../domain/status/test-inputs';
import { SEVERITY_LAST_RESULT_KEY } from './orphan-severity';
import { TRIAGE_LAST_RESULT_KEY } from './orphan-triage';
import { recordAgentRun } from '../storage/agent_runs';

// This dev host is the production host: no test may fall back to the real default paths.
const missingMonitor = {
  testDiagnosticsPath: join(tmpdir(), 'wbb-daily-missing', 'summary.json'),
  hostPatchPath: join(tmpdir(), 'wbb-daily-missing', 'host-patch.json'),
};

const silentLog = pino({ level: 'silent' });

beforeEach(() => { resetDailyStatusFallbackForTests(); });

function emptyDb() {
  const db = openDb(':memory:');
  migrate(db);
  return db;
}

const emptyReportSummary: BugReportSummary = {
  processed: 0, byVerdict: { new: 0, duplicate_open: 0, duplicate_closed: 0, not_a_bug: 0 },
  queued: 0, needsReview: [], failed: [], closedLinks: [],
};

test('buildBugReportLine omits a completely idle report pipeline', () => {
  expect(buildBugReportLine(emptyReportSummary, null, 'ysilvestrov/warsaw-beer-bot')).toBeNull();
});

test('buildBugReportLine shows queued reports even when none was processed', () => {
  expect(buildBugReportLine({ ...emptyReportSummary, queued: 2 }, null,
    'ysilvestrov/warsaw-beer-bot')).toBe(
    'скарги за добу: оброблено 0 (нових 0, відкритих дублікатів 0, закритих дублікатів 0, не-баг 0), у черзі 2, потребують перевірки 0, збоїв 0',
  );
});

test('buildBugReportLine lists every closed duplicate and every review ID', () => {
  const summary: BugReportSummary = {
    processed: 7, byVerdict: { new: 1, duplicate_open: 2, duplicate_closed: 2, not_a_bug: 1 },
    queued: 3, needsReview: [8, 10], failed: [9],
    closedLinks: [{ reportId: 4, issueNumber: 77 }, { reportId: 5, issueNumber: 78 }],
  };
  expect(buildBugReportLine(summary, null, 'ysilvestrov/warsaw-beer-bot')).toBe([
    'скарги за добу: оброблено 7 (нових 1, відкритих дублікатів 2, закритих дублікатів 2, не-баг 1), у черзі 3, потребують перевірки 2, збоїв 1',
    '  R-4 → https://github.com/ysilvestrov/warsaw-beer-bot/issues/77',
    '  R-5 → https://github.com/ysilvestrov/warsaw-beer-bot/issues/78',
    '  перевірити: R-8, R-10, R-9',
  ].join('\n'));
});

test('buildBugReportLine puts a paused warning first even with zero activity', () => {
  expect(buildBugReportLine(emptyReportSummary,
    { since: '2026-09-27T12:34:00.000Z', status: 402 },
    'ysilvestrov/warsaw-beer-bot')).toBe([
    '⚠️ скарги на паузі з 2026-09-27 12:34 UTC: ключ відхилено (402)',
    'скарги за добу: оброблено 0 (нових 0, відкритих дублікатів 0, закритих дублікатів 0, не-баг 0), у черзі 0, потребують перевірки 0, збоїв 0',
  ].join('\n'));
});

test('dailyStatus: no-op when notifyAdmin is undefined', async () => {
  const db = emptyDb();
  await expect(
    dailyStatus({ db, log: silentLog, ...missingMonitor, now: () => new Date('2026-06-04T07:00:00Z') }),
  ).resolves.toBeUndefined();
});

test('dailyStatus: sends once in window and records the Warsaw date', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  await dailyStatus({
    db, log: silentLog, ...missingMonitor,
    notifyAdmin: async (msg: string) => { sent.push(msg); },
    now: () => new Date('2026-06-21T07:00:00Z'), // 09:00 Warsaw
  });
  expect(sent.length).toBe(1);
  expect(getJobState(db, 'daily_status_last_sent')).toBe('2026-06-21');
});

test('dailyStatus: no-op outside the window', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  await dailyStatus({
    db, log: silentLog, ...missingMonitor,
    notifyAdmin: async (msg: string) => { sent.push(msg); },
    now: () => new Date('2026-06-21T11:00:00Z'), // 13:00 Warsaw
  });
  expect(sent.length).toBe(0);
  expect(getJobState(db, 'daily_status_last_sent')).toBeNull();
});

test('dailyStatus: no-op when already sent today (idempotent across ticks)', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const deps = {
    db, log: silentLog, ...missingMonitor,
    notifyAdmin: async (msg: string) => { sent.push(msg); },
    now: () => new Date('2026-06-21T07:00:00Z'),
  };
  await dailyStatus(deps);
  await dailyStatus(deps); // second tick same morning
  expect(sent.length).toBe(1);
});

test('dailyStatus: does NOT record the date when send fails (retried next tick)', async () => {
  const db = emptyDb();
  let calls = 0;
  const deps = {
    db, log: silentLog, ...missingMonitor,
    notifyAdmin: async () => { calls += 1; throw new Error('telegram down'); },
    now: () => new Date('2026-06-21T07:00:00Z'),
  };
  await dailyStatus(deps);
  expect(getJobState(db, 'daily_status_last_sent')).toBeNull();
  await dailyStatus(deps); // retry: should attempt again, not be blocked
  expect(calls).toBe(2);
});

// June = CEST (UTC+2): 07:00Z = 09:00 Warsaw. January = CET (UTC+1): 08:00Z = 09:00 Warsaw.
test('shouldSendDailyStatus: before window (08:59 Warsaw) → no send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T06:59:00Z'), lastSentDate: null });
  expect(r).toEqual({ send: false, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: window open (09:00 Warsaw), not yet sent → send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T07:00:00Z'), lastSentDate: null });
  expect(r).toEqual({ send: true, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: late in window (11:59 Warsaw) → send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T09:59:00Z'), lastSentDate: null });
  expect(r).toEqual({ send: true, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: window closed (12:00 Warsaw) → no send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T10:00:00Z'), lastSentDate: null });
  expect(r).toEqual({ send: false, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: in window but already sent today → no send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T07:00:00Z'), lastSentDate: '2026-06-21' });
  expect(r).toEqual({ send: false, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: in window, last sent yesterday → send', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-06-21T07:00:00Z'), lastSentDate: '2026-06-20' });
  expect(r).toEqual({ send: true, dateKey: '2026-06-21' });
});

test('shouldSendDailyStatus: winter CET, 09:00 Warsaw = 08:00Z → send with correct date', () => {
  const r = shouldSendDailyStatus({ now: new Date('2026-01-15T08:00:00Z'), lastSentDate: null });
  expect(r).toEqual({ send: true, dateKey: '2026-01-15' });
});

test('dailyStatus: picks up today\'s triage result from job_state', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const now = () => new Date('2026-07-05T07:30:00Z'); // 09:30 Warsaw
  setJobState(db, TRIAGE_LAST_RESULT_KEY,
    JSON.stringify({ date: '2026-07-05', line: 'Тріаж: 1 нових' }));
  await dailyStatus({ db, log: silentLog, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); }, now });
  expect(sent[0]).toContain('• Тріаж: 1 нових');
});

test('dailyStatus: the triage line carries today\'s severity changes', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const now = () => new Date('2026-07-05T07:30:00Z');
  setJobState(db, TRIAGE_LAST_RESULT_KEY, JSON.stringify({ date: '2026-07-05', line: 'Тріаж: 1 нових' }));
  setJobState(db, SEVERITY_LAST_RESULT_KEY, JSON.stringify({ date: '2026-07-05', changed: 2, owners: 1, error: null }));
  await dailyStatus({ db, log: silentLog, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); }, now });
  expect(sent[0]).toContain('• Тріаж: 1 нових; severity: 2 змінено, 1 твоїх');
});

test('dailyStatus: stale (yesterday) triage result is ignored', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const now = () => new Date('2026-07-05T07:30:00Z');
  setJobState(db, TRIAGE_LAST_RESULT_KEY,
    JSON.stringify({ date: '2026-07-04', line: 'Тріаж: 9 нових' }));
  await dailyStatus({ db, log: silentLog, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); }, now });
  expect(sent[0]).not.toContain('Тріаж');
});

// Forward compatibility is not theoretical here: the payload written by the run on the
// morning of the deploy has no `saturated` key, and the digest reads it that same day.
test('#431: a payload written before this change reads as no saturated line', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const now = () => new Date('2026-07-05T07:30:00Z');
  setJobState(db, TRIAGE_LAST_RESULT_KEY,
    JSON.stringify({ date: '2026-07-05', line: 'Тріаж: 50 нових' }));
  await dailyStatus({ db, log: silentLog, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); }, now });
  expect(sent[0]).toContain('• Тріаж: 50 нових');
  expect(sent[0]).not.toContain('Насичені');
});


test('dailyStatus sends the traffic light and writes today\'s snapshot first', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t) => { sent.push(t); } });
  expect([
    sent.length,
    sent[0].split('\n')[0],
    sent[0].includes(`ℹ️ ${EVENTS_FOOTER}`),
    sent[0].split('\n').includes('ℹ️ не виміряно: помилки /match і MCP — ще не підключені (етап 2)'),
    sent[0].includes('  • скрейпів кранів немає взагалі'),
    db.prepare('SELECT date FROM status_snapshots').all(),
    getJobState(db, 'daily_status_last_sent'),
  ]).toEqual([1, '🔴 Статус бота — 2026-10-06 09:00 · потрібна реакція', true, true, true, [{ date: '2026-10-06' }], '2026-10-06']);
});

test('a failed send keeps the snapshot and leaves the day open for the next tick', async () => {
  const db = emptyDb();
  await dailyStatus({ db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async () => { throw new Error('synthetic transport unavailable'); } });
  expect([db.prepare('SELECT date FROM status_snapshots').all(), getJobState(db, 'daily_status_last_sent')])
    .toEqual([[{ date: '2026-10-06' }], null]);
});

test('a report that cannot be assembled sends one 🔴 fallback per day and never marks delivery', async () => {
  const db = emptyDb();
  db.exec('DROP TABLE status_snapshots');
  const sent: string[] = [];
  const deps = { db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t: string) => { sent.push(t); } };
  await dailyStatus(deps);
  await dailyStatus(deps);
  expect([sent.length, sent[0].startsWith('🔴 Статус бота — 2026-10-06 09:00 · звіт не зібрано: '),
    sent[0].includes('no such table: status_snapshots'),
    getJobState(db, 'daily_status_last_sent'), getJobState(db, 'daily_status_fallback_sent')])
    .toEqual([1, true, true, null, '2026-10-06']);
});

test('a week of history removes the history footer', async () => {
  const db = emptyDb();
  for (const date of ['2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']) {
    saveStatusSnapshot(db, { date, metrics: GREEN_METRICS, colours: [], createdAt: `${date}T07:00:00.000Z` });
  }
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t) => { sent.push(t); } });
  expect(sent[0].split('\n').filter((l) => l.startsWith('ℹ️'))).toEqual([
    `ℹ️ ${EVENTS_FOOTER}`,
    'ℹ️ не виміряно: помилки /match і MCP — ще не підключені (етап 2)',
  ]);
});

test('a fallback whose send throws leaves the fallback marker unset so the next tick retries', async () => {
  const db = emptyDb();
  db.exec('DROP TABLE status_snapshots');
  await dailyStatus({ db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async () => { throw new Error('synthetic transport unavailable'); } });
  expect(getJobState(db, 'daily_status_fallback_sent')).toBeNull();
});

test('a database that cannot be read at all still gets the fallback, once, without rejecting', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  const now = () => new Date('2026-10-06T07:00:00Z');
  // The first read (last-sent marker) must succeed for the job to proceed; close right after it.
  const realPrepare = db.prepare.bind(db);
  let reads = 0;
  db.prepare = ((sql: string) => {
    reads += 1;
    if (reads === 2) db.close();
    return realPrepare(sql);
  }) as typeof db.prepare;
  await expect(dailyStatus({ db, log: silentLog, now, ...missingMonitor,
    notifyAdmin: async (t) => { sent.push(t); } })).resolves.toBeUndefined();
  expect([sent.length, sent[0].startsWith('🔴 Статус бота — 2026-10-06 09:00 · звіт не зібрано: ')]).toEqual([1, true]);
});

test('a database that fails on the very first read still gets one fallback per day, deduped in-process', async () => {
  const db = emptyDb();
  db.close();
  const sent: string[] = [];
  const deps = { db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t: string) => { sent.push(t); } };
  await expect(dailyStatus(deps)).resolves.toBeUndefined();
  await expect(dailyStatus(deps)).resolves.toBeUndefined();
  expect([sent.length, sent[0].startsWith('🔴 Статус бота — 2026-10-06 09:00 · звіт не зібрано: ')]).toEqual([1, true]);
});

test('a database that fails on the first read says nothing outside the morning window', async () => {
  const db = emptyDb();
  db.close();
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, now: () => new Date('2026-10-06T13:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t) => { sent.push(t); } });
  expect(sent).toEqual([]);
});

const usersBlock = (text: string): string[] | undefined =>
  text.split('\n\n').find((b) => b.startsWith('Живі користувачі'))?.split('\n');

test('the users block lists extension, MCP and bug-report activity with grouped digits', async () => {
  const db = emptyDb();
  recordMatchUsage(db, { date: '2026-10-05', authed: true, beers: 12345, channel: 'extension' });
  recordMatchUsage(db, { date: '2026-10-05', authed: false, beers: 1000, channel: 'extension' });
  recordMatchUsage(db, { date: '2026-10-05', authed: true, beers: 700, channel: 'mcp' });
  recordMatchUsage(db, { date: '2026-10-05', authed: true, beers: 300, channel: 'mcp' });
  const id = insertReport(db, {
    telegramId: 101, chatId: 202, statusMessageId: 303, locale: 'uk', city: 'warszawa',
    source: 'bot', category: 'wrong_beer', text: 'Wrong beer shown', createdAt: '2026-10-06T04:30:00.000Z',
  });
  markDone(db, id, { verdict: 'not_a_bug', issueNumber: null, processedAt: '2026-10-06T04:40:00.000Z', related: null });
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, repo: 'ysilvestrov/warsaw-beer-bot', ...missingMonitor,
    now: () => new Date('2026-10-06T07:00:00Z'), notifyAdmin: async (t) => { sent.push(t); } });
  expect(usersBlock(sent[0])).toEqual([
    'Живі користувачі',
    '  • розширення /match (вчора): 2 запитів · 1 анонім. · 13 345 пив',
    '  • MCP /match (вчора): 2 запитів · 1 000 пив',
    '  • скарги за добу: оброблено 1 (нових 0, відкритих дублікатів 0, закритих дублікатів 0, не-баг 1), у черзі 0, потребують перевірки 0, збоїв 0',
  ]);
});

function seedInstallDay(db: ReturnType<typeof emptyDb>) {
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO extension_installs (install_id, token_hash, created_at, last_seen_date)
                VALUES (?, ?, '2026-10-05T08:00:00.000Z', '2026-10-05')`).run(id, `h-${id}`);
  }
  db.exec(`INSERT INTO install_usage_daily (date, install_id, shop, match_requests, match_misses, enrich_links, enrich_rejected) VALUES
    ('2026-10-05', 'a', 'a.pl', 4, 3, 1, 2),
    ('2026-10-05', 'a', 'b.pl', 1, 1, 0, 0),
    ('2026-10-05', 'b', 'a.pl', 2, 0, 0, 1)`);
  db.exec(`INSERT INTO install_registrations_daily (date, registrations, rejected) VALUES ('2026-10-05', 2345, 0)`);
}

test('the users block shows the two install lines with exact numbers (#923)', async () => {
  const db = emptyDb();
  seedInstallDay(db);
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, ...missingMonitor,
    now: () => new Date('2026-10-06T07:00:00Z'), notifyAdmin: async (t) => { sent.push(t); } });
  expect(usersBlock(sent[0])).toEqual([
    'Живі користувачі',
    '  • установки (вчора): 2 активних · 2 345 нових · 4 промахів · 1 лінків з enrich',
    '  • ліміти установок (вчора): 2 345/2 000 реєстрацій · 0 відмов · enrich: 2 установок уперлись у 200',
  ]);
});

test('a day with only cap refusals shows the limits line without the activity line (#923)', async () => {
  const db = emptyDb();
  db.exec(`INSERT INTO install_registrations_daily (date, registrations, rejected) VALUES ('2026-10-05', 0, 7)`);
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, ...missingMonitor,
    now: () => new Date('2026-10-06T07:00:00Z'), notifyAdmin: async (t) => { sent.push(t); } });
  expect(usersBlock(sent[0])).toEqual([
    'Живі користувачі',
    '  • ліміти установок (вчора): 0/2 000 реєстрацій · 7 відмов · enrich: 0 установок уперлись у 200',
  ]);
});

test('the daily run prunes install ledgers past 90 days and installs unseen for 180 (#923)', async () => {
  const db = emptyDb();
  db.exec(`INSERT INTO extension_installs (install_id, token_hash, created_at, last_seen_date) VALUES
    ('stale', 'h1', '2026-01-01T00:00:00.000Z', '2026-04-08'),
    ('live',  'h2', '2026-01-01T00:00:00.000Z', '2026-04-09')`);
  db.exec(`INSERT INTO install_usage_daily (date, install_id, shop) VALUES ('2026-07-07', 'live', 'old.pl'), ('2026-07-08', 'live', 'kept.pl')`);
  await dailyStatus({ db, log: silentLog, ...missingMonitor,
    now: () => new Date('2026-10-06T07:00:00Z'), notifyAdmin: async () => {} });
  // Warsaw 2026-10-06: minus 90 days is 2026-07-08, minus 180 is 2026-04-09.
  expect(db.prepare('SELECT install_id FROM extension_installs').all()).toEqual([{ install_id: 'live' }]);
  expect(db.prepare('SELECT shop FROM install_usage_daily').all()).toEqual([{ shop: 'kept.pl' }]);
});

test('no extension, MCP or report traffic leaves out the users section entirely', async () => {
  const db = emptyDb();
  const sent: string[] = [];
  await dailyStatus({ db, log: silentLog, repo: 'ysilvestrov/warsaw-beer-bot', ...missingMonitor,
    now: () => new Date('2026-10-06T07:00:00Z'), notifyAdmin: async (t) => { sent.push(t); } });
  expect([sent[0].includes('Живі користувачі'), usersBlock(sent[0])]).toEqual([false, undefined]);
});

test('two overlapping ticks with a broken report send one fallback, not two', async () => {
  const db = emptyDb();
  db.exec('DROP TABLE status_snapshots');
  const sent: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const deps = { db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t: string) => { sent.push(t); await gate; } };
  const both = Promise.all([dailyStatus(deps), dailyStatus(deps)]);
  release();
  await both;
  expect(sent.length).toBe(1);
});

test('a fallback whose send failed is retried by the next tick in the same process', async () => {
  const db = emptyDb();
  db.exec('DROP TABLE status_snapshots');
  const sent: string[] = [];
  let fail = true;
  const deps = { db, log: silentLog, now: () => new Date('2026-10-06T07:00:00Z'), ...missingMonitor,
    notifyAdmin: async (t: string) => { if (fail) { fail = false; throw new Error('synthetic transport unavailable'); } sent.push(t); } };
  await dailyStatus(deps);
  await dailyStatus(deps);
  expect(sent.length).toBe(1);
});

test('a failed fallback send from yesterday does not release today\'s claim', async () => {
  const db = emptyDb();
  // No job_state table: the DB can neither read nor keep any marker, so only the in-process claim dedupes.
  db.exec('DROP TABLE job_state');
  const sent: string[] = [];
  let failYesterday!: () => void;
  const yesterdayPending = new Promise<void>((_, reject) => { failYesterday = () => reject(new Error('synthetic late failure')); });
  let day = '2026-10-05T07:00:00Z';
  const deps = { db, log: silentLog, now: () => new Date(day), ...missingMonitor,
    notifyAdmin: async (t: string) => { if (t.includes('2026-10-05')) { await yesterdayPending; } sent.push(t); } };
  const yesterday = dailyStatus(deps);               // claims 2026-10-05, send hangs
  day = '2026-10-06T07:00:00Z';
  await dailyStatus(deps);                           // claims 2026-10-06, sends
  failYesterday();
  await yesterday;                                   // yesterday's send fails after today's claim
  await dailyStatus(deps);                           // must still see today as sent
  expect(sent.map((t) => t.startsWith('🔴 Статус бота — 2026-10-06 09:00 · звіт не зібрано: '))).toEqual([true]);
});

test('building the report prunes handler failures older than 90 days', () => {
  const db = emptyDb();
  // The report date is 2026-10-06; 90 days back is 2026-07-08.
  recordHandlerFailure(db, { at: '2026-07-07T23:59:59.999Z', source: '/old', error: 'e' });
  recordHandlerFailure(db, { at: '2026-07-08T00:00:00.000Z', source: '/kept', error: 'e' });
  buildDailyReport(db, new Date('2026-10-06T07:00:00.000Z'), '2026-10-06', missingMonitor);
  expect(db.prepare('SELECT source FROM handler_failures ORDER BY id').all()).toEqual([{ source: '/kept' }]);
});

test('an unreadable failures table is «нема даних» in the report, not a report that failed to build', () => {
  const db = emptyDb();
  db.exec('DROP TABLE handler_failures');
  const report = buildDailyReport(db, new Date('2026-10-06T07:00:00.000Z'), '2026-10-06', missingMonitor);
  expect(report.split('\n').filter((line) => line.includes('збої команд'))).toEqual([
    '  • нема даних: збої команд — таблицю збоїв не прочитано',
  ]);
});

describe('dailyStatusEnvDeps', () => {
  const base = { TELEGRAM_BOT_TOKEN: 'abc:1234567', DATABASE_PATH: '/tmp/bot.db', OSRM_BASE_URL: 'https://osrm.example', NOMINATIM_USER_AGENT: 'ua' };
  it('carries WBB_OPERATOR_UID as the monitor owner', () => {
    expect(dailyStatusEnvDeps(loadEnv({ ...base, WBB_OPERATOR_UID: '1001' }), null))
      .toEqual({ repo: 'ysilvestrov/warsaw-beer-bot', testDiagnosticsUid: 1001, festEyes: { mcp: false, server: false }, deployState: expect.any(Function) });
  });
  it('without it the owner is left to the reader (`id -u ysi`, as before)', () => {
    expect(dailyStatusEnvDeps(loadEnv(base), null)).toEqual({ repo: 'ysilvestrov/warsaw-beer-bot', testDiagnosticsUid: undefined, festEyes: { mcp: false, server: false }, deployState: expect.any(Function) });
  });
  it('reads the agents from GitHub only when a token is configured', () => {
    expect('agentActivity' in dailyStatusEnvDeps(loadEnv(base), null)).toBe(false);
    expect('factoryGithub' in dailyStatusEnvDeps(loadEnv(base), null)).toBe(false);
  });
  it('with a token, reads the configured repository with that token', async () => {
    const seen: [string, string | null][] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      seen.push([url, new Headers(init?.headers).get('authorization')]);
      return new Response('[]', { status: 200 });
    });
    try {
      const deps = dailyStatusEnvDeps(loadEnv({ ...base, GITHUB_TOKEN: 'ghp_x', GITHUB_REPO: 'someone/fork' }), null);
      expect(await deps.agentActivity!('2026-10-04T22:00:00.000Z', '2026-10-05T22:00:00.000Z')).toEqual({
        ok: true, value: { claude: { specs: 0, prs: 0, decisions: 0, closed: 0 }, agy: { specs: 0, prs: 0, decisions: 0, closed: 0 } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(seen).toEqual([
      ['https://api.github.com/repos/someone/fork/pulls?state=all&sort=created&direction=desc&per_page=100&page=1', 'Bearer ghp_x'],
      [`https://api.github.com/repos/someone/fork/issues/comments?since=${encodeURIComponent('2026-10-04T21:59:59.000Z')}&per_page=100&page=1`, 'Bearer ghp_x'],
    ]);
  });
  it('tells the status which fest eyes are configured (#885)', () => {
    expect(dailyStatusEnvDeps(loadEnv({ ...base, FEST_MCP_URL: 'https://mcp.example/mcp', UNTAPPD_SESSION_COOKIE: 'c' }), null).festEyes)
      .toEqual({ mcp: true, server: true });
  });
});

test('dailyStatus: testDiagnosticsUid reaches the monitor reader — disk is read and `id` never runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-daily-uid-'));
  const spy = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
    throw new Error('id must not run when the operator UID is configured');
  });
  syncBuiltinESMExports();
  try {
    chmodSync(dir, 0o755);
    const file = join(dir, 'summary.json');
    const now = new Date('2026-06-21T07:00:00Z');
    writeFileSync(file, JSON.stringify({
      version: 1, timestamp: now.getTime() / 1000 - 60, inodes_free: 2_000_000, bytes_available: 32_212_254_720,
      runs_inventory_available: true, pending_runs: 0,
    }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const db = emptyDb();
    await dailyStatus({
      db, log: silentLog, ...missingMonitor, testDiagnosticsPath: file, testDiagnosticsUid: process.getuid!(),
      notifyAdmin: async () => {}, now: () => now,
    });
    const [snap] = listStatusSnapshots(db, '2026-06-21', '2026-06-22');
    expect([snap.metrics.diskBytesAvailable, spy.mock.calls.length]).toEqual([32_212_254_720, 0]);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// spec 2026-12-12-agent-daily-metrics: the previous Warsaw day — 2026-10-05, UTC+2 then.
describe('dailyStatus: agents', () => {
  const now = () => new Date('2026-10-06T07:00:00Z');
  const counts = (prs: number, closed: number) => ({ specs: 0, prs, decisions: 0, closed });

  test('reads GitHub for the previous Warsaw day and shows a line per agent with the runs of that day', async () => {
    const db = emptyDb();
    recordAgentRun(db, 'claude', '2026-10-04T21:59:59.999Z'); // the day before: out
    recordAgentRun(db, 'claude', '2026-10-04T22:00:00.000Z');
    recordAgentRun(db, 'claude', '2026-10-05T07:00:00.000Z');
    recordAgentRun(db, 'claude', '2026-10-05T22:00:00.000Z'); // today: out
    recordAgentRun(db, 'agy', '2026-10-05T08:00:00.000Z');
    const asked: [string, string][] = [];
    const sent: string[] = [];
    await dailyStatus({
      db, log: silentLog, now, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); },
      agentActivity: async (from, to) => { asked.push([from, to]); return { ok: true, value: { claude: counts(1, 2), agy: counts(1, 0) } }; },
      factoryGithub: async () => ({
        openIssues: { ok: true, value: 72 }, waiting: { ok: true, value: [{ issue: 953, since: '2026-09-22T00:00:00.000Z' }] },
      }),
    });
    expect(asked).toEqual([['2026-10-04T22:00:00.000Z', '2026-10-05T22:00:00.000Z']]);
    const lines = sent[0].split('\n');
    expect(lines.slice(lines.indexOf('Агенти'), lines.indexOf('Агенти') + 3)).toEqual([
      'Агенти',
      '  • Claude: 0 специфікацій, 1 PR, 0 рішень, 2 issue closed (2 runs)',
      '  • AGY: 0 специфікацій, 1 PR, 0 рішень, 0 issue closed (1 run)',
    ]);
    expect(lines.filter((l) => l.includes('runs за добу') || l.startsWith('🟡 Агенти'))).toEqual([]);
    expect(lines.slice(lines.indexOf('Фабрика'), lines.indexOf('Фабрика') + 5)).toEqual([
      'Фабрика',
      '  • на кранах розпізнано: 0 з 0, сиріт 0',
      '  • відкритих сирітських issue: 72',
      '  • рядків issue злінковано: нема даних за добу, нема даних за 7 днів',
      '  • чекають тебе: 1, найдовше #953 — 14 днів',
    ]);
  });

  test('no run of tracked agents in the day and no GitHub reader: Агенти is yellow with all reasons', async () => {
    const db = emptyDb();
    const sent: string[] = [];
    await dailyStatus({ db, log: silentLog, now, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); } });
    const lines = sent[0].split('\n');
    expect(lines.slice(lines.indexOf('🟡 Агенти'), lines.indexOf('🟡 Агенти') + 4)).toEqual([
      '🟡 Агенти', '  • Claude: 0 runs за добу', '  • AGY: 0 runs за добу', '  • нема даних: GitHub — GitHub не налаштовано',
    ]);
  });

  test('a reader that throws is unread data, not a lost report', async () => {
    const db = emptyDb();
    recordAgentRun(db, 'claude', '2026-10-05T07:00:00.000Z');
    recordAgentRun(db, 'agy', '2026-10-05T08:00:00.000Z');
    const sent: string[] = [];
    await dailyStatus({
      db, log: silentLog, now, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); },
      agentActivity: async () => { throw new Error('socket hang up'); },
    });
    const lines = sent[0].split('\n');
    expect(lines.slice(lines.indexOf('🟡 Агенти'), lines.indexOf('🟡 Агенти') + 2)).toEqual([
      '🟡 Агенти', '  • нема даних: GitHub — socket hang up',
    ]);
    expect(lines).toContain('  • Claude: PR — нема даних (1 run)');
  });

  test('the deploy state is read beside the agents and lands in its own row', async () => {
    const db = emptyDb();
    const sent: string[] = [];
    await dailyStatus({
      db, log: silentLog, now, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); },
      deployState: async () => ({
        main: { ok: true, value: { state: 'red', since: { at: '2026-10-05T23:29:31Z', atLeast: false }, jobs: ['image'] } },
        lag: { ok: true, value: { kind: 'waiting', since: { at: '2026-10-05T23:35:59Z', atLeast: false } } },
        advisory: { ok: true, value: null },
      }),
    });
    const lines = sent[0].split('\n');
    expect(lines.slice(lines.indexOf('🔴 Деплой'), lines.indexOf('🔴 Деплой') + 3)).toEqual([
      '🔴 Деплой', '  • main червоний з 06.10 01:29 (image) — зміни для прода не їдуть з 06.10 01:35', '',
    ]);
  });

  test.each<[string, Pick<DailyStatusDeps, 'deployState'>, string]>([
    ['no reader', {}, 'не підключено'],
    ['a reader that throws', { deployState: async () => { throw new Error('socket hang up'); } }, 'socket hang up'],
  ])('%s: «Деплой» is no data, never green', async (_name, deps, reason) => {
    const sent: string[] = [];
    await dailyStatus({ db: emptyDb(), log: silentLog, now, ...missingMonitor, ...deps, notifyAdmin: async (m) => { sent.push(m); } });
    const lines = sent[0].split('\n');
    expect(lines.slice(lines.indexOf('🟡 Деплой'), lines.indexOf('🟡 Деплой') + 4)).toEqual([
      '🟡 Деплой', `  • нема даних: стан main — ${reason}`, `  • нема даних: відставання прода — ${reason}`, `  • нема даних: issue аудиту — ${reason}`,
    ]);
  });

  test('both calls in src/index.ts are given the commit the process runs', () => {
    const index = readFileSync(join(__dirname, '../index.ts'), 'utf8');
    expect([
      index.split('const deployedSha = deployedCommit(identity.releaseSha, __dirname);').length - 1,
      index.split('dailyStatus({ db, log, notifyAdmin, ...dailyStatusEnvDeps(env, deployedSha) })').length - 1,
      index.split('dailyStatus({').length - 1,
    ]).toEqual([1, 2, 2]);
  });

  test('an unreadable agent_runs table is «нема даних», not a lost report', () => {
    const db = emptyDb();
    db.exec('DROP TABLE agent_runs');
    const report = buildDailyReport(db, now(), '2026-10-06', missingMonitor);
    expect(report.split('\n').filter((l) => l.includes('прогони') || l.startsWith('  • Claude:'))).toEqual([
      '  • нема даних: прогони — таблицю прогонів не прочитано',
      '  • Claude: PR — нема даних (runs — нема даних)',
    ]);
  });

  test('two overlapping runs for the same morning send one report (the GitHub read is slow)', async () => {
    const db = emptyDb();
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const deps = {
      db, log: silentLog, now, ...missingMonitor, notifyAdmin: async (m: string) => { sent.push(m); },
      agentActivity: async () => { reads += 1; await gate; return { ok: true as const, value: { claude: counts(0, 0), agy: counts(0, 0) } }; },
    };
    const first = dailyStatus(deps);
    await dailyStatus(deps);
    release();
    await first;
    expect([reads, sent.length, getJobState(db, 'daily_status_last_sent')]).toEqual([1, 1, '2026-10-06']);
  });

  test('a run that failed to send releases the date: the next tick retries', async () => {
    const db = emptyDb();
    const attempts: string[] = [];
    const deps = {
      db, log: silentLog, now, ...missingMonitor,
      notifyAdmin: async (m: string) => { attempts.push(m); throw new Error('telegram down'); },
      agentActivity: async () => ({ ok: true as const, value: { claude: counts(0, 0), agy: counts(0, 0) } }),
    };
    await dailyStatus(deps);
    await dailyStatus(deps);
    expect(attempts.length).toBe(2);
  });

  test('the report reads the clock again after the GitHub wait (AI review): its stamp is the later time', async () => {
    const db = emptyDb();
    const clock = [new Date('2026-10-06T07:00:00Z'), new Date('2026-10-06T07:02:00Z')];
    const sent: string[] = [];
    await dailyStatus({
      db, log: silentLog, now: () => clock.shift()!, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); },
      agentActivity: async () => ({ ok: true, value: { claude: counts(0, 0), agy: counts(0, 0) } }),
    });
    expect([sent[0].split('\n')[0].includes('2026-10-06 09:02'), clock.length]).toEqual([true, 0]);
  });

  test('a clock that fails after the GitHub wait is a failed report: the fallback goes out (AI review)', async () => {
    const db = emptyDb();
    const clock = [() => new Date('2026-10-06T07:00:00Z'), (): Date => { throw new Error('clock gone'); }];
    const sent: string[] = [];
    await dailyStatus({
      db, log: silentLog, ...missingMonitor, notifyAdmin: async (m) => { sent.push(m); },
      now: () => clock.shift()!(),
      agentActivity: async () => ({ ok: true, value: { claude: counts(0, 0), agy: counts(0, 0) } }),
    });
    expect(sent).toEqual(['🔴 Статус бота — 2026-10-06 09:00 · звіт не зібрано: Error: clock gone']);
  });

  test('runs older than the snapshot retention are pruned by the report', () => {
    const db = emptyDb();
    recordAgentRun(db, 'claude', '2026-07-07T23:59:59.999Z');
    recordAgentRun(db, 'claude', '2026-07-08T00:00:00.000Z');
    buildDailyReport(db, now(), '2026-10-06', missingMonitor);
    expect(db.prepare('SELECT started_at FROM agent_runs').all()).toEqual([{ started_at: '2026-07-08T00:00:00.000Z' }]);
  });
});
