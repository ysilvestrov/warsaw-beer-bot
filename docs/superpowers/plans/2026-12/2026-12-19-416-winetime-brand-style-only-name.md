# План: промоція бренда в `name` при залишку із суто загальних слів стилю на WineTime (#416)

Спека: `docs/superpowers/specs/2026-12/2026-12-19-416-winetime-brand-style-only-name-design.md` (змерджена в #1148).
Один PR, три задачі, усі інлайн (точкова зміна в `extension/src/sites/winetime.ts`, тести в `extension/src/sites/winetime.test.ts`, оновлення `spec.md` §6 і `extension/CHANGELOG.md`; нових рішень немає — усі ухвалено в спеці).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — тести промоції бренда й FP-охорони (червоний етап)

- Додати в `extension/src/sites/winetime.test.ts` тести для `#416`:
  - позитивні приклади (`Blanche de Bruxelles`, `Tripel Karmeliet`, `BUD` у `window.initialData.category` та видимий DOM-фолбек без `window.initialData.category`) → `{ brewery: '', name: <brand> }`;
  - точні перевірки карток фікстури `winetime.html`: id `13` (`Pilsner Urquell`) та id `3089` (`Corona Extra`) дають `{ brewery: '', name: 'Pilsner Urquell' }` і `{ brewery: '', name: 'Corona Extra' }`, а решта `27` пивних карток (і `1` `nonBeer`) лишаються незмінними;
  - негативні тести (FP-охорона): `Stella Artois` + `Пиво Stella Artois безалкогольне 0,5 л` лишається `{ brewery: 'Stella Artois', name: 'безалкогольне' }`, а також `темне`, `напівтемне`, `янтарне`, `нефільтроване` і `"світле нефільтроване"` не промотуються з порожнім `brewery`.
- Переконатися, що `cd extension && npm test -- src/sites/winetime.test.ts` червоний на коді `main`.

## Задача 2 — `cleanCardFields` у `extension/src/sites/winetime.ts`

- Винести `VOLUME_RE`, `GENERIC_ONLY_STYLE_RE` і функцію `cleanCardFields(rawTitle, rawBrewery): { brewery: string; name: string }` у `extension/src/sites/winetime.ts`:
  - після зняття `'Пиво'`, `breweryPrefixes(rawBrewery)` і кінцевого `VOLUME_RE` перевіряти `rawBrewery.trim()` і `GENERIC_ONLY_STYLE_RE` (`світле`, `фільтроване`, `пастеризоване`) до прогону `DESCRIPTOR_RE`;
  - при збігу повертати `{ brewery: '', name: rawBrewery.trim() }`, інакше — чинний ланцюжок із незміненим `brewery`.
- Переконатися, що `cd extension && npm test -- src/sites/winetime.test.ts` зелений.

## Задача 3 — `spec.md`, `extension/CHANGELOG.md`, гейт, cross-review і доказ реплею

- Оновити `spec.md` §6 (опис адаптера `winetime`) та додати користувацький запис у `extension/CHANGELOG.md` під `## [Unreleased]`.
- Прогнати повний гейт (`npm run typecheck && npm test` у корені та в `extension/`, включно з `npm run build` в `extension`), `npm run cross-review -- --author agy`, `replay:links`/`replay:diff` та `wbb_replay_issue`/`replay:issue-diff` для `#416`.

