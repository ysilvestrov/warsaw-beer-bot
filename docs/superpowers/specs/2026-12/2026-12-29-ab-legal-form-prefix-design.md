# Щабель пошуку без провідного префікса правової форми `AB` у `lookupBeer` (issue #1215)

Дата: 2026-12-29
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ f21280a (author: agy) — 1 findings: 1 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-1215-spec`).

## Для власника

**Мета.** Пиво литовських виробників, яке крамниця записує з провідною правовою формою `AB` (`Akcinė bendrovė`, наприклад `AB Volfas Engelman Brewery / BLANC`), зараз дає нуль кандидатів у пошуку Untappd і лишається без рейтингу на живому крані. Після впровадження, деплою та застосування вердиктів рядок `#1215` (`34005`, зараз на `1` живому крані) знайдеться автоматично і зіллється з `Volfas Engelman — Blanc` (`bid 3777934`), а майбутні картки крамниць із префіксом `AB` також зможуть знаходити виробника без ручних перемапів.

**Що зміниться для тебе.**
- Мердж цього PR затверджує спеку; наступний прогін агента напише код (PR `Refs #1215`), а після його мерджу й деплою закриє `#1215` через `adjudicate` / `apply` і `closeout`.
- Кроків на хості, нових ключів `.env`, міграцій БД і змін у розширенні немає; деплой звичайний (без `[deploy:hold]`).
- Поведінка для всіх пив, чий звичайний пошук уже дає хоч одного кандидата, і для броварень на кшталт `AB Brewery` не змінюється.
- Рішення повністю зворотне відкатом коду; уже записані лінки в `bot.db` не переписуються.

**На чому стоїть рішення.**
- На `origin/main` (`ed6613e3`) жива проба `#1215` не рятує єдиний рядок `34005` (`rowsTotal 1, probed 1, rescued 0, unrescued 1`) `[проба]` (П1).
- `cleanSearchQuery('AB Volfas Engelman Brewery', 'BLANC')` будує `'AB Volfas Engelman BLANC'`, що дає `0` результатів Algolia, тоді як `'Volfas Engelman BLANC'` повертає `Volfas Engelman — Blanc` (`bid 3777934`, `5%`, `6 998` оцінок) `[проба]` (П2).
- Чинний матчер (`relaxedPool` через `breweryAliasContained` і точну назву) уже приймає `3777934` проти сирого `'AB Volfas Engelman Brewery'`, щойно пул містить цього кандидата `[проба]` (П3).
- У зліпку `67 624` пив глобальне видалення `AB` у `LEGAL_FORM_RES` або `BREWERY_NOISE` зачепило б `AB Brewery` (`42492`, чий бренд і є `AB`), `66` злінкованих пив `AB InBev ...` та `2` пива `Brännland Cider AB` `[проба]` (П4).
- Зміна додає новий щабель пошукової драбини `lookupBeer`, тому потребує нового речення в `spec.md` `[вимога власника]` (правило 1 `CLAUDE.md`).

