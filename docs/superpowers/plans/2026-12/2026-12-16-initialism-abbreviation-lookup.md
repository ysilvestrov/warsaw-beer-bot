# План: узгодження ініціалізмів і стильових абревіатур у `lookupBeer` (#511)

Спека: `docs/superpowers/specs/2026-12/2026-12-16-initialism-abbreviation-lookup-design.md` (змерджена в #1131).
Один PR, три задачі, усі інлайн (2 файли коду + `untappd-lookup.test.ts` + `spec.md`, нових рішень немає — усі ухвалено в спеці).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — спільні словники та тести (червоний етап)

- Експортувати `STYLE_WORDS` та `SPEC_LABEL_WORDS` із `src/domain/normalize.ts` (без зміни їхнього складу і поведінки `normalizeName`).
- Додати модульні тести `#511 initialism and style abbreviation lookup` у `src/domain/untappd-lookup.test.ts`:
  - позитивні кейси на реальних кандидатах П2: `30036` (`LSD` → `Light Sour Delicious`, bid 3302091), `37448` (`AIPA 15,5°` → `American IPA`, bid 6846184), `37541` (`Ipa` → `India Pale Ale`, bid 5300111);
  - негативні кейси утримання: відсутній вхідний ABV, ABV поза допуском (`Luckymen IPA` 4.8% vs `India Pale Ale` 5.5%), конкурент-розширення з невідомим ABV (`Lemon Sour Dream` `abv: null`), обрізана сторінка (`ALGOLIA_HITS_PER_PAGE = 15`), захист `STYLE_WORDS` (`IPA` vs `Intentionally Positive Affirmation`, `Sour` vs `Some Old Ugly Recipe`), захист ретраїв `#271`/`#353` (`AIPA, Raspberry` → `AIPA`), неоднозначність, прямий кандидат `IPA`, 2-літерна назва (`AB`), `SPEC_LABEL_WORDS` (`IBU`) та несумісний алкогольний клас.
- Переконатися, що нові тести червоні на поточному `main`.

## Задача 2 — `initialismRescue` у `src/domain/untappd-lookup.ts`

- Відстежувати `refusedTruncatedPage` у `judge()`, коли виклик `matchAgainst`, що додав хоч один рядок у `refusedStrictPools`, мав `results.length >= ALGOLIA_HITS_PER_PAGE`.
- Додати `initialismRescue(refusedStrictPools)` останнім у ланцюжку `judge()` і в кінцевому уточненні `lookupBeer` (після `seriesVariantAbvRescue(lastTie)`, зі спільним `rescueDecided`) з усіма умовами §2 спеки.
- Перевірити `npm test -- src/domain/untappd-lookup.test.ts` (зелені).

## Задача 3 — `spec.md`, гейт, cross-review і доказ реплею

- Дописати абзац про `initialismRescue` (#511) у `spec.md` поруч із `#746`/`#659`/`#927`/`#964`.
- Прогнати повний гейт (`npm run typecheck && npm test`), `npm run cross-review -- --author agy`, `replay:links`/`replay:diff` та `wbb_replay_issue`/`replay:issue-diff` для `#511`.

