# План: розщеплення хвоста броварні з дескриптором у `lookupBeer` (#933)

Спека: `docs/superpowers/specs/2026-12/2026-12-16-933-brewery-tail-split-design.md` (змерджена в #1132).
Один PR, три задачі, усі інлайн (1 файл коду `src/domain/untappd-lookup.ts` + `src/domain/untappd-lookup.test.ts` + `spec.md`, нових рішень немає — усі ухвалено в спеці).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — тести на `breweryTailSplitRescue` (червоний етап)

- Додати модульні тести `#933 brewery tail split rescue` у `src/domain/untappd-lookup.test.ts`:
  - порятунок `Amber Bezalkoholowe IPA Brewery` / `IPA 0% 12°` (`abv: 0.0`) на `Browar Amber — Bezalkoholowe IPA` (`bid 3806345`, `0.5%`) при сусіді `Bezalkoholowe Tropical IPA` (`bid 6336959`, `0.5%`);
  - збереження цифр із сирого хвоста броварні: `Amber Galaxy #7 Brewery` / `IPA` (`6.0%`) проти єдиного кандидата `Browar Amber — Galaxy #4 IPA` (`6.0%`) повертає `not_found`;
  - захист повної броварні у `seenCandidates`: `Kykao - Handcrafted` / `Sour Berliner Weisse - Raspberry Edition (2025)` із захопленим пулом, де присутня повна броварня `Kykao - Handcrafted`, не розщеплюється до `Kykao`;
  - відмова на колаборації (`Amber Bezalkoholowe IPA / Browar X`);
  - відмова при суперечності ABV поза безалкогольним класом (`5.0` vs `6.0`) та при відсутньому ABV з однотокенною реконструйованою назвою (і дозвіл для двотокенної назви без ABV);
  - відмова при неоднозначності (`hits.size > 1`) та при суперечності сімейства стилю у хвості (`Amber Pils Brewery` / `Galaxy` проти `Browar Amber — Galaxy Stout`);
  - збереження поведінки, коли вхідна назва має прямий збіг у пулі (`Amber IPA Brewery` / `IPA` `0.0%` проти `Browar Amber — IPA` `0.5%`).
- Переконатися, що нові тести червоні на поточному `main`.

## Задача 2 — `breweryTailSplitRescue` у `src/domain/untappd-lookup.ts`

- Реалізувати `extractBreweryRawTail(rawBrewery, candAlias)` для вирізання сирого хвоста після префікса `candAlias` (з урахуванням прилеглих `BREWERY_NOISE` і числових токенів усередині бренду та зняттям кінцевих `BREWERY_NOISE`, зі збереженням цифр і маркерів серії у хвості).
- Додати `breweryTailSplitRescue(refusedStrictPools)` у ланцюжок `judge()` і кінцевого уточнення `lookupBeer` після `colonPrefixRescue`, `movedLetterRescue` і `styleAleSuffixRescue`, перед `seriesVariantAbvRescue`, зі спільним `rescueDecided` та всіма умовами §2 спеки (заборона колаборацій, перевірка повної броварні в `seenCandidates`, відсутність прямого збігу в `refusedStrictPools`, рівність множин токенів `reconstructedRaw`, `!isAlcoholClassMismatch`, `!styleFamiliesContradict`, `digitIdentity !== 'different'`, безалкогольна толерантність `<= 0.7` / `ABV_TOLERANCE`, ≥ 2 токени при `abv == null`, єдиний `bid`).
- Переконатися, що `npm test -- src/domain/untappd-lookup.test.ts` зелений.

## Задача 3 — `spec.md`, гейт, cross-review і доказ реплею

- Дописати абзац про `breweryTailSplitRescue` (#933) у `spec.md` між `styleAleSuffixRescue` (#927) та `seriesVariantAbvRescue` (#964).
- Прогнати повний гейт (`npm run typecheck && npm test`), `npm run cross-review -- --author agy`, `replay:links`/`replay:diff` та `wbb_replay_issue`/`replay:issue-diff` для `#933`.