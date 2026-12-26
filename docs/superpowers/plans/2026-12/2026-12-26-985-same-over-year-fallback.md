# План: пріоритет рівня `same` над `year-fallback` однієї серії у `lookupBeer` (#985)

Спека: `docs/superpowers/specs/2026-12/2026-12-26-same-year-tier-priority-design.md` (змерджена в #1193).
Один PR, три задачі, усі інлайн (1 файл коду + 1 тестовий файл + `spec.md`, без нових рішень).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — модульні тести в `src/domain/untappd-lookup.test.ts` (червоний етап)

- Додати блок `#985 same > year-fallback within the same series in lookupBeer`:
  - приклад `#985` (`Ziemia Obiecana Brewery` / `Biterek 13°`, `abv: 5.5`) у прямому й зворотному порядках результатів (`6152766` vs `7664168`);
  - приклад `#1156` (`Perennial` / `Colourant (2026) / Phase Three`, `abv: null`) у прямому й зворотному порядках результатів (`6710482` vs `5452613`, `6043482`);
  - охорона ABV: `same` із суперечливим ABV (`6.4%` проти вхідних `5.7%`) не пригнічує `year-fallback` (`5.7%`); `same` із `abv: null` не пригнічує `year-fallback`, що підтверджує вхідний ABV (`5.5%`);
  - охорона стилю й серії: `same`, відхилений `styleGate`, або `same` іншої серії (`seriesKey`) не пригнічує `year-fallback`;
  - перевірка зміни поведінки для наявних збігів: Stage 2a (`>= 2` токенів) стабільно обирає `same` (`Foo Bar`) замість `year-fallback` (`Foo Bar (2026)`) у будь-якому порядку Algolia, а Stage 2a.5 обирає `Foo` (`same`, `200` оцінок) замість домінантного `Foo (2026)` (`year-fallback`, `5000` оцінок).
- Переконатися, що нові тести, які залежать від пріоритету `same > year-fallback`, червоні на поточному `origin/main`.

## Задача 2 — відсів `year-fallback` у `src/domain/untappd-lookup.ts` та `spec.md`

- У `src/domain/untappd-lookup.ts` (`matchAgainst`) поруч із відсівом `number-fallback` додати `abvFits`, спільну перевірку серії й броварні, пул `sameSeriesSameTier` (із `j.identity === 'same'`, `j.styleOk`, `!styleGate.vetoed || styleGate.confirms(...)`) та предикат `hasSameOfSameSeries(r)`, що пригнічує `year-fallback`, коли `same` цієї серії не суперечить `abv` (`!isDescriptorAbvMismatch(abv, b.result.abv)`) і не поступається за підтвердженням `abv` (`!abvFits(r) || abvFits(b.result)`). Нерозфільтрований список `unfiltered` для `not_found.candidates` лишається незмінним.
- Оновити розділ `#636` / `lookupBeer` у `spec.md` відповідно до спеки.
- Переконатися, що `npm test -- src/domain/untappd-lookup.test.ts` зелений.

## Задача 3 — гейт, cross-review і доказ реплею

- Закомітити зміни, перевірити актуальність `origin/main` і прогнати повний гейт (`npm run typecheck && npm test`).
- Прогнати `npm run cross-review -- --author agy`, розібрати й виправити можливі знахідки.
- На фінальному коміті зібрати `replay:links` / `replay:diff` та `wbb_replay_issue` / `replay:issue-diff` для `#985`, перевірити захищені шляхи, запушити гілку через `github_app_git_push` та відкрити PR (`Refs #985`).