**Ключові рішення.**
1. **Додати в `lookupBeer` одноразовий zero-hit щабель без провідного `AB` (лише після нульових результатів основної драбини й щабля `#732` і лише для зовнішнього виклику).** Відкинуто: додати `ab` у `LEGAL_FORM_RES` або `BREWERY_NOISE` (`src/domain/normalize.ts`) — це зводить `normalizeBrewery('AB Brewery')` до порожнього рядка й змінює ключі та запити для `66` пив `AB InBev ...` і `2` пив `Brännland Cider AB` (П4).
2. **Право-формний щабель змінює лише пошуковий запит (`searchQueryLadder`), а не поле броварні для матчингу, вимикає флагман `bareBrandTarget` і вимагає виживання брендового токена довжиною `≥ 4` після зрізу `AB`.** Матчер судить кандидатів проти сирого `args.brewery` з явно вимкненим `bareBrandTarget` (тож для пар без `AB` в Untappd працює лише точна назва `relaxedPool`, без нечіткого fuzzy або `#487` флагмана), із перевірками алкогольного класу та допуску `ABV_TOLERANCE`. Відкинуто: перезапускати `lookupBeer` із переписаним `args.brewery` без `AB` — це відкриває `strictPool`/fuzzy для довільних пар `'AB X'` ↔ `'X'`.
- **Розглянуто стандартне:** курована пара в `ALIAS_PAIRS` (`ab volfas engelman` ↔ `volfas engelman`) — відкинуто, бо `ALIAS_PAIRS` перевіряє лише браму матчера й не змінює пошуковий запит (`AB Volfas Engelman BLANC` далі дає `0`), а брама `relaxedPool` уже пропускає `Volfas Engelman` (П3).
- **Розглянуто стандартне:** розширити перелік на всі балтійські/скандинавські форми (`UAB`, `SIA`, `OÜ`, `AS`, `A/S`) — відкинуто: на зліпку всі наявні `SIA` броварні (`17` пив `SIA Valmiermuižas Alus`, `SIA Abavas Dārzi`, `SIA “Cido Grupa”`) зареєстровані на Untappd саме з `SIA` і вже злінковані, а жодного іншого zero-candidate орфана з цими префіксами немає (П4).
- **Розглянуто стандартне:** курований пін у `decisions/` для `34005` — відкинуто як основний шлях, бо не усуває промах для нових карток `AB Volfas Engelman`; лишається дешевшим варіантом.

**Що стане гірше.**
- Для броварень із провідним `AB`, чий основний пошук дав `0` результатів, з'являється до одного додаткового запиту Algolia на частину броварні (`searchQueryLadder`).
- При відсутності вхідного `abv` `relaxedPool` теоретично міг би збігтися з іншою броварнею, чия назва вкладається в `AB <назва>` і має ідентичну назву пива (на зліпку таких `AB`-сиріт поза `Volfas Engelman` немає).

**Оцінка.** Власник: не запитувалась (автономна спека). Автор: **S** (один PR до 3 задач: ~30% нормалізація `stripLeadingLegalFormPrefix`, ~50% щабель у `lookupBeer` + `spec.md`, ~20% тести й реплей). Дешевший варіант (**XS**): курований пін рядка `34005` → `3777934` без зміни коду (втрачає автоматичний пошук майбутніх пив `AB Volfas Engelman`).

**Питання до власника.**
1. Яка твоя оцінка розміру зміни (`XS`–`XL`) для фіксації в спеці?

---

## 1. Проби

### П1. Жива проба `#1215` на `origin/main` (`ed6613e3`)
Зліпок: `fileSha256` `7eed120cad26698623064f5b65773e9732a599ae2287383bf90a2514f7ea1327`, `builtAt` `2026-12-29T07:03:54.078Z`.
```json
{"issue":1215,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":9,"snapshotSchemaVersion":55,"codeSchemaHead":55,"schemaMismatch":false}
```
Рядок `34005`: `AB Volfas Engelman Brewery` / `BLANC`, `abv: 5.0`, `match_links`: `BLANC 12,5°`, живих кранів: `1`.

### П2. Живі запити пошуку через `data_agent_search`
- Запит `"AB Volfas Engelman BLANC"` → `results: []` (`0` кандидатів).
- Запит `"Volfas Engelman BLANC"` → `8` кандидатів; перший запис `bid 3777934`, `Volfas Engelman — Blanc`, `abv: 5`, `Wheat Beer - Witbier / Blanche`, `rating_count: 6998`.

### П3. Офлайн-проба `lookupBeer` на коді `origin/main` (`ed6613e3`)
Запуск `probe-1215.ts` проти пулу з П2:
- `cleanSearchQuery('AB Volfas Engelman Brewery', 'BLANC')` → `'AB Volfas Engelman BLANC'`
- `normalizeBrewery('AB Volfas Engelman Brewery')` → `'ab volfas engelman'`
- `breweryAliasesMatch` (`strictPool`) → `false`; `breweryAliasContained` (`relaxedPool`) → `true`
- `lookupBeer({ brewery: 'AB Volfas Engelman Brewery', name: 'BLANC', abv: 5.0, search: () => blancPool })` → `matched` `3777934`.

