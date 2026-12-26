import pino from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LabelEvent } from '../domain/orphan-severity';
import { HttpStatusError } from '../domain/transient-error';
import type { GithubIssuesClient } from '../infra/github-issues';
import { openDb } from '../storage/db';
import { recordEnrichFailure, retireEnrichFailure, setEnrichFailureReview } from '../storage/enrich_failures';
import { getJobState, setJobState } from '../storage/job_state';
import { upsertMatch } from '../storage/match_links';
import { upsertPub } from '../storage/pubs';
import { migrate } from '../storage/schema';
import { seedBeer } from '../storage/seed-beer.testing';
import { SEVERITY_MEMORY_KEY } from '../storage/severity_memory';
import { createSnapshot, insertTaps } from '../storage/snapshots';
import { orphanSeverity, SEVERITY_LAST_RESULT_KEY, SEVERITY_LAST_RUN_KEY } from './orphan-severity';
import { TRIAGE_LAST_RUN_KEY } from './orphan-triage';

const log = pino({ level: 'silent' });
const OWNER = 'owner';
const ISSUE = 700;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 10:00 in Warsaw: the triage window is over. */
const START = Date.parse('2026-12-20T09:00:00.000Z');

let db: ReturnType<typeof openDb>;
let clock: number;

interface FakeIssue { labels: string[]; events: LabelEvent[] }

/** GitHub with labels, their events and a clock; `fail` breaks one operation. */
class FakeGithub {
  issues = new Map<number, FakeIssue>();
  fail: (op: string, issue: number) => boolean = () => false;
  error: (op: string) => Error = (op) => new Error(`boom: ${op}`);
  calls: string[] = [];
  private nextId = 1;

  put(issue: number, label: string, by: { actor?: string | null; app?: string | null } = {}): void {
    const it = this.issues.get(issue) ?? { labels: [], events: [] };
    this.issues.set(issue, it);
    it.labels.push(label);
    it.events.push({
      id: this.nextId, label, at: new Date(clock).toISOString().replace(/\.\d+Z/, 'Z'),
      actor: by.actor === undefined ? OWNER : by.actor, app: by.app ?? null,
    });
    this.nextId += 1;
  }

  take(issue: number, label: string): void {
    const it = this.issues.get(issue)!;
    it.labels = it.labels.filter((l) => l !== label);
  }

  labels = (issue: number): string[] => [...this.issues.get(issue)!.labels].sort();

  private step(op: string, issue: number): void {
    this.calls.push(`${op} ${issue}`);
    if (this.fail(op, issue)) throw this.error(op);
  }

  get client(): GithubIssuesClient {
    const no = async (): Promise<never> => { throw new Error('unexpected call'); };
    return {
      listOpenIssues: async () => [...this.issues].map(([number, i]) => ({
        number, title: 't', body: '', labels: [...i.labels], createdAt: '2026-01-01T00:00:00Z',
      })),
      addLabel: async (issue, label) => { this.step('add', issue); this.put(issue, label); },
      removeLabel: async (issue, label) => { this.step('remove', issue); this.take(issue, label); },
      listLabelEvents: async (issue) => { this.step('events', issue); return [...this.issues.get(issue)!.events]; },
      createIssue: no, commentOnIssue: no, setIssueBody: no,
    };
  }
}

let github: FakeGithub;

const run = (): Promise<void> => orphanSeverity({ db, log, github: github.client, owner: OWNER, now: () => new Date(clock) });
const nextDay = async (): Promise<void> => { clock += DAY; await run(); };
const result = (): unknown => JSON.parse(getJobState(db, SEVERITY_LAST_RESULT_KEY)!);

/** An orphan of the issue; with a `shop` row, looked up at `at`, it is on sale. */
function orphan(name: string, issue = ISSUE, shop = '', at = START): number {
  const id = seedBeer(db, {
    untappd_id: null, name, brewery: 'B', style: null, abv: null, rating_global: null,
    normalized_name: name.toLowerCase(), normalized_brewery: 'b',
  });
  recordEnrichFailure(db, {
    beer_id: id, brewery: 'B', name, search_url: '', source_url: shop,
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: new Date(at).toISOString(),
  });
  expect(setEnrichFailureReview(db, id, 'matcher_bug', 'n', new Date(START).toISOString(), issue)).toBe('written');
  upsertMatch(db, 'B', name, id, 1);
  return id;
}

/** A new snapshot of the one pub, with exactly these beers. */
function pour(names: string[]): void {
  const pub = upsertPub(db, { slug: 'p', name: 'P', address: null, city: 'warszawa', lat: null, lon: null });
  insertTaps(db, createSnapshot(db, pub, new Date(clock).toISOString()), names.map((beer_ref, i) => ({
    tap_number: i + 1, beer_ref, brewery_ref: 'B', abv: null, ibu: null, style: null, u_rating: null,
  })));
}

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  clock = START;
  github = new FakeGithub();
  github.issues.set(ISSUE, { labels: [], events: [] });
});

