import { renderStatusReport, TELEGRAM_LIMIT, type StatusReport } from './render';

const allGreen: StatusReport = {
  stamp: '2026-10-06 09:00', overall: 'green',
  subsystems: [
    { subsystem: 'taps', colour: 'green', reasons: [] },
    { subsystem: 'untappd', colour: 'green', reasons: [] },
    { subsystem: 'infra', colour: 'green', reasons: [] },
  ],
  footers: [], events: [], agents: [], factory: [], users: [], trends: [],
};

test('an all-green day with nothing else is the header and the light row only', () => {
  expect(renderStatusReport(allGreen)).toBe('🟢 Статус бота — 2026-10-06 09:00 · все гаразд\n\n🟢 Крани  🟢 Untappd  🟢 Інфраструктура');
});

const fullDay: StatusReport = {
  stamp: '2026-10-06 09:00', overall: 'red',
  subsystems: [
    { subsystem: 'taps', colour: 'green', reasons: [] },
    { subsystem: 'untappd', colour: 'red', reasons: ['канарка пошуку порожня на останньому запуску (05:30)'] },
    { subsystem: 'orphans', colour: 'yellow', reasons: ['тріаж сиріт сьогодні не відпрацював', 'спростованих retire: 2 → 5'] },
    { subsystem: 'agents', colour: 'yellow', reasons: ['Claude: 0 runs за добу'] },
  ],
  footers: ['історія: 3/7 днів — порівняльні правила без потрібних днів ще не діють'],
  events: ['Тріаж: 7 рядків'],
  agents: ['Claude: 0 специфікацій, 0 PR, 0 рішень, 0 issue closed (0 runs)', 'AGY: 1 специфікація, 0 PR, 0 рішень, 0 issue closed (runs не відстежуються)'],
  factory: ['чекають тебе: 0'],
  users: ['розширення /match (вчора): 3 запитів · 1 анонім. · 200 пив'],
  trends: ['сиріт у черзі: 100 → 121 (+21 % за тиждень)'],
};

test('full layout: reasons only under non-green, footers, then events, agents, factory, users, trends', () => {
  expect(renderStatusReport(fullDay)).toBe([
    '🔴 Статус бота — 2026-10-06 09:00 · потрібна реакція',
    '',
    '🟢 Крани  🔴 Untappd  🟡 Сироти  🟡 Агенти',
    '',
    '🔴 Untappd',
    '  • канарка пошуку порожня на останньому запуску (05:30)',
    '',
    '🟡 Сироти',
    '  • тріаж сиріт сьогодні не відпрацював',
    '  • спростованих retire: 2 → 5',
    '',
    '🟡 Агенти',
    '  • Claude: 0 runs за добу',
    '',
    'ℹ️ історія: 3/7 днів — порівняльні правила без потрібних днів ще не діють',
    '',
    'Події',
    '  • Тріаж: 7 рядків',
    '',
    'Агенти',
    '  • Claude: 0 специфікацій, 0 PR, 0 рішень, 0 issue closed (0 runs)',
    '  • AGY: 1 специфікація, 0 PR, 0 рішень, 0 issue closed (runs не відстежуються)',
    '',
    'Фабрика',
    '  • чекають тебе: 0',
    '',
    'Живі користувачі',
    '  • розширення /match (вчора): 3 запитів · 1 анонім. · 200 пив',
    '',
    'Тренди',
    '  • сиріт у черзі: 100 → 121 (+21 % за тиждень)',
  ].join('\n'));
});

test('the full day with the factory\'s longest lines fits into one Telegram message', () => {
  const text = renderStatusReport({
    ...fullDay,
    subsystems: [...fullDay.subsystems, { subsystem: 'infra', colour: 'yellow', reasons: [
      'фабрика за 7 днів без результату: issue 167 → 172, сиріт на кранах 186 → 189',
      `нема даних: відкриті issue — ${'x'.repeat(120)}`, `нема даних: черга на тебе — ${'x'.repeat(120)}`,
    ] }],
    factory: [
      'на кранах розпізнано: 1905 з 1994 (95,5 %), сиріт 189',
      `відкритих сирітських issue: нема даних: ${'x'.repeat(120)}`,
      'рядків issue злінковано: нема даних за добу, нема даних за 7 днів',
      `чекають тебе: нема даних: ${'x'.repeat(120)}`,
    ],
  });
  expect([text.length < TELEGRAM_LIMIT, text.endsWith('(+21 % за тиждень)')]).toEqual([true, true]);
});

test('a yellow overall says it needs attention', () => {
  const text = renderStatusReport({ ...allGreen, overall: 'yellow' });
  expect(text.split('\n')[0]).toBe('🟡 Статус бота — 2026-10-06 09:00 · потребує уваги');
});

test('an over-long report is cut to the Telegram limit with a visible mark', () => {
  const text = renderStatusReport({ ...allGreen, trends: Array.from({ length: 400 }, (_, k) => `тренд ${k}`) });
  expect([text.length, text.endsWith('\n… (обрізано)'), text.startsWith('🟢 Статус бота')]).toEqual([TELEGRAM_LIMIT, true, true]);
});

test('a report exactly at the limit is not cut', () => {
  const head = renderStatusReport(allGreen);
  const filler = 'x'.repeat(TELEGRAM_LIMIT - head.length - '\n\nПодії\n  • '.length);
  const text = renderStatusReport({ ...allGreen, events: [filler] });
  expect([text.length, text.endsWith(filler)]).toEqual([TELEGRAM_LIMIT, true]);
});

test('truncation never leaves half of an emoji at the cut', () => {
  const head = renderStatusReport(allGreen);
  const cut = TELEGRAM_LIMIT - '\n… (обрізано)'.length;
  // Put the first UTF-16 unit of 🍺 exactly at the last position the cut keeps.
  const before = 'x'.repeat(cut - 1 - head.length - '\n\nПодії\n  • '.length);
  const text = renderStatusReport({ ...allGreen, events: [`${before}🍺${'y'.repeat(100)}`] });
  expect([text.length, text.endsWith('x\n… (обрізано)'), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)])
    .toEqual([TELEGRAM_LIMIT - 1, true, false]);
});
