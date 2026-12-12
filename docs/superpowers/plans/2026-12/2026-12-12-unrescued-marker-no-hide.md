# Маркер `unrescued` більше не ховає рядки від проби — план (#1087)

> **Для агентних виконавців:** обов'язковий під-скіл — superpowers:executing-plans (усі задачі
> малі, тож інлайн, див. «Виконання»). Кроки позначено чекбоксами (`- [ ]`).

**Мета:** проба `adjudicate` пробує кожен рядок issue незалежно від маркера `unrescued`. `apply`
замінює маркер, лише коли він той самий, що бачила проба. Зміна issue знімає маркер.

**Архітектура:** вердикт несе побачений пробою маркер (`unrescued_at`, `unrescued_issue`).
`applyVerdicts` звіряє його з поточним рядком у тій самій транзакції, де пише. Розбіжність дає
`lookup_moved`. `setEnrichFailureReview` знімає маркер, коли змінюється `issue_number`. Міграції
немає.

**Стек:** TypeScript, better-sqlite3, Vitest.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-12-unrescued-marker-no-hide-design.md`
(затверджена мерджем #1089).

## Глобальні обмеження

- Без міграції й без `[deploy:hold]`: жодного нового SQL у `src/storage/schema.ts`, жодного тригера.
- `already_marked` лишається в типі `Verdict`, у `VERDICTS` розбору, у `tallyVerdicts` і у
  форматах відповіді сервісу. Проба його просто більше не видає (рішення 5 спеки).
- Файл вердиктів без `unrescued_at` / `unrescued_issue` розбирається, а відсутні поля означають
  `null` (З2 спеки).
- Пороги наявних звірок `applyVerdicts` (`missing`, `not_orphan`, `retired`, `issue_moved`,
  `input_changed`, `lookup_moved` за лукап-полями й `real_failure_count`) не змінюються. Нова звірка
  йде **після** них.
- `review_class` / `review_note` у `setEnrichFailureReview` пишуться як зараз.
- Тести за п. 5 блоку detent: точні асерти, без умов, без повтору логіки продакшну.
- Гейт після кожної задачі: `npm test && npm run typecheck`.

## Що свідомо не чіпаємо

- `scripts/replay/issue.ts`. Реплей на копії зліпка сам знімає маркери (рядки 152–153) і рахує
  `counts.marked`. Його поведінка й формат, які читає агент (`triage-fixer.md` §4, крок 7), не
  змінюються. Його копія `keptBefore` (рядки 86–93) і далі коректна: на копії `already_marked`
  не буває.
- `decide-remap.ts`. Він уже звіряє маркер зі станом у файлі рішення й знімає його при переносі.
- Наявні 35 чужих маркерів на проді (рішення 4 спеки).

## Файли

| Файл | Що змінюється | Задача |
|---|---|---|
| `src/jobs/adjudicate-issue-rows.ts` | тип `VerdictBase` (+2 поля), проба без пропуску, вердикт несе маркер | 1 |
| `src/jobs/adjudicate-issue-rows.test.ts` | два тести про `already_marked` → тести «пробується як усі» | 1 |
| `src/data-agent/skills/adjudicate-skill.ts` | `keptBefore`: індекс лукапу = індекс вердикту | 1 |
| `src/data-agent/skills/adjudicate-skill.test.ts` | тест «marked row before the refused one» переписати | 1 |
| `src/storage/enrich_failures.ts` | `markUnrescued` пише безумовно; `setEnrichFailureReview` знімає маркер при зміні issue | 2, 3 |
| `src/jobs/adjudicate-apply.ts` | розбір нових полів; звірка побаченого маркера; заміна маркера | 2 |
| `src/jobs/adjudicate-apply.test.ts` | нові тести З2 + правка тесту «already marked» | 2 |
| `src/storage/enrich_failures.test.ts` | тест ідемпотентності `markUnrescued` → «пише безумовно»; тести З3 | 2, 3 |
| `src/data-agent/skills/apply-skill.test.ts` | тест «the same id again» — нові числа | 2 |
| `spec.md`, `docs/data-agent.md`, `docs/agent/triage-fixer.md`, `CLAUDE.md`, `AGENTS.md` | З4, З5 | 4 |

## Виконання

Усі чотири задачі малі (умови `detent-pr-slicing`): повний код у плані, ≤ 2 файли плюс тести,
нових рішень немає. Тому `superpowers:executing-plans`, інлайн, один прохід. Перед задачею 1
записати базовий коміт (`git rev-parse HEAD`). Після задачі 4 — одне наскрізне рев'ю всієї гілки
від цього коміту субагентом (диф і спека, без мого висновку). Далі рібейс, гейт, cross-review, PR.
Один PR.

---

### Задача 1: Проба пробує позначені рядки, вердикт несе маркер (З1)

**Файли:**
- Змінити: `src/jobs/adjudicate-issue-rows.ts`
- Змінити: `src/data-agent/skills/adjudicate-skill.ts:90-98`
- Тест: `src/jobs/adjudicate-issue-rows.test.ts`, `src/data-agent/skills/adjudicate-skill.test.ts`

**Інтерфейси:**
- Дає: `VerdictBase.unrescued_at?: string | null`, `VerdictBase.unrescued_issue?: number | null`.
  Поля необов'язкові в типі, бо старі файли з диска їх не мають. Проба пише їх завжди.

- [ ] **Крок 1: Падаючі тести проби.** У `src/jobs/adjudicate-issue-rows.test.ts` замінити тест
  `'reports an already-marked row without probing it again'` на:

```ts
  // #1087: маркер — запис останнього виміру, а не пропуск. Свій, чужий і жоден пробуються
  // однаково, а вердикт несе рівно той маркер, який бачила проба: `apply` замінить лише його.
  it('probes a row whatever its marker, and the verdict carries the marker it saw', async () => {
    const db = fresh();
    for (const id of [1, 2, 3]) orphanWithIssue(db, id, 576);
    markUnrescued(db, 1, 576, '2026-09-01T00:00:00Z');
    markUnrescued(db, 2, 334, '2026-09-28T15:30:05.643Z');
    const lookup = vi.fn(notFound);
    const out = await probeIssueRows({ db, log, lookup, canary: okCanary, sleep: async () => {} }, 576);
    const file = (out as Extract<ProbeOutcome, { status: 'ok' }>).file;
    expect({
      seen: file.verdicts.map((v) => [v.beer_id, v.verdict, v.unrescued_at, v.unrescued_issue]),
      lookups: lookup.mock.calls.length,
      tally: tallyVerdicts(file.verdicts),
    }).toEqual({
      seen: [
        [1, 'unrescued', '2026-09-01T00:00:00Z', 576],
        [2, 'unrescued', '2026-09-28T15:30:05.643Z', 334],
        [3, 'unrescued', null, null],
      ],
      lookups: 3,
      tally: { rescued: 0, unrescued: 3, inconclusive: 0, already_marked: 0 },
    });
  });
