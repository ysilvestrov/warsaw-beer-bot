# Ретрай перекладу стилю при нульових результатах, згортання `ß` → `ss` і `Hefe-Weizen` у `lookupBeer` (issue #1216)

Дата: 2026-12-29
Статус: чернетка
Spec-review: pending

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-1216-spec`).

## Для власника

**Мета.** Пшеничне пиво, яке магазин називає польським словом стилю (`Erdinger Pszeniczne 12.4°`, `5.3%`), зараз дає нуль результатів у пошуку Untappd і лишається без рейтингу на живому крані, хоча канонічний запис існує (`Erdinger Weissbräu — Erdinger Weißbier / Hefe-Weizen`, `bid 7420`, `5.3%`). Після реалізації, деплою та застосування вердиктів рядок `#1216` (`37340`, зараз на `1` живому крані) автоматично знайдеться й зв'яжеться з `bid 7420`, а майбутні пшеничні чи вітові сирітські рядки з локальною назвою стилю не застрягатимуть на порожньому пошуку.

**Що зміниться для тебе.**
- Мердж цього PR затверджує спеку; наступний прогін агента реалізує фікс (PR `Refs #1216`), а після його мерджу й деплою закриє `#1216` через `adjudicate` / `apply` і `closeout`.
- Кроків на хості, нових ключів `.env`, міграцій БД і змін у розширенні немає; деплой звичайний (без `[deploy:hold]`).
- `baseNormalize` починає згортати німецьку `ß` / `ẞ` у `ss` скрізь (відтак і в `/match`), узгоджуючи написання на кшталт `Weißbier` і `Weissbier` (це також наближає розв'язання `#1108`).
- У `lookupBeer` з'являється обмежений zero-hit ретрай канонічними стильовими термами (до `3` додаткових запитів лише для чистих стильових рядків із `abv > 0`, де звичайний пошук повернув `0` кандидатів).
- Поведінка для безалкогольних і без-ABV рядків (`#1142`) та для рядків, які вже знаходять бодай одного кандидата, не змінюється (крім згортання `ß` → `ss` у нормалізації); уже збережені лінки в `bot.db` не переписуються.

**На чому стоїть рішення.**
- На поточному `origin/main` (`4e3d628e`) жива проба `#1216` пробує єдиний рядок `37340` і не рятує його (`rowsTotal 1, probed 1, rescued 0, unrescued 1`) `[проба]` (П1).
- Первинний запит `'Erdinger Pszeniczne'` дає `0` результатів Algolia, голий `'Erdinger'` дає обрізану сторінку `15` (`ALGOLIA_HITS_PER_PAGE`, що блокує `styleTranslationRescue`), тоді як `'Erdinger Weissbier'` повертає `5` і `'Erdinger Hefeweizen'` — `3` необрізані результати з `bid 7420` (`Erdinger Weißbier / Hefe-Weizen`, `5.3%`, `423 775` оцінок) `[проба]` (П2).
- Навіть із `bid 7420` у пулі чинний `styleTranslationRescue` відмовляє з трьох причин: `stripDiacritics` не згортає `ß` → `ss`, `styleNameIdentity` зрізає лише `Erdinger Weissbräu` (не `erdinger` з `brewery_alias` / префікса), а `styleTranslationGroup` відхиляє двослівне `'hefe weizen'` і дефісне `'Hefe-Weizen'` `[проба]` (П3).
- У локальному зліпку `67 624` пив лише `80` записів (і `2` `match_links`) містять `ß`, а серед `397` живих сиріт без кандидатів із `abv > 0` лише `5` (`1.3%`) мають `styleTranslationGroup !== null`; серед `175` злінкованих пив обох груп знайдено `1` колізію в межах `ABV_TOLERANCE` (`Волинський Бровар`: `Weizen` і `Hefe-Weizen` при `4.9%`) `[проба]` (П4).
- Зміна додає новий zero-hit щабель пошуку в `lookupBeer` (чинний `spec.md` прямо каже «без нових пошуків» для `#843`) і змінює `baseNormalize` для всіх даних, тому вимагає повного циклу `[вимога власника]` (правила 1 і 2 `CLAUDE.md`).

**Ключові рішення.**
1. **Згортати `ß` / `ẞ` → `ss` у `stripDiacritics` (`baseNormalize`, `src/domain/normalize.ts`).** Відкинуто: локальна заміна лише в `style-identity.ts` — вона дублювала б орфографічне згортання й лишала б асиметрію `Weißbier` vs `Weissbier` у `nameIdentity` та `/match` (П4). Зміна впливає на нормалізацію назв і броварень; у пошуку `buildSearchQuery` токен зберігає сире написання.
2. **Додати в `lookupBeer` zero-hit ретрай канонічними стильовими термами групи (`Weissbier`, `Weizen`, `Hefeweizen` для `hefeweizen`; `Witbier`, `Blanche`, `White` для `witbier`) замість голого запиту броварні.** Розглянуто стандартне: голий запит броварні (`'Erdinger'`) — відкинуто, бо для великих броварень він упирається в межу `ALGOLIA_HITS_PER_PAGE` (`15`), яка вимикає `styleTranslationRescue` (П2). Відкинуто: міняти `cleanSearchQuery` / `searchQueryLadder` для всіх назв із `Pszeniczne` — це надіслало б зайвий чи хибний терм на змішаних назвах (`Książęce Złote Pszeniczne`).
3. **Дозволити в `styleTranslationGroup` дефісні літерні токени (`Hefe-Weizen`) і сталу двотокенну фразу `'hefe weizen'`, не чіпаючи `STYLE_WORDS` і не приймаючи пробілових багатослівних описів як `'white beer'`.** Відкинуто: додавати `'hefe'` як самостійне слово до `STYLE_TRANSLATION_GROUPS` — це прийняло б неповні назви на кшталт `Hefe` або `Hefe Dunkel` за відсутності іншого слова.
4. **Знімати в `styleTranslationRescue` перевірений префікс/псевдонім броварні кандидата (`result.brewery_alias`, що збігається з `inputBreweryAliases`, або `inputBreweryNorm` як `leadingRun` від `candBreweryNorm`).** Відкинуто: зрізати будь-яке окреме перше слово `candBreweryNorm` — для двослівних броварень на кшталт `White Brewery` це могло б зрізати слово `white` з назви.

**Що стане гірше.**
- Кожен чистий стильовий сирота з `abv > 0` і нулем кандидатів витрачатиме до `3` додаткових запитів Algolia за один прогін (`5` таких сиріт у поточному зліпку).
- Якщо на Untappd існує броварня, яка має два різні сорти тієї самої групи з однаковим ABV під різними словами стилю (`Weizen` і `Hefe-Weizen`, як `Волинський Бровар` у П4), ретрай, що зупиняється на першому непорожньому запиті, може побачити лише один із двох сортів і пов'язати їх замість відмови; водночас у межах одного пулу (як `Erdinger`) правило єдиного `bid` продовжує діяти.
- Згортання `ß` → `ss` у `baseNormalize` стосується всіх `80` записів з `ß` у каталозі та `/match`; безпечність для живих лінків перевірятиме `replay:diff` у PR фіксу.

**Оцінка.** Власник: не запитувалась (відкритий PR спеки). Автор: S (`1` PR з кодом, ~4 файли: `normalize.ts`, `style-identity.ts`, `untappd-lookup.ts`, `spec.md` + тести; розподіл: `baseNormalize` й `style-identity` ~35%, zero-hit ретрай і зріз псевдоніма в `untappd-lookup.ts` ~45%, тести й `spec.md` ~20%). Дешевший варіант (XS): ручний пін `37340 → 7420` — прибирає лише конкретний рядок `#1216`, лишаючи дефект для майбутніх `Pszeniczne` / `Weißbier` / `Hefe-Weizen` записів і не розблоковуючи згортання `ß` → `ss`.

**Питання до власника.**
1. Яка твоя оцінка розміру цієї зміни (XS–XL)?
2. Чи погоджуєшся на згортання `ß` / `ẞ` → `ss` глобально в `stripDiacritics` (`baseNormalize`), а не лише локально в `style-identity.ts`?
3. Чи прийнятна зупинка zero-hit ретраю на першому непорожньому запиті групи (`Weissbier` → `Weizen` → `Hefeweizen`), враховуючи виявлений у П4 ризик для броварень із двома окремими сортами `Weizen` і `Hefe-Weizen` однакового ABV?

---

## 1. Проби

### П1. Жива проба `#1216` на `origin/main` (`4e3d628e`)
- `wbb_replay_issue` (`--issue 1216 --max-rows 8 --calls-per-row 8`, зліпок `fileSha256` `919612712227291a2785668855d69f58e5bae2f40469c235ffed06115807c814`, `builtAt` `2026-12-29T14:03:57.345Z`):
  - `{"issue":1216,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":8,"snapshotSchemaVersion":55,"codeSchemaHead":55,"schemaMismatch":false}`
- Рядок `37340` (`Erdinger Brewery` / `Erdinger Pszeniczne 12.4°`, `abv: 5.3`, `style: "Pszeniczne piwo"`) зараз наливається в пабі `Academus Cafe` (`2026-12-29T12:24:21.145Z`).

### П2. Живі запити Algolia (`data_agent_search`)
- `'Erdinger Pszeniczne'` → `results: []` (`0` кандидатів).
- `'Erdinger'` → `15` результатів (`>= ALGOLIA_HITS_PER_PAGE`, обрізана сторінка, що виставляє `refusedTruncatedPage = true` у `judge()`); містить `bid 7420` і `bid 21190` (`Erdinger Kristall`, `5.3%`).
- `'Erdinger Weissbier'` → `5` результатів (`< 15`):
  - `bid 7420`: `Erdinger Weissbräu` — `Erdinger Weißbier / Hefe-Weizen`, `style: "Wheat Beer - Hefeweizen"`, `abv: 5.3`, `brewery_alias: ["erdinger brewery", "erling brauerei"]`, `rating_count: 423775`;
  - `bid 8697`: `Erdinger Dunkel`, `5.3%`; `bid 32887`: `Erdinger Alkoholfrei`, `0.4%`; `bid 20157`: `Erdinger Oktoberfest / Festweiße`, `5.7%`; `bid 6749651`: `Erdinger Weißbier / Hefe-Weizen 4.7`, `4.7%`.
- `'Erdinger Weizen'` → `10` результатів (`< 15`), містить `bid 7420`.
- `'Erdinger Hefeweizen'` → `3` результати (`< 15`): `bid 7420`, `bid 8697`, `bid 6822573` (`Erdinger Hefeweizen 0.0`, `abv: null`).
- Для порівняння не-німецької броварні (`#843`): `'Primator Weissbier'` → `1` результат (`bid 30947` `Primátor — Weizen`, `4.8%`); `'Primator Weizen'` → `4` результати включно з `bid 30947`.

### П3. Перевірка коду `styleTranslationGroup` і `styleTranslationRescue`
- `styleTranslationGroup('Erdinger Pszeniczne 12.4°', 'erdinger')` → `'hefeweizen'` (вхід валідний).
- На `bid 7420` (`Erdinger Weißbier / Hefe-Weizen`, `brewery_name: 'Erdinger Weissbräu'`):
  1. `stripDiacritics` (`src/domain/normalize.ts`) не замінює `ß`/`ẞ` → `'weißbier'` не зводиться до `'weissbier'`.
  2. `candBreweryNorm = normalizeBrewery('Erdinger Weissbräu')` = `'erdinger weissbrau'`, тому `stripBreweryFromName('erdinger weißbier hefe weizen', 'erdinger weissbrau')` не знімає `'erdinger'` (хоч `'erdinger brewery'` є в `result.brewery_alias`, а `'erdinger'` — префікс `candBreweryNorm`).
  3. `survivingRawNameTokens` повертає `'Hefe-Weizen'` одним токеном (`1` токен проти `2` у `cleanTokens` `'hefe'`, `'weizen'`), а `/^\p{L}+$/u` відхиляє дефіс `-`, і `'hefe'` відсутнє в `STYLE_TRANSLATION_GROUPS`.

### П4. Скан каталогу `snapshot.db` (`fileSha256` `91961271…`)
- `beers` із `ß` або `ẞ`: `80` записів; `match_links`, де кран або канонічне пиво містить `ß`: `2` лінки (`381` → `30632` `Erdinger Weißbier / Hefe-Weizen`; `26736` → `11145` `Paulaner Hefe-Weißbier Dunkel / Weissbier Dunkel`).
- Симульований скан `styleTranslationGroup` (зі згортанням `ß` → `ss`, підтримкою `hefe weizen` і зрізом бренд-префікса) по всіх злінкованих пивах каталогу: `175` пив у `169` бакетах `(breweryNorm, group)`. У `168` бакетах — `0` колізій у межах `ABV_TOLERANCE`; знайдено `1` пару-колізію в `волинськии бровар|hefeweizen`: `bid 1896077` (`Weizen`, `4.9%`) та `bid 2396147` (`Hefe-Weizen`, `4.9%`).
- Живі орфани з `abv > 0`, `candidates_count = 0` і `styleTranslationGroup !== null`: `5` із `397` (`1.3%`): `31355`, `32648`, `37340` (`#1216`), `68033`, `68866`.

---

## 2. Дизайн

1. **Згортання `ß` / `ẞ` → `ss` у `stripDiacritics` (`src/domain/normalize.ts`):**
   - Додати `.replace(/ß/g, 'ss').replace(/ẞ/g, 'SS')` у `stripDiacritics` поруч із `.replace(/ł/g, 'l').replace(/Ł/g, 'L')`.
   - Оскільки `baseNormalize` викликає `.toLowerCase()`, обидва символи дають `'ss'`. `buildSearchQuery` використовує `stripDiacritics` лише для `foldToken`/`unicodeFoldToken` (перевірка довжини й дедуп), залишаючи сирі токени запиту незмінними.

2. **Підтримка `'hefe weizen'` і дефісних чистих стилів у `styleTranslationGroup` (`src/domain/style-identity.ts`):**
   - У `styleTranslationGroup(rawName, breweryNorm)`:
     - Перевірка сирих токенів `rawTokens = survivingRawNameTokens(rawName, breweryNorm)`: кожен токен має відповідати `/^\p{L}+(?:-\p{L}+)*$/u` (літери або слова з внутрішнім дефісом, але без `+`, `#`, цифр — отже `White+`, `White +`, `Wit+`, `White#2` лишаються `null`), а розкладені `baseNormalize(tok).split(' ').filter(Boolean)` по всіх `rawTokens` мусять поелементно дорівнювати `cleanTokens`.
     - Розбір `cleanTokens` зліва направо: крім однослівних входжень `STYLE_TRANSLATION_GROUPS`, розпізнавати точну пару послідовних токенів `['hefe', 'weizen']` як групу `'hefeweizen'`. Усі токени назви мусять повністю належати до однієї групи (отже `'Hefe Dunkel'`, `'Weizen Bock'`, `'White beer'` повертають `null`).

3. **Зняття перевіреного псевдоніма/префікса броварні кандидата в `styleTranslationRescue` (`src/domain/untappd-lookup.ts`):**
   - Для кандидата `result` у `strictPool` крім `candBreweryNorm = normalizeBrewery(result.brewery_name)` формується перелік перевірених форм броварні `candBreweryForms`:
     - `candBreweryNorm`, якщо непорожній;
     - кожен `ca = normalizeBrewery(alias)` із `result.brewery_alias ?? []`, що задовольняє `breweryAliasesMatch([ca], inputBreweryAliases)`;
     - `inputBreweryNorm`, якщо `inputBreweryNorm` непорожній і `leadingRun(candBreweryNorm, inputBreweryNorm)`.
   - `hasDirectPoolMatch` / `candClean === inputClean` перевіряються на всіх `candBreweryForms`; збігом перекладу вважається випадок, коли жодна форма не дає `candClean === inputClean` (і жоден інший кандидат пулу не дає прямого збігу), а принаймні одна форма дає `styleTranslationGroup(result.beer_name, form) === inputGroup` (із непорожнім `styleNameIdentity`).

4. **Zero-hit ретрай перекладу стилю в `lookupBeer` (`src/domain/untappd-lookup.ts`):**
   - Виконується лише на зовнішньому виклику (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`), коли попередні кроки (основна драбина, `#732` банер серії, `#1215` якщо присутній, `#664`/`#271`/`#353`/`#731`) не повернули кандидатів (`nothingFound()` / `seenCandidates.length === 0`, ігноруючи банерні/право-формні кандидати, як у `#732`), `abv != null && Number.isFinite(abv) && abv > 0`, і `inputGroup = styleTranslationGroup(identityName, normalizeBrewery(brewery))` не `null`.
   - Скінченна таблиця канонічних пошукових термів:
     - `hefeweizen`: `['Weissbier', 'Weizen', 'Hefeweizen']`
     - `witbier`: `['Witbier', 'Blanche', 'White']`
   - Для кожної частини `part` із `parts` та кожного терма `term` із `STYLE_RETRY_TERMS[inputGroup]`:
     - будується запит `searchQueryLadder(part, term)[0]`; якщо `triedQueries.has(query)` або `baseNormalize(term)` уже є токеном `identityName` — пропускається;
     - запит виконується через `args.search.search(query)` з обробкою `HttpError` / `transient` так само, як основна драбина;
     - при `results.length === 0` — `continue` до наступного терма;
     - при `results.length > 0` — викликається `judge(results)`: якщо `matched`, повертається результат; якщо `not_found`, цикл термів для цієї `part` завершується (`break`, як у `#382`, щоб не розширювати після відмови матчера).
   - Охорони приймання залишаються незмінними (`styleTranslationRescue`: `abv > 0`, `!refusedTruncatedPage`, `!isAlcoholClassMismatch`, `!styleFamiliesContradict`, рівно один `bid` у межах `ABV_TOLERANCE`).

5. **Оновлення `spec.md`:**
   - Задокументувати згортання `ß`/`ẞ` → `ss` у `baseNormalize` / `stripDiacritics`, двотокенне `'hefe weizen'` (`Hefe-Weizen`) і зріз перевіреного псевдоніма/префікса броварні кандидата в `styleTranslationRescue`, а також zero-hit ретрай перекладу стилю в `lookupBeer`.

---

## 3. Тести й доказ

- `src/domain/normalize.test.ts`:
  - `baseNormalize` і `normalizeName` згортають `ß` та `ẞ` у `ss` (`Erdinger Weißbier` → `erdinger weissbier`, `STRAẞE` → `strasse`);
  - `cleanSearchQuery` / `searchQueryLadder` зберігають сирі токени (і дедуплікують `Weiß` поруч із `Weiss`).
- `src/domain/style-identity.test.ts`:
  - `styleTranslationGroup('Hefe-Weizen', 'erdinger')` і `styleTranslationGroup('Weißbier / Hefe-Weizen', 'erdinger')` повертають `'hefeweizen'`;
  - негативні кейси (`White+`, `White +`, `Wit+`, `White#2`, `White beer`, `Hefe Dunkel`, `Hefe-Weizen Leicht`, `Hefe-Weizen (2024)`) повертають `null`.
- `src/domain/untappd-lookup.test.ts`:
  - рятує `Erdinger Brewery` / `Erdinger Pszeniczne 12.4°` (`5.3%`): перший запит `'Erdinger Pszeniczne'` → `[]`, ретрай `'Erdinger Weissbier'` → пул із `Erdinger Weissbräu — Erdinger Weißbier / Hefe-Weizen` (`bid 7420`, `5.3%`, `brewery_alias: ['erdinger brewery']`) → `matched` `7420`;
  - рятує `bid 7420` і без `brewery_alias` через `leadingRun('erdinger weissbrau', 'erdinger')`;
  - zero-hit ретрай НЕ запускається без `abv` (`abv: null`, кейси `#1142`), при `abv <= 0`, при непорожньому пулі першого запиту, або на кваліфікованій назві (`Pszeniczne IPA`);
  - zero-hit ретрай не рятує на обрізаній сторінці (`>= ALGOLIA_HITS_PER_PAGE`), при `2` різних `bid` у межах `ABV_TOLERANCE` (`Weizen` і `Hefe-Weizen` у `Волинський Бровар` при `4.9%`), або при суперечності стилю/алкогольного класу (`Dunkelweizen`, `0.4%`).
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff` (перевірка впливу `ß` → `ss` на каталог) та `replay:issue-diff` для `#1216`.

---

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Згортання `ß` → `ss`, `'hefe weizen'` і зріз `erdinger` у пулі з `'Erdinger Weissbier'` рятують `37340` | П2 (`data_agent_search`) + майбутні тести в `untappd-lookup.test.ts` та `replay:issue-diff` у PR фіксу | Живий запит `'Erdinger Weissbier'` (`5` hits < `15`) повертає `bid 7420` (`5.3%`) з достатнім описом для однозначного збігу `hefeweizen` | сильна |
| Згортання `ß` → `ss` у `baseNormalize` не ламає чинний матчинг каталогу | П4 (`80` записів і `2` `match_links` із `ß` у `snapshot.db`) + майбутній `replay:diff` на всьому зліпку | Локальний скан знаходить лише `2` зачеплені `match_links` (`Erdinger Weißbier`, `Paulaner Hefe-Weißbier Dunkel`), де згортання вирівнює написання; остаточну регресійну перевірку дасть `replay:diff` у PR фіксу | середня |
| Заміна чистої стильової групи при `abv > 0` безпечна у каталозі, окрім виявлених двійників `Weizen` / `Hefe-Weizen` | П4 (скан `175` злінкованих пив у `169` бакетах `snapshot.db`) + юніт-тести | У `168` із `169` відомих бакетів локальної БД `0` колізій у межах `ABV_TOLERANCE`; знайдено `1` колізію (`Волинський Бровар`, `1896077` vs `2396147` при `4.9%`). Коли обидва кандидати в одному пулі, `pickSingleAbvRescueCandidate` відмовляє; звужений запит одного терма може не повернути двійника під іншим словом, а повнота Untappd поза локальною БД цим сканом не доводиться | середня |
| Zero-hit ретрай обмежений вузькою часткою орфанів і не зачіпає `#1142` (`abv = null`) | П4 (`5` із `397` живих орфанів із `abv > 0` і `candidates_count = 0`) + юніт-тести | Ретрай спрацьовує лише за `abv > 0`, `seenCandidates.length === 0` і валідної `styleTranslationGroup` | сильна |

---

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