describe('the severity an issue gets', () => {
  it('is Severity-3 for a beer on tap', async () => {
    orphan('Live');
    pour(['Live']);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3']);
    expect(result()).toEqual({ date: '2026-12-20', changed: 1, owners: 0, error: null });
  });

  it('is Severity-4 without live beer', async () => {
    orphan('Dead');
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('is Severity-4 when the pub was last scraped more than three days ago', async () => {
    orphan('Stale');
    pour(['Stale']);
    clock += 3 * DAY + MINUTE;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it.each([[14 * DAY, 'Severity-3'], [14 * DAY + MINUTE, 'Severity-4']])(
    'for a shop row looked up %d ms ago is %s', async (age, expected) => {
      orphan('Shop', ISSUE, 'https://shop', START - age);
      await run();
      expect(github.labels(ISSUE)).toEqual([expected]);
    });

  it('counts neither retired nor linked rows', async () => {
    const retired = orphan('Retired', ISSUE);
    const linked = orphan('Linked', ISSUE);
    orphan('Waiting', ISSUE);
    pour(['Retired', 'Linked']);
    retireEnrichFailure(db, retired, 'gone', new Date(START).toISOString());
    db.prepare('UPDATE beers SET untappd_id = 5 WHERE id = ?').run(linked);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('is not touched without rows', async () => {
    await run();
    expect(github.calls).toEqual([]);
    expect(getJobState(db, SEVERITY_LAST_RUN_KEY)).toBe('2026-12-20');
  });

  it.each(['Severity-1', 'Severity-2'])('is not touched on an issue with %s', async (label) => {
    orphan('Dead');
    github.put(ISSUE, label);
    await run();
    expect(github.calls).toEqual([]);
  });

  it('is not touched when it already is the wanted one', async () => {
    orphan('Dead');
    github.put(ISSUE, 'Severity-4');
    await run();
    expect(github.calls).toEqual([]);
  });
});

describe('whose label it is', () => {
  beforeEach(() => { orphan('Beer'); });

  it('a label from before the start is replaced', async () => {
    github.put(ISSUE, 'Severity-3');
    clock += MINUTE;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it.each([
    [{ actor: OWNER, app: 'claude' }], [{ actor: 'wbb-triage-fixer[bot]' }], [{ actor: 'someone' }],
  ])('a label of %j is replaced', async (by) => {
    await run();
    clock += MINUTE;
    github.take(ISSUE, 'Severity-4');
    github.put(ISSUE, 'Severity-3', by);
    await nextDay();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('the bot moves its own label with the taps', async () => {
    await run();
    clock += DAY;
    pour(['Beer']);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3']);
    clock += DAY;
    pour([]);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('the owner\'s label stays while the beer comes and goes', async () => {
    await run();
    clock += 5 * MINUTE;
    github.take(ISSUE, 'Severity-4');
    github.put(ISSUE, 'Severity-3');
    clock += DAY;
    pour(['Beer']);
    await run();
    clock += DAY;
    pour([]);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3']);
    expect(result()).toEqual({ date: '2026-12-22', changed: 0, owners: 1, error: null });
  });

  it('the owner putting back the bot\'s own value makes it theirs', async () => {
    pour(['Beer']);
    await run();
    clock += 5 * MINUTE;
    github.take(ISSUE, 'Severity-3');
    github.put(ISSUE, 'Severity-4');
    clock += 5 * MINUTE;
    github.take(ISSUE, 'Severity-4');
    github.put(ISSUE, 'Severity-3');
    clock += DAY;
    pour([]);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3']);
  });

  it('the owner\'s label next to the bot\'s keeps both', async () => {
    pour(['Beer']);
    await run();
    clock += 5 * MINUTE;
    github.put(ISSUE, 'Severity-4');
    await nextDay();
    expect(github.labels(ISSUE)).toEqual(['Severity-3', 'Severity-4']);
  });

  it('the same label put again by the owner within a minute is theirs', async () => {
    await run();
    clock += MINUTE;
    github.take(ISSUE, 'Severity-4');
    github.put(ISSUE, 'Severity-4');
    clock += DAY;
    pour(['Beer']);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('a label the owner takes off comes back as the bot\'s', async () => {
    await run();
    clock += 5 * MINUTE;
    github.take(ISSUE, 'Severity-4');
    github.put(ISSUE, 'Severity-3');
    await nextDay();
    github.take(ISSUE, 'Severity-3');
    await nextDay();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });
});

it('a label the owner put and took off seconds before the bot put its own is not taken for the bot\'s', async () => {
  orphan('Beer');
  pour(['Beer']);
  github.put(ISSUE, 'Severity-3');
  github.take(ISSUE, 'Severity-3');
  clock += 3_000;
  await run();
  clock += DAY;
  pour([]);
  await run();
  expect(github.labels(ISSUE)).toEqual(['Severity-4']);
});

it('a label the owner put in the second the memory began is the owner\'s', async () => {
  orphan('Beer');
  pour(['Beer']);
  clock += 500;
  github.fail = (op) => op === 'events';
  github.put(ISSUE, 'Severity-4', { app: 'claude' });
  await run(); // begins the memory, changes nothing
  github.fail = () => false;
  github.take(ISSUE, 'Severity-4');
  clock += 300;
  github.put(ISSUE, 'Severity-4');
  await run();
  expect(github.labels(ISSUE)).toEqual(['Severity-4']);
});

describe('a run that broke off', () => {
  beforeEach(async () => {
    orphan('Beer');
    pour(['Beer']);
    await run();
    clock += DAY;
    pour([]);
  });

  it.each(['add', 'events', 'remove'])('at %s ends with one label the bot still owns', async (op) => {
    let left = 1;
    github.fail = (o) => o === op && left-- > 0;
    await run();
    expect(result()).toEqual({ date: '2026-12-21', changed: 0, owners: 0, error: `boom: ${op}` });
    expect(getJobState(db, SEVERITY_LAST_RUN_KEY)).toBe('2026-12-20');

    clock += 60 * MINUTE;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
    clock += DAY;
    pour(['Beer']);
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3']);
  });

  it('between adding the label and reading its event does not make it the owner\'s', async () => {
    let reads = 0;
    github.fail = (o) => o === 'events' && ++reads === 2;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-3', 'Severity-4']);
    clock += 60 * MINUTE;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it.each([[403, ['Severity-3', 'Severity-4']], [502, ['Severity-3']]])('after a %i on adding, the owner\'s own label a minute later ends as %j', async (status, labels) => {
    let left = 1;
    github.error = (op) => new HttpStatusError(`boom: ${op}`, status);
    github.fail = (o) => o === 'add' && left-- > 0;
    await run();
    clock += MINUTE;
    github.put(ISSUE, 'Severity-4');
    clock += DAY;
    pour(['Beer']);
    await run();
    expect(github.labels(ISSUE)).toEqual(labels);
  });

  it('ten failed removals in a row lose nothing', async () => {
    let left = 10;
    github.fail = (o) => o === 'remove' && left-- > 0;
    for (let i = 0; i < 11; i += 1) { await run(); clock += 60 * MINUTE; }
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
    expect(github.calls.filter((c) => c.startsWith('add'))).toEqual([`add ${ISSUE}`, `add ${ISSUE}`]);
  });
});

describe('when it runs', () => {
  it('an hour before nine it waits for triage, and goes once triage closed its day', async () => {
    orphan('Dead');
    clock = Date.parse('2026-12-20T07:00:00.000Z');
    await run();
    expect(github.calls).toEqual([]);
    setJobState(db, TRIAGE_LAST_RUN_KEY, '2026-12-20');
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('from ten to nine it no longer waits', async () => {
    orphan('Dead');
    clock = Date.parse('2026-12-20T07:49:59.999Z');
    await run();
    expect(github.calls).toEqual([]);
    clock += 1;
    await run();
    expect(github.labels(ISSUE)).toEqual(['Severity-4']);
  });

  it('runs once a day', async () => {
    orphan('Dead');
    await run();
    github.take(ISSUE, 'Severity-4');
    clock += 60 * MINUTE;
    await run();
    expect(github.labels(ISSUE)).toEqual([]);
  });

  it('a failure on the third issue keeps the first two and the day open; the count goes on', async () => {
    [701, 702, 703].forEach((n) => {
      github.issues.set(n, { labels: [], events: [] });
      orphan(`Beer of ${['one', 'two', 'three'][n - 701]}`, n);
    });
    github.fail = (op, issue) => op === 'add' && issue === 703;
    await run();
    expect([701, 702, 703].map((n) => github.labels(n))).toEqual([['Severity-4'], ['Severity-4'], []]);
    expect(getJobState(db, SEVERITY_LAST_RUN_KEY)).toBeNull();
    github.fail = () => false;
    clock += 60 * MINUTE;
    await run();
    expect(github.labels(703)).toEqual(['Severity-4']);
    expect(result()).toEqual({ date: '2026-12-20', changed: 3, owners: 0, error: null });
  });

  it.each(['{', '{"startedAt":"2026-12-01T00:00:00.000Z"}'])('unreadable memory %s stops the day and says so', async (raw) => {
    orphan('Dead');
    setJobState(db, SEVERITY_MEMORY_KEY, raw);
    await run();
    expect(github.calls).toEqual([]);
    expect(getJobState(db, SEVERITY_MEMORY_KEY)).toBe(raw);
    expect(result()).toEqual({
      date: '2026-12-20', changed: 0, owners: 0,
      error: 'job_state orphan_severity не читається; видалити ключ — усі severity знову вважатимуться нічиїми, твої теж',
    });
  });

  it('does nothing without a GitHub token', async () => {
    orphan('Dead');
    await orphanSeverity({ db, log, github: null, owner: OWNER, now: () => new Date(clock) });
    expect(getJobState(db, SEVERITY_LAST_RESULT_KEY)).toBeNull();
  });
});