```

  Додати `tallyVerdicts` в імпорт з `./adjudicate-issue-rows`.

  У `describe('probeIssueRows with beforeRow')` замінити `'is never asked about an already-marked
  row, which costs nothing'` на:

```ts
  it('is asked before a marked row like before any other', async () => {
    const beforeRow = vi.fn(() => true);
    const out = await probeIssueRows(
      { db: threeRows((db) => markUnrescued(db, 1, 576, '2026-09-01T00:00:00Z')), log, lookup: notFound, canary: okCanary, beforeRow, sleep: noSleep }, 576,
    );
    expect({ verdicts: verdictsOf(out), hookCalls: beforeRow.mock.calls.length })
      .toEqual({ verdicts: [[1, 'unrescued'], [2, 'unrescued'], [3, 'unrescued']], hookCalls: 3 });
  });
```

  Тест `'an already-marked row after the stop is not reported either: iteration has ended'`
  перейменувати на `'a marked row after the stop is not reported either: iteration has ended'`,
  тіло не змінювати.

- [ ] **Крок 2: Прогнати, переконатися, що падають.**
  Команда: `npm test -- src/jobs/adjudicate-issue-rows.test.ts`
  Очікується: FAIL у двох нових тестах (`already_marked` замість `unrescued`, `lookups: 0`/`hookCalls: 2`).

- [ ] **Крок 3: Реалізація в `src/jobs/adjudicate-issue-rows.ts`.**
  У `VerdictBase` після `rearm_count: number;` додати:

```ts
  // #1087: маркер `unrescued`, який бачила проба. `apply` замінює маркер лише тоді, коли поточний
  // дорівнює цьому: інакше негативний вимір, записаний між пробою й застосуванням, переписав би
  // старіший вердикт. Необов'язкові, бо файли старіших релізів їх не мають; та проба позначених
  // рядків не пробувала, тож відсутнє поле означає `null`.
  unrescued_at?: string | null;
  unrescued_issue?: number | null;
```

  У коментарі до `beforeRow` у `ProbeDeps` замінити `Питається перед кожним рядком, який піде в
  лукап (не перед \`already_marked\` — той нічого не коштує).` на `Питається перед кожним рядком
  (кожен іде в лукап, #1087).`.

  У запиті рядків додати `ef.unrescued_issue` після `ef.unrescued_at` і в тип результату
  `unrescued_issue: number | null;`. У `base` додати
  `unrescued_at: row.unrescued_at, unrescued_issue: row.unrescued_issue,`. Видалити блок:

```ts
    // Уже вирішений рядок не варто пробувати вдруге — це чиста витрата квоти, а вердикт
    // від неї не зміниться (маркер знімає лише явний ре-арм).
    if (row.unrescued_at !== null) {
      verdicts.push({ ...base, verdict: 'already_marked' });
      continue;
    }
```

  `listIssueRowMarkers` не чіпати: його читає реплей.

- [ ] **Крок 4: `keptBefore` у `src/data-agent/skills/adjudicate-skill.ts`.** Тепер кожен вердикт
  проби — це один лукап, тож індекс лукапу дорівнює індексу вердикту. Замінити коментар і функцію:

```ts
// The verdicts before the row of the refused lookup. The probe calls `lookup` once for every row it
// reports, in order (probeIssueRows; since #1087 no row is skipped), so lookup i is verdict i. That
// row and everything after it go: the cursor must not pass the refused row.
function keptBefore(verdicts: Verdict[], refusedAt: number | null): Verdict[] {
  return refusedAt === null ? verdicts : verdicts.slice(0, refusedAt);
}
```