### П4. Скан `67 624` пив зліпка щодо токена `AB` та інших правових форм
- У `beers` рівно `73` записи містять токен `AB` у полі `brewery`:
  - `66` — `AB InBev Efes` / `AB InBev Efes Ukraine` / `AB InBev Belgium` (усі злінковані);
  - `2` — `Brännland Cider AB` (`5671`, `46141` — обидва злінковані);
  - `1` — `AB Brewery` (`42492`, `Pumpkin Beer`, `untappd_id: 3506828` — `AB` є єдиним брендовим токеном);
  - `4` — `AB Volfas Engelman` / `AB Volfas Engelman Brewery` (усі 4 — орфани: `34005` у `#1215`, `25685`, `366`, `68085`).
- Серед усіх живих орфанів із `candidates_count = 0` префікси/суфікси `AB`, `UAB`, `AS`, `SIA`, `OÜ`, `A/S`, `SA`, `GmbH`, `Ltd`, `LLC` трапляються лише у згаданих 4 рядках `AB Volfas Engelman`. Усі `17` рядків із префіксом `SIA ` у `beers` уже злінковані з Untappd.

---

## 2. Дизайн

1. **Хелпер `stripLeadingLegalFormPrefix(part: string): string | null` у `src/domain/normalize.ts`:**
   - Скінченний перелік провідних правових форм: `LEADING_LEGAL_FORM_PREFIXES = ['ab']`.
   - Після `part.trim()` перевіряє збіг із початковим окремим токеном із переліку (без урахування регістру) і непустим залишком (`/^ab\s+(.+)$/iu` після `canonicalizeBreweryBrand` або над сирим `part`).
   - Вимагає, щоб у `normalizeBrewery(stripped)` лишався хоча б один токен довжиною `≥ 4` (`survivingTokens.some((t) => t.length >= 4)`). Для `'AB Brewery'` `normalizeBrewery('Brewery') === ''` → повертає `null`.
   - `normalizeBrewery`, `cleanSearchQuery`, `LEGAL_FORM_RES` і `BREWERY_NOISE` не змінюються.

