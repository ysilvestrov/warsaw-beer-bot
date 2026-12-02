import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSearchBudget } from './search-budget';

const freshDir = () => mkdtempSync(join(tmpdir(), 'wbb-budget-'));
const fileOf = (dir: string) => readFileSync(join(dir, 'search-budget.json'), 'utf8');
const at = (iso: string) => new Date(iso);
// No reserve: the carried-over rules about days, files and corruption, on the search class.
const plain = (daily: number) => ({ daily, adjudicateReserve: 0 });

test('the first call writes the day and one used slot of its class', () => {
  const dir = freshDir();
  const consumed = createSearchBudget(dir, plain(5)).tryConsume('search', at('2026-12-02T10:00:00Z'));
  expect({ consumed, file: JSON.parse(fileOf(dir)) })
    .toEqual({ consumed: true, file: { day: '2026-12-02', used: { search: 1, adjudicate: 0 } } });
});

test('the state directory it creates and the budget file are owner-only', () => {
  const dir = join(freshDir(), 'state');
  createSearchBudget(dir, plain(5)).tryConsume('search', at('2026-12-02T10:00:00Z'));
  expect({ dir: statSync(dir).mode & 0o777, file: statSync(join(dir, 'search-budget.json')).mode & 0o777 })
    .toEqual({ dir: 0o700, file: 0o600 });
});

test('one search and one adjudicate leave exactly both counts in the file', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, { daily: 10, adjudicateReserve: 3 });
  const now = at('2026-12-02T10:00:00Z');
  budget.tryConsume('search', now);
  budget.tryConsume('adjudicate', now);
  expect(fileOf(dir)).toBe('{"day":"2026-12-02","used":{"search":1,"adjudicate":1}}');
});

test('a limit of 2 admits two calls and refuses the third without writing', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, plain(2));
  const now = at('2026-12-02T10:00:00Z');
  const answers = [budget.tryConsume('search', now), budget.tryConsume('search', now), budget.tryConsume('search', now)];
  expect({ answers, file: JSON.parse(fileOf(dir)), remaining: budget.remaining(now) }).toEqual({
    answers: [true, true, false],
    file: { day: '2026-12-02', used: { search: 2, adjudicate: 0 } },
    remaining: { search: 0, adjudicate: 0 },
  });
});

describe('the reserve for adjudicate (daily 10, reserve 3)', () => {
  const limits = { daily: 10, adjudicateReserve: 3 };
  const now = at('2026-12-02T10:00:00Z');
  const times = (n: number, f: () => boolean) => Array.from({ length: n }, f);

  test('a fresh day: search may take 7, adjudicate 10', () => {
    expect(createSearchBudget(freshDir(), limits).remaining(now)).toEqual({ search: 7, adjudicate: 10 });
  });

  test('search gets exactly 7 slots, the eighth is refused, and adjudicate still gets 3', () => {
    const budget = createSearchBudget(freshDir(), limits);
    const search = times(8, () => budget.tryConsume('search', now));
    const afterSearch = budget.remaining(now);
    const adjudicate = times(4, () => budget.tryConsume('adjudicate', now));
    expect({ search, afterSearch, adjudicate, end: budget.remaining(now) }).toEqual({
      search: [true, true, true, true, true, true, true, false],
      afterSearch: { search: 0, adjudicate: 3 },
      adjudicate: [true, true, true, false],
      end: { search: 0, adjudicate: 0 },
    });
  });

  test('adjudicate may take all 10 when search took nothing', () => {
    const budget = createSearchBudget(freshDir(), limits);
    const adjudicate = times(11, () => budget.tryConsume('adjudicate', now));
    expect({ adjudicate, end: budget.remaining(now) }).toEqual({
      adjudicate: [true, true, true, true, true, true, true, true, true, true, false],
      end: { search: 0, adjudicate: 0 },
    });
  });

  test('search is refused once the day is spent, though its own quota is not', () => {
    const budget = createSearchBudget(freshDir(), limits);
    times(8, () => budget.tryConsume('adjudicate', now));
    const afterEight = budget.remaining(now);
    const search = times(3, () => budget.tryConsume('search', now));
    expect({ afterEight, search, end: budget.remaining(now), room: budget.hasRoom('search', now) }).toEqual({
      afterEight: { search: 2, adjudicate: 2 },
      search: [true, true, false],
      end: { search: 0, adjudicate: 0 },
      room: false,
    });
  });
});