- [ ] **Крок 5: Тести зрізу в `src/data-agent/skills/adjudicate-skill.test.ts`.**
  Тест `'refused during the 2nd row: only the 1st is stored, the trailing marked row is dropped too'`
  перейменувати на `'refused during the 2nd row: only the 1st is stored, the 3rd is never reached'`,
  а в коментарі `row 3 is marked` замінити на `row 3 is never reached`. Очікування не міняються:
  до 3-го рядка проба не доходить.

  Тест `'a marked row before the refused one is kept, and the refusal still lands on the right row'`
  замінити на:

```ts
  test('a marked row is looked up like any other: it pays its calls and the refusal lands on the third row', async () => {
    // Daily 5, one call a row. Canary 4 left; row 1 (marked, one rung, nothing found) 3; row 2 (one
    // rung, nothing found) 2; row 3 starts (2 ≥ callsPerRow + 1), its first rung leaves 1, its second
    // is refused. Lookup index 2 is the third verdict.
    const ids: number[] = [];
    const f = fixture({
      budget: 5, callsPerRow: 1,
      seed: (w) => { ids.push(markedRow(w, 'Marked'), addLinkedRow(w, 'Mad Brew', 'Nobody knows', null, 699), addLinkedRow(w, ...COLLAB, null, 699)); },
    });
    const data = completedData(await f.dispatch({ issue: 699 }));
    expect({
      verdicts: f.store.load(data.verdictId as string)!.verdicts.map((v) => [v.beer_id, v.verdict, v.unrescued_issue]),
      probed: data.probed, tally: data.tally, remaining: data.rowsRemaining, next: data.nextAfterBeerId,
    }).toEqual({
      verdicts: [[ids[0], 'unrescued', 699], [ids[1], 'unrescued', null]],
      probed: 2, tally: { rescued: 0, unrescued: 2, inconclusive: 0, already_marked: 0 }, remaining: 1, next: ids[1],
    });
  });
```

  Якщо число рунгів для `Mad Brew Marked` інше, ніж один (тест упаде на `verdicts`), з'ясуй
  драбину запиту (`src/domain/untappd-lookup.ts`) і перерахуй бюджет у коментарі й очікуваннях.
  Не підганяй очікування під вивід, не зрозумівши його.

- [ ] **Крок 6: Гейт.** `npm test && npm run typecheck`. Очікується: PASS. Повний набір, бо інші
  тести з повною рівністю вердиктів (`client.test.ts`, `adjudicate-skill.test.ts`) могли
  отримати два нові поля. Такий тест виправляється додаванням полів у очікування. Пропускати
  поля з порівняння не можна.

- [ ] **Крок 7: Коміт.**