2. **Zero-hit щабель у `lookupBeer` (`src/domain/untappd-lookup.ts`):**
   - Розташовується одразу після щабля банера серії (`#732`) і до ретраїв `#664`/`#271`/`#353`/`#731`, за умови зовнішнього виклику (`!headRetried && !descriptorRetried && !noiseTypoRetried`) і порожнього звичайного пошуку (`nothingFound()`, тобто без небанерних кандидатів).
   - Для кожної частини `part` із `parts`, де `stripLeadingLegalFormPrefix(part)` повертає непорожній `stripped`:
     - будує запит `searchQueryLadder(stripped, name)[0]` (пропускає, якщо вже є в `triedQueries`);
     - додає URL у `triedUrls`, результати — у `seenCandidates` і в окремий лічильник відхилених кандидатів (як `bannerSeen` у `#732`), щоб відхилений кандидат залишався свідченням для триажу й не вимикав подальші ретраї назви `#664`/`#271`/`#353`/`#731`;
     - викликає `matchAgainst(results, false)` / `judge(results, { allowBareBrandFlagship: false })` (брама броварні судить проти сирого `args.brewery`, а стадія `#487` `bareBrandTarget` на цьому щаблі явно вимкнена; нечіткі стадії `Stage 2a.5` і `Stage 2b` працюють лише на `strictPool`, отже для пар `'AB X'` ↔ `'X'` спрацьовує лише точний збіг назви в `relaxedPool`);
     - при `outcome.kind === 'matched'` додатково перевіряє `!isAlcoholClassMismatch(abv, identityName, outcome.result)`, `!isDescriptorAbvMismatch(abv, outcome.result.abv)` та, якщо відомий вхідний `abv` і позитивний `outcome.result.abv`, узгодженість у межах `ABV_TOLERANCE` (або обидва `≤ 0.7`); якщо охорони не пройдено — продовжує цикл (так само, як у `#732`/`#664`);
     - при `outcome.kind === 'not_found'` (нерозв'язана нічия) завершує `lookupBeer` із `not_found`.

3. **Оновлення `spec.md`:**
   - Додати абзац «Щабель провідної правової форми (#1215)» поруч зі щаблем банера серії (`#732`), зафіксувавши незмінність `normalizeBrewery`, `cleanSearchQuery`, `LEGAL_FORM_RES` і `/match`, а також вимкнення `bareBrandTarget` на цьому щаблі.

---

## 3. Тести й перевірка

- Юніт-тести `stripLeadingLegalFormPrefix` (`src/domain/normalize.test.ts`):
  - `'AB Volfas Engelman Brewery'` → `'Volfas Engelman Brewery'`;
  - `'ab Volfas Engelman'` → `'Volfas Engelman'`;
  - `'AB Brewery'` → `null` (`normalizeBrewery('Brewery') === ''`);
  - `'AB Co'` → `null` (немає брендового токена довжиною `≥ 4`);
  - `'Brännland Cider AB'` → `null` (лише провідний префікс);
  - `'Volfas Engelman Brewery'` → `null`.
- Юніт-тести `lookupBeer` (`src/domain/untappd-lookup.test.ts`):
  - `AB Volfas Engelman Brewery / BLANC @5.0`: запит `'AB Volfas Engelman BLANC'` дає `0`, наступний запит `'Volfas Engelman BLANC'` повертає `3777934`, результат `matched` `3777934`;
  - регресія `bareBrandTarget`: `AB Northstar / Northstar @5.0` (коли `'AB Northstar Northstar'` дає `0`, а `'Northstar'` повертає `Northstar — Golden Harvest @5.0` з `5 000` оцінок) → `not_found`, флагман без точного збігу назви не приймається;
  - кандидат з іншим алкогольним класом або ABV поза `ABV_TOLERANCE` (напр. `5.0%` vs `0.0%` чи `7.0%`) відхиляється;
  - `AB Brewery / Pumpkin Beer`: при нульових результатах додаткового запиту `'Pumpkin Beer'` немає;
  - `AB InBev Efes Ukraine / ...`, коли перший запит уже повернув кандидата (навіть відхиленого): щабель не запускається;
  - відхилений кандидат право-формного щабля лишається у `candidates` і не вимикає подальший ретрай `#353`.
- Повний гейт (`npm run typecheck && npm test`), `replay:links`/`replay:diff` (частина 1) та `replay:issue-diff` для `#1215` (частина 2) на фінальному коміті PR.

---

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Зрізання `AB` на запиті знаходить `Volfas Engelman — Blanc` (`3777934`) для `#1215` | `beers.untappd_id` після `lookupBeer` | Живий пошук П2 + офлайн-проба П3 (`relaxedPool` + ABV `5.0 == 5.0`) + майбутній `replay:issue-diff` | сильна |
| `AB Brewery`, `AB InBev ...`, `Brännland Cider AB` і вже злінковані пива не змінюються | Властивість коду + тести + `replay:diff` | `normalizeBrewery`/`cleanSearchQuery` не змінені; умова `nothingFound()`; гард довжини токена `≥ 4` (П4) | сильна |
| Право-формний щабель не матчить без точної назви (`bareBrandTarget` вимкнено) | Код `judge(..., { allowBareBrandFlagship: false })` + регресійний тест `AB Northstar` | Пряме вимкнення `#487` на щаблі та тест проти неточного флагмана | сильна |
| Відхилені кандидати щабля не ламають `#664`/`#271`/`#353` | `lookupBeer` тест | Ізольований лічильник `nothingFound()` (як `bannerSeen` у `#732`) | сильна |

---

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [3][6] Виклик `judge(results)` із сирим `args.brewery` не вимикає флагман `bareBrandTarget` (`#487`), тож `AB Northstar / Northstar` міг би прийняти `Northstar — Golden Harvest` із `relaxedPool` без точного збігу назви | виправлено | Перевірено `src/domain/untappd-lookup.ts` (`!noiseTypoRetried && bareBrandTarget`): у §2 і «Ключових рішеннях» явно зафіксовано `allowBareBrandFlagship: false` на цьому щаблі, а в §3 додано регресійний тест `AB Northstar / Northstar @5.0` vs `Northstar — Golden Harvest` |
