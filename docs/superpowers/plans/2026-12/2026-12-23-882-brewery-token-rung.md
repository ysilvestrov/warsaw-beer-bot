# План: щабель одного токена пивоварні в `lookupBeer` (#882)

Спека: `docs/superpowers/specs/2026-12/2026-12-22-brewery-token-rescue-design.md` (змерджена в #1165).
Один PR, три задачі, усі інлайн: два файли коду (`src/domain/normalize.ts`, `src/domain/untappd-lookup.ts`)
плюс їхні тести й `spec.md`; нових рішень немає — усі ухвалено в спеці. Ядро й обв'язка не
розділяються: обв'язки немає.

## Задача 1 — `breweryBrandTokens` у `src/domain/normalize.ts`

- Винести з `buildSearchQuery` очистку поля пивоварні (`cleanBreweryForQuery`) і цикл брендових токенів
  (`queryBrandTokens`), щоб правило не дублювалось; `buildSearchQuery` користується ними без зміни
  поведінки.
- Експортувати `breweryBrandTokens(part)` = токени `queryBrandTokens` зі згорткою `foldToken`.
- Тести в `src/domain/normalize.test.ts`: `Reden Chorzów Brewery` → `["Reden","Chorzów"]`,
  `Mini Browar Reden Brewery` → `["Mini","Reden"]`, `Reden Brewery` → `["Reden"]`, `Browar Brewery` → `[]`,
  `''` → `[]`, кирилична пивоварня → `[]`; для перших трьох — ті самі терміни, що в `cleanSearchQuery(part, '')`.

## Задача 2 — щабель у `lookupBeer` (`src/domain/untappd-lookup.ts`)

- Тести спершу (`src/domain/untappd-lookup.brewery-token.test.ts`), червоні на `main`: обидва рядки #882,
  правило згоди (два `bid` → `not_found`; `Mini Browar` першим не виграє), ABV відомий з обох боків і в
  допуску (межа рівно `ABV_TOLERANCE`), одна брендова лексема — без щабля, токени коротші за 4 — без
  запиту, три токени — не більше двох запитів, перший запит з кандидатами — без щабля, ретрай #271 після
  відхилених кандидатів щабля, ізоляція від термінальних порятунків (контроль `UTH` → `UHT` під
  однотокенною пивоварнею), ретрай описки шуму #483 щабля не повторює, безалкогольний вхід.
- Щабель одразу після `nothingFound` (після #732), умова `!headRetried && !descriptorRetried &&
  !noiseTypoRetried && nothingFound()`; суддівство `matchAgainst` з вимкненим флагманом #487 і
  збереженими/відновленими `lastStrictPool`, `lastTie`, `lastIdentityHitBids`; кандидати — у
  `rungCandidates`, які додаються лише до `candidates` підсумкових `not_found` (`withRungEvidence`).
- Наявні тести з точними списками запитів (#732, #664, #483) дістають запити щабля — це ціна, яку
  спека називає в «Що стане гірше»; результати цих тестів не змінюються.

## Задача 3 — `spec.md`, гейт, рев'ю, доказ реплею

- Абзац «Щабель одного токена пивоварні (#882)» після абзацу #732; речення про «перше слово пивоварні»
  в абзаці #732 замінюється посиланням на новий щабель.
- Гейт (`scripts/cloud-agent/gate.sh`), cross-review, окремий рецензент, `replay:diff` і
  `replay:issue-diff` для #882 на остаточному коміті (`docs/agent/triage-fixer.md`, розділи 5–8).