```bash
git add src/jobs/adjudicate-issue-rows.ts src/jobs/adjudicate-issue-rows.test.ts \
  src/data-agent/skills/adjudicate-skill.ts src/data-agent/skills/adjudicate-skill.test.ts
git commit -m "fix(adjudicate): #1087 — проба пробує позначені рядки, вердикт несе побачений маркер

Пропуск already_marked ховав рядок від проби будь-якого пізнішого коду:
умова була лише unrescued_at IS NOT NULL. Тепер кожен рядок issue іде в лукап,
а вердикт записує маркер, який бачила проба, — для звірки в apply (наступний коміт).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

  Проміжний стан безпечний: старий `apply` на `unrescued` поверх маркера дає `alreadyMarked` без
  запису, а на `rescued` поверх маркера дає `lookup_moved`.

---

### Задача 2: `apply` замінює лише побачений маркер (З2)

**Файли:**
- Змінити: `src/jobs/adjudicate-apply.ts`
- Змінити: `src/storage/enrich_failures.ts:165-185` (`markUnrescued`)
- Тест: `src/jobs/adjudicate-apply.test.ts`, `src/storage/enrich_failures.test.ts`,
  `src/data-agent/skills/apply-skill.test.ts`

**Інтерфейси:**
- Споживає: `Verdict.unrescued_at?`, `Verdict.unrescued_issue?` із задачі 1.
- Дає: `markUnrescued(db, beerId, issueNumber, atIso): boolean`. Тепер пише безумовно й повертає
  `true`, якщо рядок існує. Звірку робить викликач. Сигнатура та сама, тож засіви в тестах
  (`expect(markUnrescued(...)).toBe(true)`) лишаються дійсними.

- [ ] **Крок 1: Падаючі тести `applyVerdicts`.** У `src/jobs/adjudicate-apply.test.ts` імпортувати
  `hasCurrentRescueProof` з `../storage/enrich_failures` і `inspectOrphanIssue` з `./orphan-closeout`. Додати в кінець `describe('applyVerdicts')`
  хелпер і тести:

```ts
  // #1087: what a probe of row `id` writes, with the marker it saw.
  const seen = (id: number, verdict: 'unrescued' | 'rescued', marker: { at: string; issue: number } | null): Verdict =>
    (verdict === 'rescued'
      ? { beer_id: id, brewery: 'Mad Brew', name: `Row ${id}`, verdict, lookup_count: 0, lookup_at: null, rearm_count: 0,
        bid: 3615616, abv: null, real_failure_count: 1,
        unrescued_at: marker?.at ?? null, unrescued_issue: marker?.issue ?? null }
      : { beer_id: id, brewery: 'Mad Brew', name: `Row ${id}`, verdict, lookup_count: 0, lookup_at: null, rearm_count: 0,
        unrescued_at: marker?.at ?? null, unrescued_issue: marker?.issue ?? null });
  const markerOf = (db: ReturnType<typeof fresh>, id: number) => db.prepare(
    'SELECT unrescued_at, unrescued_issue, rescued_issue FROM enrich_failures WHERE beer_id = ?',
  ).get(id);
  const OLD = { at: '2026-09-01T00:00:00Z', issue: 576 };

  it('rescued over the marker the probe saw: clears it and writes current proof (#485)', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const report = applyVerdicts(db, fileFor([seen(1, 'rescued', OLD)]), '2026-09-02T11:00:00.000Z');
    expect({
      report, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576), ready: inspectOrphanIssue(db, 576).ready,
    }).toEqual({
      report: { marked: 0, alreadyMarked: 0, rescuedMarked: 1, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: null, unrescued_issue: null, rescued_issue: 576 },
      proof: true,
      ready: true,
    });
  });

  it('rescued whose probe saw no marker, over a marker set since: lookup_moved, nothing written', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, 576, '2026-09-02T10:30:00.000Z');
    const report = applyVerdicts(db, fileFor([seen(1, 'rescued', null)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: '2026-09-02T10:30:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  it('unrescued over its own issue\'s marker: counted as already marked, time refreshed to the apply', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const report = applyVerdicts(db, fileFor([seen(1, 'unrescued', OLD)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 0, alreadyMarked: 1, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  it('unrescued over a foreign issue\'s marker: replaced by this issue\'s, counted as marked', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    const FOREIGN = { at: '2026-09-28T15:30:05.643Z', issue: 334 };
    markUnrescued(db, 1, FOREIGN.issue, FOREIGN.at);
    const report = applyVerdicts(db, fileFor([seen(1, 'unrescued', FOREIGN)]), '2026-09-02T11:00:00.000Z');
    expect({ report, row: markerOf(db, 1) }).toEqual({
      report: { marked: 1, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
    });
  });

  // Spec review #1: both probes saw the same marker; the newer negative one is applied first.
  it('an older positive verdict applied after a newer negative one is lookup_moved: no proof', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const negative = applyVerdicts(db, fileFor([seen(1, 'unrescued', OLD)]), '2026-09-02T11:00:00.000Z');
    const positive = applyVerdicts(db, fileFor([seen(1, 'rescued', OLD)]), '2026-09-02T11:05:00.000Z');
    expect({ negative: negative.alreadyMarked, positive, row: markerOf(db, 1), proof: hasCurrentRescueProof(db, 1, 576) }).toEqual({
      negative: 1,
      positive: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      row: { unrescued_at: '2026-09-02T11:00:00.000Z', unrescued_issue: 576, rescued_issue: null },
      proof: false,
    });
  });

  it('applying the same file twice changes nothing the second time', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    orphanWithIssue(db, 2, 576);
    const file = fileFor([seen(1, 'unrescued', null), seen(2, 'rescued', null)]);
    applyVerdicts(db, file, '2026-09-02T11:00:00.000Z');
    const after = db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all();
    const second = applyVerdicts(db, file, '2026-09-02T11:05:00.000Z');
    expect({ second, unchanged: db.prepare('SELECT * FROM enrich_failures ORDER BY beer_id').all() }).toEqual({
      second: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 1, skipped: [{ beer_id: 1, reason: 'lookup_moved' }] },
      unchanged: after,
    });
  });

  it('a file without the marker fields parses, and they read as null', () => {
    const db = fresh();
    orphanWithIssue(db, 1, 576);
    markUnrescued(db, 1, OLD.issue, OLD.at);
    const old = parseVerdictFile(fileFor([
      { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0 },
    ]));
    expect(applyVerdicts(db, old, '2026-09-02T11:00:00.000Z').skipped).toEqual([{ beer_id: 1, reason: 'lookup_moved' }]);
  });

  it.each([
    ['unrescued_issue', 'x', /unrescued_issue/],
    ['unrescued_issue', 1.5, /unrescued_issue/],
    ['unrescued_at', 7, /unrescued_at/],
    ['unrescued_at', 'not-a-date', /unrescued_at/],
  ])('rejects a verdict whose %s is %j', (field, value, message) => {
    const v = { beer_id: 1, brewery: 'Mad Brew', name: 'Row 1', verdict: 'unrescued', lookup_count: 0, lookup_at: null, rearm_count: 0, [field]: value };
    expect(() => parseVerdictFile(fileFor([v as Verdict]))).toThrow(message);
  });
```

  Наявний тест `'reports a row that was already marked rather than counting it as new'` замінити
  на `'unrescued over its own issue's marker'` вище, тобто видалити: у старому вигляді вердикт не
  бачив маркера, і тепер він дає `lookup_moved`. Це правильна нова поведінка, і тест на неї вже є
  (`'a file without the marker fields parses…'`).

- [ ] **Крок 2: Тест безумовного запису `markUnrescued`.** У `src/storage/enrich_failures.test.ts`
  замінити `'is idempotent: a second mark neither overwrites the timestamp nor reports a change'` на:

```ts
  // #1087: the marker is the last negative measurement. Whether it may be replaced is decided by
  // the caller (applyVerdicts compares it with the marker its probe saw), not by this write.
  it('overwrites an existing marker: the caller decides whether it may', () => {
    const db = freshDb();
    orphanWithIssue(db, 1, 558);
    markUnrescued(db, 1, 558, '2026-09-02T10:00:00Z');
    expect(markUnrescued(db, 1, 999, '2026-09-03T10:00:00Z')).toBe(true);
    const row = db.prepare('SELECT unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = 1').get();
    expect(row).toEqual({ unrescued_at: '2026-09-03T10:00:00Z', unrescued_issue: 999 });
  });

  it('reports false for a beer with no failure row', () => {
    expect(markUnrescued(freshDb(), 404, 558, '2026-09-02T10:00:00Z')).toBe(false);
  });
```

- [ ] **Крок 3: Прогнати, переконатися, що падають.**
  Команда: `npm test -- src/jobs/adjudicate-apply.test.ts src/storage/enrich_failures.test.ts`
  Очікується: FAIL у нових тестах. `rescued` над маркером дає `lookup_moved`, маркер свого issue
  не оновлюється, чужий не замінюється, поля не перевіряються, `markUnrescued` не переписує.

- [ ] **Крок 4: `markUnrescued` у `src/storage/enrich_failures.ts`.** Замінити коментар і функцію:

```ts
// #558: «цей фікс на момент проби рядок не рятує». НЕ термінальний у сенсі retired_at: рядок
// лишається в пулі й доживає свій бекоф; маркер лише прибирає безкоштовне обнулення лічильника
// при закритті issue. review_class зберігається (клас каже, ЯКИЙ це дефект; маркер — що
// конкретний вимір до нього не дотягнувся).
// #1087: маркер — останній негативний вимір, тож запис безумовний: він замінює свій маркер
// (новий час) і чужий. Чи можна замінити, вирішує викликач у своїй транзакції — applyVerdicts
// звіряє поточний маркер із тим, який бачила проба. `true`, якщо рядок є.
export function markUnrescued(
  db: DB,
  beerId: number,
  issueNumber: number,
  atIso: string,
): boolean {
  const info = db
    .prepare('UPDATE enrich_failures SET unrescued_at = ?, unrescued_issue = ? WHERE beer_id = ?')
    .run(atIso, issueNumber, beerId);
  return info.changes > 0;
}
```

- [ ] **Крок 5: Розбір у `parseVerdictFile` (`src/jobs/adjudicate-apply.ts`).** Після перевірки
  `rearm_count` (перед `if (v.verdict === 'rescued')`) додати:

```ts
    // #1087: the marker the probe saw. Optional (older files lack it, and their probe saw none on
    // the rows it probed), but when present it is exactly a timestamp or null and an integer or null.
    if (Object.hasOwn(v, 'unrescued_at') && v.unrescued_at !== null
      && (typeof v.unrescued_at !== 'string' || !Number.isFinite(Date.parse(v.unrescued_at)))) {
      throw new Error(`verdict file: verdict ${v.beer_id} has a malformed unrescued_at`);
    }
    if (Object.hasOwn(v, 'unrescued_issue') && v.unrescued_issue !== null && !Number.isInteger(v.unrescued_issue)) {
      throw new Error(`verdict file: verdict ${v.beer_id} has a malformed unrescued_issue`);
    }
```

- [ ] **Крок 6: Звірка й заміна в `applyVerdicts`.** Імпорт: `import { clearUnrescued, markRescued,
  markUnrescued } from '../storage/enrich_failures';`. У запиті `read` додати `ef.unrescued_issue`
  після `ef.unrescued_at`, у тип рядка — `unrescued_issue: number | null;`. Після блоку
  `lookup_moved` за лукап-полями (перед `if (v.verdict === 'rescued')`) додати:

```ts
      // #1087: the marker may be replaced only if it is the one the probe saw. Any other — set,
      // refreshed or cleared since — is a newer measurement, and this verdict is no longer the
      // freshest thing known about the row. An absent field is a probe that saw none.
      if (row.unrescued_at !== (v.unrescued_at ?? null) || row.unrescued_issue !== (v.unrescued_issue ?? null)) {
        skip('lookup_moved'); continue;
      }
```

  Замінити гілки запису:

```ts
      if (v.verdict === 'rescued') {
        // The marker the probe saw is older than this proof: clear it in the same transaction,
        // or markRescued (and hasCurrentRescueProof) would refuse the proof.
        if (row.unrescued_at !== null) clearUnrescued(db, v.beer_id);
        const marked = markRescued(db, {
          beerId: v.beer_id, issueNumber: file.issue, bid: v.bid,
          brewery: v.brewery, name: v.name, abv: v.abv,
          lookupCount: v.lookup_count, lookupAt: v.lookup_at, rearmCount: v.rearm_count,
          realFailureCount: v.real_failure_count,
          probedAt: file.probed_at, appliedAt: atIso,
        });
        if (marked) report.rescuedMarked += 1;
        else report.rescuedAlreadyMarked += 1;
      } else {
        // Every applied negative verdict moves the marker (its own issue's gets this time), so a
        // verdict whose probe saw the marker before it fails the check above (spec review #1).
        const own = row.unrescued_at !== null && row.unrescued_issue === file.issue;
        markUnrescued(db, v.beer_id, file.issue, atIso);
        if (own) report.alreadyMarked += 1;
        else report.marked += 1;
      }
```

  Рядок `if (row.unrescued_at !== null) { skip('lookup_moved'); continue; }` у гілці `rescued`
  видалити: його замінила звірка вище.

- [ ] **Крок 7: Сервісний тест повтору.** У `src/data-agent/skills/apply-skill.test.ts`, тест
  `'applying the same id again marks nothing new and changes nothing'`, очікування `counts`:

```ts
      counts: { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 1, skipped: [{ beerId: f.ids.unknown, reason: 'lookup_moved' }] },
```

  (Ключ у відповіді сервісу — `beerId`, як у тесті `'a row re-armed after the probe…'`.) Над тестом
  додати коментар: `// #1087: the second run sees the marker the first one set, not the one its probe saw (none): lookup_moved, and nothing changes.`

- [ ] **Крок 8: Гейт.** `npm test && npm run typecheck`. Очікується: PASS. Якщо падає ще якийсь
  тест, що засіває маркер і застосовує вердикт без побаченого маркера (`unlock-fixed-orphans`,
  `orphan-closeout`, `agent-instruction`), розберися, який стан він засіває. Вердикт, що бачив
  маркер, мусить його нести. Тест, що перевіряв стару поведінку «маркер блокує доказ», змінює
  очікування, а коментар у ньому посилається на #1087.

- [ ] **Крок 9: Коміт.**

```bash
git add src/jobs/adjudicate-apply.ts src/jobs/adjudicate-apply.test.ts src/storage/enrich_failures.ts \
  src/storage/enrich_failures.test.ts src/data-agent/skills/apply-skill.test.ts
git commit -m "fix(adjudicate): #1087 — apply замінює лише той маркер, який бачила проба

Вердикт несе побачений маркер; розбіжність з поточним — lookup_moved. rescued
знімає побачений маркер і пише доказ в одній транзакції; unrescued ставить
маркер, замінює чужий і оновлює час свого, тож старіший вердикт, застосований
після новішого негативного, не пройде звірку (рев'ю спеки №1).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Задача 3: Зміна issue знімає маркер (З3)

**Файли:**
- Змінити: `src/storage/enrich_failures.ts` (`setEnrichFailureReview`)
- Тест: `src/storage/enrich_failures.test.ts`

- [ ] **Крок 1: Падаючі тести.** У `describe('markUnrescued / clearUnrescued / listLockedRows (#558)')`
  додати:

```ts
  // #1087: a marker names a (verdict, issue) pair. Re-triage onto another issue made 35 foreign
  // markers on prod; the write that moves the row must take the marker with it.
  it('setEnrichFailureReview onto another issue clears the marker', () => {
    const db = freshDb();
    orphanWithIssue(db, 1, 558);
    markUnrescued(db, 1, 558, '2026-09-02T10:00:00Z');
    expect(setEnrichFailureReview(db, 1, 'matcher_bug', 'moved', '2026-09-03T00:00:00Z', 600)).toBe('written');
    expect(db.prepare('SELECT issue_number, unrescued_at, unrescued_issue, review_class FROM enrich_failures WHERE beer_id = 1').get())
      .toEqual({ issue_number: 600, unrescued_at: null, unrescued_issue: null, review_class: 'matcher_bug' });
  });

  it('setEnrichFailureReview onto the same issue keeps the marker', () => {
    const db = freshDb();
    orphanWithIssue(db, 1, 558);
    markUnrescued(db, 1, 558, '2026-09-02T10:00:00Z');
    expect(setEnrichFailureReview(db, 1, 'matcher_bug', 'reworded', '2026-09-03T00:00:00Z', 558)).toBe('written');
    expect(db.prepare('SELECT issue_number, unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = 1').get())
      .toEqual({ issue_number: 558, unrescued_at: '2026-09-02T10:00:00Z', unrescued_issue: 558 });
  });

  it('setEnrichFailureReview to no issue clears the marker', () => {
    const db = freshDb();
    orphanWithIssue(db, 1, 558);
    markUnrescued(db, 1, 558, '2026-09-02T10:00:00Z');
    expect(setEnrichFailureReview(db, 1, 'not_a_beer', null, '2026-09-03T00:00:00Z')).toBe('written');
    expect(db.prepare('SELECT issue_number, unrescued_at, unrescued_issue FROM enrich_failures WHERE beer_id = 1').get())
      .toEqual({ issue_number: null, unrescued_at: null, unrescued_issue: null });
  });
```

  `setEnrichFailureReview` має бути в імпорті цього файла (рядок 10). Якщо `orphanWithIssue` цього
  `describe` засіває рядок з `outcome` не `not_found`, `setEnrichFailureReview` поверне
  `refused_unaskable`. Тоді перший `expect(...).toBe('written')` упаде одразу й назве причину:
  засій такий рядок, як `orphanWithIssue` вище (рядок ~350).

- [ ] **Крок 2: Прогнати, переконатися, що падають.**
  Команда: `npm test -- src/storage/enrich_failures.test.ts`
  Очікується: FAIL у першому й третьому тесті (маркер лишився), другий PASS.

- [ ] **Крок 3: Реалізація.** У `setEnrichFailureReview` замінити `UPDATE`:

```ts
  // #1087: an unrescued marker names a (verdict, issue) pair — moving the row to another issue (or
  // to none) takes the marker with it, as decide-remap and the CLAUDE.md recipe already do. Not a
  // trigger: contract-lint reads an UPDATE in a trigger body as a contract migration.
  const info = db
    .prepare(
      `UPDATE enrich_failures
         SET review_class = ?, review_note = ?, reviewed_at = ?,
             unrescued_at    = CASE WHEN issue_number IS ? THEN unrescued_at    ELSE NULL END,
             unrescued_issue = CASE WHEN issue_number IS ? THEN unrescued_issue ELSE NULL END,
             issue_number = ?
       WHERE beer_id = ?`,
    )
    .run(reviewClass, note, atIso, issueNumber, issueNumber, issueNumber, beerId);
```

  (У SQLite права частина кожного `SET` читає старе значення рядка, тож порядок присвоєнь не
  важить. `IS` порівнює й `NULL`.)

- [ ] **Крок 4: Гейт.** `npm test && npm run typecheck`. Очікується: PASS.

- [ ] **Крок 5: Коміт.**

```bash
git add src/storage/enrich_failures.ts src/storage/enrich_failures.test.ts
git commit -m "fix(triage): #1087 — setEnrichFailureReview знімає маркер unrescued при зміні issue

Маркер називає пару (вердикт, issue). Перетріаж в інше issue лишав його, і так
на проді набралося 35 чужих маркерів. Не тригер: contract-lint рахує UPDATE у
тілі тригера contract-міграцією.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Задача 4: `spec.md` і документи агента (З4, З5)

**Файли:** `spec.md`, `docs/data-agent.md`, `docs/agent/triage-fixer.md`, `CLAUDE.md`, `AGENTS.md`,
`docs/superpowers/specs/2026-12/2026-12-12-unrescued-marker-no-hide-design.md` (статус).

- [ ] **Крок 1: `spec.md`.**
  - Рядок 558 (`unrescued_at`): замінити останнє речення «Знімається разом із `unrescued_issue`
    явним `rearmLookup`, щоб після нового доказу рядок можна було перепробувати» на «Останній
    негативний вимір: пробу не зупиняє (#1087). Знімається разом із `unrescued_issue` явним
    `rearmLookup`, застосованим позитивним вердиктом і зміною `issue_number` (`setEnrichFailureReview`,
    `decide`)».
  - Рядок 596 («Проба»): речення «Старий `unrescued_at` дає `already_marked` без нового пошуку — це
    не дозвіл закрити issue; для нового реплею потрібен явний rearm.» замінити на «Проба пробує
    кожен рядок issue незалежно від маркера `unrescued` і записує у вердикт побачений маркер
    (`unrescued_at`, `unrescued_issue`); `already_marked` вона більше не видає (#1087).»
  - Опис `--apply` у тому ж розділі (рядки 597–599): додати речення «`apply` замінює маркер, лише
    коли поточний дорівнює побаченому пробою (інакше `lookup_moved`): `rescued` знімає його й пише
    доказ однією транзакцією; `unrescued` ставить маркер, замінює чужий і оновлює час свого.»
  - Рядок 2869 (skill `apply`): після «`inconclusive` та `already_marked` не пишуться ніколи»
    дописати «(`already_marked` проба з #1087 не видає; поле лишилось для старих файлів)». Речення
    «Повторний виклик нічого не міняє.» лишається, воно й далі правдиве.

- [ ] **Крок 2: `docs/data-agent.md`.**
  - Рядки 336–338: при описі `tally.already_marked` додати «— завжди 0 з #1087: проба пробує
    позначені рядки».
  - Рядок 516: «(`already_marked` включно: рядок з маркером `unrescued` не пробується, лише
    записується)» замінити на «(рядок з маркером `unrescued` пробується як усі, #1087)».
  - Рядок 561: рядок таблиці «`tally.already_marked` > 0 | …» видалити.
  - Рядок 821: до «`inconclusive` і `already_marked` не пишуться ніколи» дописати те саме уточнення,
    що в `spec.md`. Перед цим перечитай абзац: якщо він описує звірки `apply`, додай туди звірку
    побаченого маркера (`lookup_moved`).

- [ ] **Крок 3: `docs/agent/triage-fixer.md`.**
  - §4, крок 10 (рядки ~782–787): абзац «Ціна маркера: …» видалити цілком. Умова «вердикти без
    фіксу застосовуєш лише тоді, коли сервіс виконує той самий код…» лишається.
  - §9, шаблон зупинки (рядки ~1682–1690): `already_marked` у рядку «apply не пише за задумом»
    лишається, бо старі файли його мають. Додати після нього: «(з #1087 проба `already_marked` не
    видає, тож для нових файлів це 0)». Приклад «людина побачить це як „already marked“» замінити
    на «людина побачить це як `lookup_moved`»: повторний `apply` тепер дає саме його.
  - §10, крок 4 (рядки ~1733–1736): речення від «Вердиктів у декомпозиції не застосовуєш…» до
    «…а не вердикт фіксу.» замінити на «Вердиктів у декомпозиції не застосовуєш і людину про них
    не просиш: рядки переїжджають в інші issue, а перенос знімає маркер, тож вердикт про них
    нічого б не лишив.»
  - Знайди `grep -n "вердикти не застосовано: є рядки" docs/agent/triage-fixer.md` і прибери кожен
    рядок шаблону зупинки, що посилається на видалену умову. Якщо такий рядок закріплений у
    `scripts/agent-instruction.test.ts` (`grep -n "є рядки „не встановлено“" scripts/agent-instruction.test.ts`),
    прибери й асерт.
  - `counts.marked` у §4, крок 7 (рядок ~708) не чіпати: це поле реплею.

- [ ] **Крок 4: `CLAUDE.md` і `AGENTS.md`.**
  - `CLAUDE.md`, пункт «Декомпозиція `orphan-triage` issue»: речення «Маркер `unrescued` у тому ж
    `UPDATE` знімається: він називає пару «вердикт, issue», а проба (`probeIssueRows`) пропускає
    позначений рядок, під яким би issue його не позначили, — без цього рядок під новим issue не
    пробувався б ніколи й блокував би його закриття (відколи вердикти застосовує сам агент, маркери
    з'являються після кожного фіксу).» замінити на «Маркер `unrescued` у тому ж `UPDATE`
    знімається: він називає пару «вердикт, issue», і чужий маркер на рядку нового issue —
    неправда в статусі (`unrescuedRows`); пробу він не зупиняє (#1087), а `apply` замінить його
    першим же вердиктом.»
  - `CLAUDE.md`, пункт «Фікс `parser_bug`/`matcher_bug` ухвалює долю…»: після «…а будь-який явний
    ре-арм його чистить.» дописати «Маркер — останній негативний вимір: наступна проба пробує рядок
    знову, а позитивний вердикт маркер знімає (#1087).»
  - `AGENTS.md`: ті самі два місця англійською (рядки ~133–135 і ~200–215). Пункт списку вердиктів
    «the row already carried the marker before this probe (`already_marked`) — not probed again,
    since only an explicit re-arm can change its fate.» замінити на «`already_marked` — no longer
    produced (#1087): a marked row is probed like any other, and its verdict carries the marker it
    saw, which `--apply` replaces only if it is still the current one.» Вступ «Each row ends in
    exactly one of four verdicts» → «three verdicts (a fourth, `already_marked`, survives only in
    older files)». Те, що `CLAUDE.md` і `AGENTS.md` дублюють один одного, — правило репо (у кожному
    своєю мовою).

- [ ] **Крок 5: Статус спеки.** У шапці спеки `Статус: чекає на затвердження` →
  `Статус: затверджено (мердж #1089)`.

- [ ] **Крок 6: Перевірка вичищення.**
  `grep -rn "already_marked" spec.md docs/data-agent.md docs/agent/triage-fixer.md CLAUDE.md AGENTS.md`.
  Кожне згадування, що лишилось, має казати, що проба його більше не видає, або стосуватися
  старих файлів чи формату. Потім `grep -n "пропускає позначен\|skips any marked" CLAUDE.md AGENTS.md docs/agent/triage-fixer.md`
  — порожньо.

- [ ] **Крок 7: Гейт.** `npm test && npm run typecheck`. Тест інструкції агента
  (`scripts/agent-instruction.test.ts`) закріплює частину тексту `triage-fixer.md`: він мусить
  пройти.

- [ ] **Крок 8: Коміт.**

```bash
git add spec.md docs/data-agent.md docs/agent/triage-fixer.md CLAUDE.md AGENTS.md \
  docs/superpowers/specs/2026-12/2026-12-12-unrescued-marker-no-hide-design.md scripts/agent-instruction.test.ts
git commit -m "docs: #1087 — маркер unrescued більше не ховає рядки: spec.md, data-agent, triage-fixer, CLAUDE/AGENTS

Прибрано «ціну маркера» з кроку 10 агента й обґрунтування «проба пропускає
позначений рядок» з рецепту перемапу; already_marked описано як поле, якого
проба більше не видає.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Після задач

1. Наскрізне рев'ю гілки субагентом. Пакет: `git diff <базовий коміт>..HEAD` і спека. Питання до
   рецензента: чи кожна з З1–З5 і кожен тест розділу «Тести» спеки має реалізацію, і чи є
   шлях, де `apply` пише поверх маркера, якого проба не бачила.
2. `git fetch origin main && git rebase origin/main`, гейт, `npm run cross-review -- --author claude`
   у фоні, розбір знахідок, PR з `Fixes #1087`.
3. Після мерджу в спеці записати фактичне: «Факт: <розмір>, 1 PR, 4 задачі».

## Самоперевірка проти спеки

| Вимога спеки | Задача |
|---|---|
| З1: проба без пропуску; вердикт несе маркер; `tally.already_marked` = 0 | 1 |
| З2: необов'язкові поля, перевірка формату; звірка побаченого маркера → `lookup_moved` | 2 (кроки 5–6) |
| З2: `rescued` — `clearUnrescued` + `markRescued` в одній транзакції | 2 (крок 6) |
| З2: `unrescued` — новий / свій (оновити час, `alreadyMarked`) / чужий (замінити, `marked`) | 2 (крок 6) |
| З2: повторне застосування не міняє БД | 2 (тест «same file twice», крок 7) |
| З3: `setEnrichFailureReview` знімає маркер при зміні issue | 3 |
| З4: `spec.md` | 4 (крок 1) |
| З5: `data-agent.md`, `triage-fixer.md`, `CLAUDE.md`, `AGENTS.md` | 4 (кроки 2–4) |
| Тест «порядок» (рев'ю спеки №1) | 2 |
| Тест-регресія #485 (маркер свого попереднього фіксу, проба рятує → доказ) | 2 (перший тест) |