test('a new day starts from zero', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, plain(2));
  budget.tryConsume('search', at('2026-12-02T10:00:00Z'));
  budget.tryConsume('adjudicate', at('2026-12-02T10:00:01Z'));
  const next = at('2026-12-03T10:00:00Z');
  expect({ before: budget.remaining(next), consumed: budget.tryConsume('search', next), file: JSON.parse(fileOf(dir)) })
    .toEqual({ before: { search: 2, adjudicate: 2 }, consumed: true, file: { day: '2026-12-03', used: { search: 1, adjudicate: 0 } } });
});

test('the day turns over at midnight UTC, not a second earlier', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, plain(1));
  const last = budget.tryConsume('search', at('2026-12-02T23:59:59Z'));
  const sameDay = budget.tryConsume('search', at('2026-12-02T23:59:59.999Z'));
  const nextDay = budget.tryConsume('search', at('2026-12-03T00:00:00Z'));
  expect([last, sameDay, nextDay]).toEqual([true, false, true]);
});

test('a new instance on the same directory sees what both classes spent (restart)', () => {
  const dir = freshDir();
  const limits = { daily: 4, adjudicateReserve: 1 };
  const now = at('2026-12-02T10:00:00Z');
  createSearchBudget(dir, limits).tryConsume('search', now);
  createSearchBudget(dir, limits).tryConsume('adjudicate', now);
  createSearchBudget(dir, limits).tryConsume('adjudicate', now);
  const after = createSearchBudget(dir, limits);
  expect({ remaining: after.remaining(now), file: JSON.parse(fileOf(dir)) }).toEqual({
    remaining: { search: 1, adjudicate: 1 },
    file: { day: '2026-12-02', used: { search: 1, adjudicate: 2 } },
  });
});

test('a missing state directory is created on the first write', () => {
  const dir = join(freshDir(), 'state');
  const consumed = createSearchBudget(dir, plain(1)).tryConsume('adjudicate', at('2026-12-02T10:00:00Z'));
  expect({ consumed, file: JSON.parse(fileOf(dir)) })
    .toEqual({ consumed: true, file: { day: '2026-12-02', used: { search: 0, adjudicate: 1 } } });
});

test('no temp file is left in the directory after a consume', () => {
  const dir = freshDir();
  createSearchBudget(dir, plain(3)).tryConsume('search', at('2026-12-02T10:00:00Z'));
  expect(readdirSync(dir)).toEqual(['search-budget.json']);
});

describe('a corrupted file means the budget is spent for the day it was written', () => {
  // The file's mtime places the corruption on a day; set it to the test's own clock.
  const corrupt = (content: string, mtime: Date) => {
    const dir = freshDir();
    const path = join(dir, 'search-budget.json');
    writeFileSync(path, content);
    utimesSync(path, mtime, mtime);
    return dir;
  };
  const ok = (search: unknown, adjudicate: unknown) => JSON.stringify({ day: '2026-12-02', used: { search, adjudicate } });

  test.each([
    ['not JSON', '{"day":"2026-12-02",'],
    ['a JSON array', '[1,2]'],
    ['the old shape (used is a number)', '{"day":"2026-12-02","used":1}'],
    ['used without the adjudicate count', '{"day":"2026-12-02","used":{"search":1}}'],
    ['a count that is a string', ok('1', 0)],
    ['a negative count', ok(0, -1)],
    ['a fractional count', ok(1.5, 0)],
    ['day is not a date', '{"day":"yesterday","used":{"search":0,"adjudicate":0}}'],
    ['an extra key', '{"day":"2026-12-02","used":{"search":0,"adjudicate":0},"limit":999}'],
    ['an extra class in used', '{"day":"2026-12-02","used":{"search":0,"adjudicate":0,"other":0}}'],
  ])('%s: both classes refused, nothing remains, the file is left as it was', (_label, content) => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = corrupt(content, now);
    const budget = createSearchBudget(dir, plain(7));
    expect({
      search: budget.tryConsume('search', now), adjudicate: budget.tryConsume('adjudicate', now),
      remaining: budget.remaining(now), file: fileOf(dir),
    }).toEqual({ search: false, adjudicate: false, remaining: { search: 0, adjudicate: 0 }, file: content });
  });

  test('an unreadable state file (a directory in its place) is refused, not unlimited', () => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = freshDir();
    mkdirSync(join(dir, 'search-budget.json'));
    utimesSync(join(dir, 'search-budget.json'), now, now);
    const budget = createSearchBudget(dir, plain(7));
    expect({ consumed: budget.tryConsume('adjudicate', now), remaining: budget.remaining(now) })
      .toEqual({ consumed: false, remaining: { search: 0, adjudicate: 0 } });
  });

  test('the old shape reports itself as corrupt, once per refused read', () => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = corrupt('{"day":"2026-12-02","used":1}', now);
    const seen: string[] = [];
    const budget = createSearchBudget(dir, plain(7), (reason) => seen.push(reason));
    budget.tryConsume('search', now);
    budget.remaining(now);
    expect(seen).toEqual(['corrupt', 'corrupt']);
  });

  test('a corrupted file whose mtime day is later than today (the clock stepped back) is refused, not reset', () => {
    const dir = corrupt('garbage', at('2026-12-03T00:00:01Z'));
    const now = at('2026-12-02T23:59:59Z');
    const budget = createSearchBudget(dir, plain(7));
    expect({ consumed: budget.tryConsume('search', now), remaining: budget.remaining(now), file: fileOf(dir) })
      .toEqual({ consumed: false, remaining: { search: 0, adjudicate: 0 }, file: 'garbage' });
  });

  test('a corrupted file from an earlier day is overwritten by the next consume', () => {
    const dir = corrupt('garbage', at('2026-12-01T23:59:59Z'));
    const consumed = createSearchBudget(dir, plain(7)).tryConsume('search', at('2026-12-02T00:00:00Z'));
    expect({ consumed, file: JSON.parse(fileOf(dir)) })
      .toEqual({ consumed: true, file: { day: '2026-12-02', used: { search: 1, adjudicate: 0 } } });
  });
});

