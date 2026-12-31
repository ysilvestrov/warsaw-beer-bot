# План: ретрай перекладу стилю при нульових результатах, згортання `ß` → `ss` і `Hefe-Weizen` у `lookupBeer` (#1216)

Спека: `docs/superpowers/specs/2026-12/2026-12-29-style-translation-zero-hit-and-hefeweizen-design.md` (змерджена в #1222).
Один PR, три задачі, усі інлайн (`normalize.ts`, `style-identity.ts`, `untappd-lookup.ts` + 3 тестові файли + `spec.md`, без нових рішень).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — модульні тести в `normalize.test.ts`, `style-identity.test.ts` і `untappd-lookup.test.ts` (червоний етап)

- У `src/domain/normalize.test.ts` додати тести `#1216`:
  - `baseNormalize` і `normalizeName` згортають `ß` та `ẞ` у `ss` (`Erdinger Weißbier` -> `erdinger weissbier`, `STRAẞE` -> `strasse`);
  - `cleanSearchQuery` і `searchQueryLadder` зберігають сирі токени (`Erdinger Weißbier` -> `Erdinger Weißbier`) та дедуплікують `Weiß` поруч із `Weiss` у броварні.
- У `src/domain/style-identity.test.ts` додати тести `#1216`:
  - `styleTranslationGroup` повертає `hefeweizen` для `Hefe-Weizen`, `Weißbier / Hefe-Weizen` і `Erdinger Hefe-Weizen`;
  - негативні кейси (`White+`, `White +`, `Wit+`, `White#2`, `White beer`, `Hefe Dunkel`, `Hefe-Weizen Leicht`, `Hefe-Weizen (2024)`, `Hefe-`) повертають `null`.
- У `src/domain/untappd-lookup.test.ts` додати блок `#1216`:
  - рятує `37340` (`Erdinger Brewery / Erdinger Pszeniczne 12.4°`, `5.3%`) через запити `['Erdinger Pszeniczne', 'Erdinger Weissbier', 'Erdinger Weizen', 'Erdinger Hefeweizen']` в об'єднаному пулі з `bid 7420`, навіть коли сумарно > 15 унікальних `bid`, але кожна сторінка `< 15`;
  - рятує `bid 7420` без `brewery_alias` через `leadingRun('erdinger weissbrau', 'erdinger')`;
  - не запускає zero-hit ретрай при `abv: null`, `abv <= 0`, колабі (`parts.length > 1`), непорожній першій відповіді або кваліфікованій назві (`Pszeniczne IPA`);
  - відмовляє, коли будь-яка відповідь ретраю має `>= ALGOLIA_HITS_PER_PAGE` (`15`), при колізії `2` різних `bid` у межах `ABV_TOLERANCE` (`Волинський Бровар` `Weizen` vs `Hefe-Weizen` @ `4.9%`), або при суперечності стилю/алкогольного класу (`Dunkelweizen`, `0.4%`);
  - повертає `blocked` / `transient` при помилці пошуку в ретраї.
- Переконатися, що тести червоні на `origin/main`.

## Задача 2 — `stripDiacritics`, `styleTranslationGroup`, `styleTranslationRescue`, zero-hit ретрай і `spec.md`

- У `src/domain/normalize.ts` додати `.replace(/ß/g, 'ss').replace(/ẞ/g, 'SS')` у `stripDiacritics`.
- У `src/domain/style-identity.ts` оновити `styleTranslationGroup`: дозволити `/^\p{L}+(?:-\p{L}+)*$/u`, звіряти розкладені `baseNormalize(tok)` з `cleanTokens`, розпізнавати точну послідовність `['hefe', 'weizen']` як `hefeweizen`.
- У `src/domain/untappd-lookup.ts`:
  - додати формування `candBreweryForms` (`candBreweryNorm`, сумісні `brewery_alias`, `inputBreweryNorm` при `leadingRun`) у `styleTranslationRescue` для перевірки прямого збігу, явних аліасів і `styleTranslationGroup`;
  - додати параметр `checkTruncation` в `matchAgainst`/`judge` і zero-hit ретрай перекладу стилю для `parts.length === 1`, `abv > 0`, `!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`, `nothingFound()` із фінітною таблицею `STYLE_RETRY_TERMS` (до 3 запитів) і оцінкою унікального за `bid` об'єднаного пулу за один прохід.
- Оновити `spec.md` поруч із `#843` і згадками `baseNormalize`.
- Перевірити `npm test -- src/domain/normalize.test.ts src/domain/style-identity.test.ts src/domain/untappd-lookup.test.ts`.

## Задача 3 — гейт, cross-review і доказ реплею

- Закомітити зміни, перевірити актуальність `origin/main` і прогнати `npm run typecheck && npm test`.
- Прогнати `npm run cross-review -- --author agy`, розібрати можливі знахідки.
- На фінальному коміті зібрати `replay:links` / `replay:diff` та `wbb_replay_issue` / `replay:issue-diff` для `#1216`, перевірити захищені шляхи, запушити гілку через `github_app_git_push` і відкрити PR (`Refs #1216`).
