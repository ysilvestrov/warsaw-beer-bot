# План: провідний дескриптор «Flavoured Beer» і пара броварень `x mark ↔ united dutch breweries` у `lookupBeer` (#731)

Спека: `docs/superpowers/specs/2026-12/2026-12-22-x-mark-flavoured-beer-design.md` (змерджена в #1167).
Один PR, три задачі, усі інлайн (3 файли коду + їхні тести + `spec.md`, нових рішень немає — усі ухвалено в спеці).
Ядро й обв’язка не розділяються: обв’язки немає.

## Задача 1 — модульні тести (червоний етап)

- `src/domain/brewery-aliases.test.ts`: додати `x mark` і `united dutch breweries` у `KNOWN_HUBS`, перевірити симетричну пару `x mark <-> united dutch breweries` та не-транзитивність між рукавами (`trio stout` ≠ `x mark`, `x marks the hops` ≠ `united dutch breweries`).
- `src/domain/normalize.test.ts`: додати тести `stripLeadingCategoryDescriptor` для `Flavoured Beer Cannabis`, `Flavoured Beer Mojito`, `Flavoured Beer: Cannabis`, `Piwo Aromatyzowane Wiśnia`, а також `null` для `Flavoured Beer`, `Flavoured Beer IPA`, `Flavoured Beer 12°`, `Cannabis Flavoured Beer`.
- `src/domain/untappd-lookup.test.ts`: додати тести `#731 leading Flavoured Beer strip & X-mark alias` — порятунок `25923` (`Flavoured Beer Cannabis` → `bid 3397548`), послідовний порятунок `25922` (`Flavoured Beer Mojito CAN` → `bid 3397424`) з одним пошуком `"X-mark Mojito"`, одноразовість запиту `"X-mark Nonexistent"` при порожніх результатах, збереження `25924` (`Flavoured Beer Agave CAN` → `bid 6786704`) на `#353`, сумісність з `abv: 5.0` проти `cand.abv: null`, відмова при наявних кандидатах `#353`, відмова за `isAlcoholClassMismatch` / `isDescriptorAbvMismatch`, і відмова для `Flavoured Beer IPA`.
- Перевірити, що нові тести червоні на поточному `main`.

## Задача 2 — реалізація в `brewery-aliases.ts`, `normalize.ts` і `untappd-lookup.ts` (зелений етап)

- `src/domain/brewery-aliases.ts`: додати `['x mark', 'united dutch breweries']` до `ALIAS_PAIRS`.
- `src/domain/normalize.ts`: експортувати `stripLeadingCategoryDescriptor(rawName: string): string | null`.
- `src/domain/untappd-lookup.ts`: додати восьмий параметр `leadingDescriptorRetried = false` у `lookupBeer`, дозволити продовження `#353` коли `retry.candidates.length === 0` (зі збереженням `retry.searchUrls`), і додати зовнішній одноразовий fallback `stripLeadingCategoryDescriptor(strippedDescriptorName ?? name)` зі спільним хелпером перевірки гейтів безпеки та передачею `not_found` у `breweryNoiseTypoRescue`.
- Перевірити `npm test -- src/domain/brewery-aliases.test.ts src/domain/normalize.test.ts src/domain/untappd-lookup.test.ts` (зелені).

## Задача 3 — `spec.md`, гейт, cross-review і доказ реплею

- Оновити `spec.md` поруч із `#353` (`stripDescriptorAndPackaging`) та `ALIAS_PAIRS`.
- Прогнати повний гейт (`npm run typecheck && npm test`), `npm run cross-review -- --author agy`, `replay:links`/`replay:diff` та `wbb_replay_issue`/`replay:issue-diff` для `#731`, запушити гілку через `github_app_git_push` і відкрити PR `Refs #731`.
