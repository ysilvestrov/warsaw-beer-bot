# План: курований щабель банера серії в `lookupBeer` (#732)

Спека: `docs/superpowers/specs/2026-12/2026-12-03-pinta-series-banner-design.md` (змерджена в #1025).
Один PR, три задачі; усі малі (повний код у плані, ≤ 2 файли плюс тести, без нового рішення), тож
виконуються інлайн (`detent-pr-slicing`, «Inline or dispatch»): автор — агент triage-fixer, субагентів
для імплементації немає. Ядро/обв'язка не розділяються: задач менше чотирьох, і жодна не стоїть на
механізмі, якого ще немає.

Питання 2 спеки (де жити списку) власник не відповів до мерджу; беремо пропозицію автора спеки —
окремий модуль `src/domain/series-banner.ts`, бо семантика інша, ніж у `ALIAS_PAIRS` (знімається
частина рядка, а не пара синонімів).

## Задача 1 — `seriesBannerBrand`

- `src/domain/series-banner.ts`: курований список `SERIES_BANNERS: [RegExp, brand][]`, перший запис —
  PINTA. Вхід складається без діакритики (NFD, без знаків `\p{M}`) і без регістру; шаблон вимагає
  повного збігу: `pinta miesiaca [місяць] [рік] [brewery|browar]`.
- `src/domain/series-banner.test.ts`: позитиви — чотири написання з П4 спеки плюс `Miesiąca` з
  діакритикою; негативи — `PINTA`, `Pinta Brewery`, `Ponta Pinta`, `Browar Zakładowy`, `''`,
  `Miesiaca Brewery`, банер із чужим хвостом (`Pinta Miesiaca Listopad Hop Brewery`).

## Задача 2 — щабель у `lookupBeer`

- `src/domain/untappd-lookup.ts`: одразу після основного циклу драбини, до #664, за умови
  `!headRetried && !descriptorRetried && seenCandidates.length === 0`, для кожної частини
  `brewerySearchParts` з `seriesBannerBrand(part) !== null` — запит `searchQueryLadder(brand, name)[0]`,
  якщо його ще не пробували; результати — через `judge`, брама — проти сирого `brewery`.
- `src/domain/untappd-lookup.series-banner.test.ts`: три приклади спеки (`Aussie 12°`, `Ponga 12°`,
  `Bronco 13°`) з точним bid і точним списком запитів; без регресії (непорожній перший щабель — один
  виклик); банер + дескриптор стилю — щабель до #353, і банер не пробується двічі; банер у колаборації —
  щабель лише для частини з банером; пиво без банера на нулі — жодного запиту бренду.

## Задача 3 — `spec.md`

Одне речення поруч із «Драбина пошукового запиту (#382)» про курований щабель банера серії на нулі.
