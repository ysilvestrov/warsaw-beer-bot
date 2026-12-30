# План: щабель пошуку без провідного префікса правової форми `AB` у `lookupBeer` (#1215)

Спека: `docs/superpowers/specs/2026-12/2026-12-29-ab-legal-form-prefix-design.md` (змерджена в #1219).
Один PR, три задачі, усі інлайн (2 файли коду + 2 тестові файли + `spec.md`, без нових рішень).
Ядро й обв'язка не розділяються: обв'язки немає.

## Задача 1 — модульні тести в `src/domain/normalize.test.ts` і `src/domain/untappd-lookup.test.ts` (червоний етап)

- У `src/domain/normalize.test.ts` додати тести `stripLeadingLegalFormPrefix`:
  - `'AB Volfas Engelman Brewery'` -> `'Volfas Engelman Brewery'`;
  - `'ab Volfas Engelman'` -> `'Volfas Engelman'`;
  - `'AB Brewery'` -> `null`, `'AB Co'` -> `null`, `'AB Foo'` -> `null`, `'Brännland Cider AB'` -> `null`, `'Volfas Engelman Brewery'` -> `null`, `''` -> `null`, `'AB'` -> `null`;
  - фіксація незмінності `normalizeBrewery` та `cleanSearchQuery`.
- У `src/domain/untappd-lookup.test.ts` додати блок `#1215`:
  - приклад `34005` (`AB Volfas Engelman Brewery / BLANC @5.0` -> `3777934`);
  - регресія `bareBrandTarget`: `AB Northstar / Northstar @5.0` vs `Northstar — Golden Harvest @5.0` -> `not_found`;
  - охорони алкогольного класу й ABV (`5.0%` vs `0.0%` Non-Alcoholic і `7.0%`);
  - відсутність додаткового запиту для `AB Brewery / Pumpkin Beer` і при непорожній відповіді першого запиту (`AB InBev Efes Ukraine`);
  - відхилений кандидат щабля лишається у `candidates` і не вимикає подальший ретрай `#353`;
  - нерозв'язана нічия на щаблі є термінальною й не запускає `#353`.
- Переконатися, що тести червоні на `origin/main`.

## Задача 2 — `stripLeadingLegalFormPrefix`, щабель у `lookupBeer` і `spec.md`

- У `src/domain/normalize.ts` додати `LEADING_LEGAL_FORM_PREFIXES = ['ab']` і `stripLeadingLegalFormPrefix(part: string): string | null`, не змінюючи `normalizeBrewery`, `cleanSearchQuery`, `LEGAL_FORM_RES` і `BREWERY_NOISE`.
- У `src/domain/untappd-lookup.ts` додати опцію `allowBareBrandFlagship = true` до `matchAgainst` та `judge` і zero-hit щабель `#1215` одразу після `#732` із `judge(results, { allowBareBrandFlagship: false })`, охоронами алкогольного класу та `ABV_TOLERANCE` (або обидва `<= 0.7`) та окремим лічильником `legalFormSeen` для `nothingFound()`.
- Оновити `spec.md` поруч із `#732`, зафіксувавши щабель `#1215` і незмінність `normalizeBrewery`, `cleanSearchQuery`, `LEGAL_FORM_RES`, `/match`.
- Перевірити `npm test -- src/domain/normalize.test.ts src/domain/untappd-lookup.test.ts`.

## Задача 3 — гейт, cross-review і доказ реплею

- Закомітити зміни, перевірити актуальність `origin/main` і прогнати `npm run typecheck && npm test`.
- Прогнати `npm run cross-review -- --author agy`, розібрати можливі знахідки.
- На фінальному коміті зібрати `replay:links` / `replay:diff` та `wbb_replay_issue` / `replay:issue-diff` для `#1215`, перевірити захищені шляхи, запушити гілку через `github_app_git_push` і відкрити PR (`Refs #1215`).
