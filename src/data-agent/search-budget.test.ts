import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSearchBudget } from './search-budget';

const freshDir = () => mkdtempSync(join(tmpdir(), 'wbb-budget-'));
const fileOf = (dir: string) => readFileSync(join(dir, 'search-budget.json'), 'utf8');
const at = (iso: string) => new Date(iso);

test('the first call writes the day and one used slot', () => {
  const dir = freshDir();
  const consumed = createSearchBudget(dir, 5).tryConsume(at('2026-12-02T10:00:00Z'));
  expect({ consumed, file: JSON.parse(fileOf(dir)) }).toEqual({ consumed: true, file: { day: '2026-12-02', used: 1 } });
});

test('a limit of 2 admits two calls and refuses the third without writing', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, 2);
  const now = at('2026-12-02T10:00:00Z');
  const answers = [budget.tryConsume(now), budget.tryConsume(now), budget.tryConsume(now)];
  expect({ answers, file: JSON.parse(fileOf(dir)), used: budget.used(now) })
    .toEqual({ answers: [true, true, false], file: { day: '2026-12-02', used: 2 }, used: 2 });
});

test('a new day starts from zero', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, 2);
  budget.tryConsume(at('2026-12-02T10:00:00Z'));
  budget.tryConsume(at('2026-12-02T10:00:01Z'));
  const next = at('2026-12-03T10:00:00Z');
  expect({ before: budget.used(next), consumed: budget.tryConsume(next), file: JSON.parse(fileOf(dir)) })
    .toEqual({ before: 0, consumed: true, file: { day: '2026-12-03', used: 1 } });
});

test('the day turns over at midnight UTC, not a second earlier', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, 1);
  const last = budget.tryConsume(at('2026-12-02T23:59:59Z'));
  const sameDay = budget.tryConsume(at('2026-12-02T23:59:59.999Z'));
  const nextDay = budget.tryConsume(at('2026-12-03T00:00:00Z'));
  expect([last, sameDay, nextDay]).toEqual([true, false, true]);
});

test('a new instance on the same directory sees what was spent (restart)', () => {
  const dir = freshDir();
  const now = at('2026-12-02T10:00:00Z');
  createSearchBudget(dir, 2).tryConsume(now);
  createSearchBudget(dir, 2).tryConsume(now);
  const after = createSearchBudget(dir, 2);
  expect({ used: after.used(now), consumed: after.tryConsume(now) }).toEqual({ used: 2, consumed: false });
});

test('a missing state directory is created on the first write', () => {
  const dir = join(freshDir(), 'state');
  const consumed = createSearchBudget(dir, 1).tryConsume(at('2026-12-02T10:00:00Z'));
  expect({ consumed, file: JSON.parse(fileOf(dir)) }).toEqual({ consumed: true, file: { day: '2026-12-02', used: 1 } });
});

test('no temp file is left in the directory after a consume', () => {
  const dir = freshDir();
  createSearchBudget(dir, 3).tryConsume(at('2026-12-02T10:00:00Z'));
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

  test.each([
    ['not JSON', '{"day":"2026-12-02",'],
    ['a JSON array', '[1,2]'],
    ['used is a string', '{"day":"2026-12-02","used":"1"}'],
    ['used is negative', '{"day":"2026-12-02","used":-1}'],
    ['used is fractional', '{"day":"2026-12-02","used":1.5}'],
    ['day is not a date', '{"day":"yesterday","used":0}'],
    ['an extra key', '{"day":"2026-12-02","used":0,"limit":999}'],
  ])('%s: refused, used reads as the limit, the file is left as it was', (_label, content) => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = corrupt(content, now);
    const budget = createSearchBudget(dir, 7);
    expect({ consumed: budget.tryConsume(now), used: budget.used(now), file: fileOf(dir) })
      .toEqual({ consumed: false, used: 7, file: content });
  });

  test('an unreadable state file (a directory in its place) is refused, not unlimited', () => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = freshDir();
    mkdirSync(join(dir, 'search-budget.json'));
    utimesSync(join(dir, 'search-budget.json'), now, now);
    const budget = createSearchBudget(dir, 7);
    expect({ consumed: budget.tryConsume(now), used: budget.used(now) }).toEqual({ consumed: false, used: 7 });
  });

  test('the corruption reports itself once per refused read', () => {
    const now = at('2026-12-02T10:00:00Z');
    const dir = corrupt('garbage', now);
    const seen: string[] = [];
    const budget = createSearchBudget(dir, 7, (reason) => seen.push(reason));
    budget.tryConsume(now);
    budget.used(now);
    expect(seen).toEqual(['corrupt', 'corrupt']);
  });

  test('a corrupted file whose mtime day is later than today (the clock stepped back) is refused, not reset', () => {
    const dir = corrupt('garbage', at('2026-12-03T00:00:01Z'));
    const now = at('2026-12-02T23:59:59Z');
    const budget = createSearchBudget(dir, 7);
    expect({ consumed: budget.tryConsume(now), used: budget.used(now), file: fileOf(dir) })
      .toEqual({ consumed: false, used: 7, file: 'garbage' });
  });

  test('a corrupted file from an earlier day is overwritten by the next consume', () => {
    const dir = corrupt('garbage', at('2026-12-01T23:59:59Z'));
    const consumed = createSearchBudget(dir, 7).tryConsume(at('2026-12-02T00:00:00Z'));
    expect({ consumed, file: JSON.parse(fileOf(dir)) }).toEqual({ consumed: true, file: { day: '2026-12-02', used: 1 } });
  });
});

test('a file dated after today (the clock stepped back over midnight) reads as spent and is not rewritten', () => {
  const dir = freshDir();
  const text = JSON.stringify({ day: '2026-12-03', used: 1 });
  writeFileSync(join(dir, 'search-budget.json'), text);
  const budget = createSearchBudget(dir, 5);
  const now = at('2026-12-02T23:59:59Z');
  expect({ consumed: budget.tryConsume(now), used: budget.used(now), file: fileOf(dir) })
    .toEqual({ consumed: false, used: 5, file: text });
});

test('a file dated after today reports itself as future-dated once per read', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'search-budget.json'), JSON.stringify({ day: '2026-12-03', used: 1 }));
  const seen: string[] = [];
  const budget = createSearchBudget(dir, 5, (reason) => seen.push(reason));
  const now = at('2026-12-02T23:59:59Z');
  budget.tryConsume(now);
  budget.used(now);
  expect(seen).toEqual(['future-dated', 'future-dated']);
});

test('a file dated the day before today starts today from zero', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'search-budget.json'), JSON.stringify({ day: '2026-12-01', used: 5 }));
  const budget = createSearchBudget(dir, 5);
  const now = at('2026-12-02T00:00:00Z');
  expect({ used: budget.used(now), consumed: budget.tryConsume(now), file: JSON.parse(fileOf(dir)) })
    .toEqual({ used: 0, consumed: true, file: { day: '2026-12-02', used: 1 } });
});

test('hasRoom answers whether a slot is left and takes none', () => {
  const dir = freshDir();
  const budget = createSearchBudget(dir, 1);
  const now = at('2026-12-02T10:00:00Z');
  const empty = { room: budget.hasRoom(now), used: budget.used(now) };
  budget.tryConsume(now);
  const text = fileOf(dir);
  const full = budget.hasRoom(now);
  expect({ empty, full, file: fileOf(dir) }).toEqual({ empty: { room: true, used: 0 }, full: false, file: text });
});