test('a file dated after today (the clock stepped back over midnight) reads as spent and is not rewritten', () => {
  const dir = freshDir();
  const text = JSON.stringify({ day: '2026-12-03', used: { search: 1, adjudicate: 0 } });
  writeFileSync(join(dir, 'search-budget.json'), text);
  const budget = createSearchBudget(dir, plain(5));
  const now = at('2026-12-02T23:59:59Z');
  expect({
    search: budget.tryConsume('search', now), adjudicate: budget.tryConsume('adjudicate', now),
    remaining: budget.remaining(now), file: fileOf(dir),
  }).toEqual({ search: false, adjudicate: false, remaining: { search: 0, adjudicate: 0 }, file: text });
});

test('a file dated after today reports itself as future-dated once per read', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'search-budget.json'), JSON.stringify({ day: '2026-12-03', used: { search: 1, adjudicate: 0 } }));
  const seen: string[] = [];
  const budget = createSearchBudget(dir, plain(5), (reason) => seen.push(reason));
  const now = at('2026-12-02T23:59:59Z');
  budget.tryConsume('search', now);
  budget.remaining(now);
  expect(seen).toEqual(['future-dated', 'future-dated']);
});

test('a file dated the day before today starts today from zero', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'search-budget.json'), JSON.stringify({ day: '2026-12-01', used: { search: 2, adjudicate: 3 } }));
  const budget = createSearchBudget(dir, plain(5));
  const now = at('2026-12-02T00:00:00Z');
  expect({ remaining: budget.remaining(now), consumed: budget.tryConsume('adjudicate', now), file: JSON.parse(fileOf(dir)) })
    .toEqual({ remaining: { search: 5, adjudicate: 5 }, consumed: true, file: { day: '2026-12-02', used: { search: 0, adjudicate: 1 } } });
});

test('hasRoom answers per class whether a slot is left and takes none', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, { daily: 2, adjudicateReserve: 1 });
  const now = at('2026-12-02T10:00:00Z');
  const empty = { search: budget.hasRoom('search', now), adjudicate: budget.hasRoom('adjudicate', now), remaining: budget.remaining(now) };
  budget.tryConsume('search', now);
  const text = fileOf(dir);
  const afterOne = { search: budget.hasRoom('search', now), adjudicate: budget.hasRoom('adjudicate', now) };
  expect({ empty, afterOne, file: fileOf(dir) }).toEqual({
    empty: { search: true, adjudicate: true, remaining: { search: 1, adjudicate: 2 } },
    afterOne: { search: false, adjudicate: true },
    file: text,
  });
});
