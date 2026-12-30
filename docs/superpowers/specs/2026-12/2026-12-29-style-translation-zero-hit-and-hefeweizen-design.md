# Ретрай перекладу стилю при нульових результатах, згортання `ß` → `ss` і `Hefe-Weizen` у `lookupBeer` (issue #1216)

Дата: 2026-12-29
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 2b3ec60 (author: agy) — 4 findings: 4 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-1216-spec`).

## Для власника

**Мета.** Пшеничне пиво, яке магазин називає польським словом стилю (`Erdinger Pszeniczne 12.4°`, `5.3%`), зараз дає нуль результатів у пошуку Untappd і лишається без рейтингу на живому крані, хоча канонічний запис існує (`Erdinger Weissbräu — Erdinger Weißbier / Hefe-Weizen`, `bid 7420`, `5.3%`). Після реалізації, деплою та застосування вердиктів рядок `#1216` (`37340`, зараз на `1` живому крані) автоматично знайдеться й зв'яжеться з `bid 7420`, а майбутні пшеничні чи вітові сирітські рядки з локальною назвою стилю не застрягатимуть на порожньому пошуку.

**Що зміниться для тебе.**
- Мердж цього PR затверджує спеку; наступний прогін агента реалізує фікс (PR `Refs #1216`), а після його мерджу й деплою закриє `#1216` через `adjudicate` / `apply` і `closeout`.
- Кроків на хості, нових ключів `.env`, міграцій БД і змін у розширенні немає; деплой звичайний (без `[deploy:hold]`).
- `baseNormalize` починає згортати німецьку `ß` / `ẞ` у `ss` скрізь (відтак і в `/match`), узгоджуючи написання на кшталт `Weißbier` і `Weissbier` (це також наближає розв'язання `#1108`).
- У `lookupBeer` для одиничної (не колабораційної) броварні з'являється обмежений zero-hit ретрай канонічними стильовими термами (рівно до `3` додаткових запитів сумарно, лише для чистих стильових рядків із `abv > 0`, де звичайний пошук повернув `0` кандидатів).
- Поточні непорожні пошуки, які раніше завершувалися `not_found`, також можуть почати рятуватись у `styleTranslationRescue`, якщо кандидат містить `Hefe-Weizen` / `Hefe Weizen`, `ß` або бренд-префікс броварні (`Erdinger Weissbräu — Erdinger Weißbier / Hefe-Weizen`). Поведінка для безалкогольних/без-ABV рядків (`#1142`) і вже зматчених у чинних стадіях рядків не змінюється (окрім згортання `ß` → `ss` у нормалізації); уже збережені лінки в `bot.db` не переписуються.

**На чому стоїть рішення.**
- На поточному `origin/main` (`4e3d628e`) жива проба `#1216` пробує єдиний рядок `37340` і не рятує його (`rowsTotal 1, probed 1, rescued 0, unrescued 1`) `[проба]` (П1).
- Первинний запит `'Erdinger Pszeniczne'` дає `0` результатів Algolia, голий `'Erdinger'` дає обрізану сторінку `15` (`ALGOLIA_HITS_PER_PAGE`, що блокує `styleTranslationRescue`), тоді як `'Erdinger Weissbier'` (`5`), `'Erdinger Weizen'` (`10`) і `'Erdinger Hefeweizen'` (`3`) повертають необрізані результати з `bid 7420` (`Erdinger Weißbier / Hefe-Weizen`, `5.3%`, `423 775` оцінок) `[проба]` (П2).
- Навіть із `bid 7420` у пулі чинний `styleTranslationRescue` відмовляє з трьох причин: `stripDiacritics` не згортає `ß` → `ss`, `styleNameIdentity` зрізає лише `Erdinger Weissbräu` (не `erdinger` з `brewery_alias` / префікса), а `styleTranslationGroup` відхиляє двослівне `'hefe weizen'` і дефісне `'Hefe-Weizen'` `[проба]` (П3).
- У локальному зліпку `67 624` пив лише `80` записів (і `2` `match_links`) містять `ß`, а серед `397` живих сиріт без кандидатів із `abv > 0` лише `5` (`1.3%`) мають `styleTranslationGroup !== null`; серед `175` злінкованих пив обох груп знайдено `1` колізію в межах `ABV_TOLERANCE` (`Волинський Бровар`: `Weizen` і `Hefe-Weizen` при `4.9%`) `[проба]` (П4).
- Зміна додає новий zero-hit щабель пошуку в `lookupBeer` (чинний `spec.md` прямо каже «без нових пошуків» для `#843`) і змінює `baseNormalize` для всіх даних, тому вимагає повного циклу `[вимога власника]` (правила 1 і 2 `CLAUDE.md`).

**Ключові рішення.**
1. **Згортати `ß` / `ẞ` → `ss` у `stripDiacritics` (`baseNormalize`, `src/domain/normalize.ts`).** Відкинуто: локальна заміна лише в `style-identity.ts` — вона дублювала б орфографічне згортання й лишала б асиметрію `Weißbier` vs `Weissbier` у `nameIdentity` та `/match` (П4). Зміна впливає на нормалізацію назв і броварень; у пошуку `buildSearchQuery` токен зберігає сире написання.
2. **У zero-hit ретраї для не-колабної броварні (`parts.length === 1`) опитувати всі канонічні терми групи (`Weissbier`, `Weizen`, `Hefeweizen` для `hefeweizen`; `Witbier`, `Blanche`, `White` для `witbier`) і судити об'єднаний пул за один прохід.** Відкинуто: зупинятись на першому непорожньому запиті (П4 показала пару-двійника `Weizen` / `Hefe-Weizen` у `Волинський Бровар` при `4.9%` — поодинокий запит міг би повернути лише одне з двох і помилково його пов'язати); відкинуто голий запит броварні (`'Erdinger'` упирається в межу `15` і вмикає `refusedTruncatedPage`, П2); відкинуто запуск на колабораціях (`parts.length > 1`), щоб гарантувати тверду стелю ≤ `3` додаткових запитів на виклик.
3. **Дозволити в `styleTranslationGroup` дефісні літерні токени (`Hefe-Weizen`) і сталу двотокенну фразу `'hefe weizen'`, не чіпаючи `STYLE_WORDS` і не приймаючи пробілових багатослівних описів як `'white beer'`.** Відкинуто: додавати `'hefe'` як самостійне слово до `STYLE_TRANSLATION_GROUPS` — це прийняло б неповні назви на кшталт `Hefe` або `Hefe Dunkel` за відсутності іншого слова.
4. **Знімати в `styleTranslationRescue` перевірений префікс/псевдонім броварні кандидата (`result.brewery_alias`, що збігається з `inputBreweryAliases`, або `inputBreweryNorm` як `leadingRun` від `candBreweryNorm`).** Відкинуто: зрізати будь-яке окреме перше слово `candBreweryNorm` — для двослівних броварень на кшталт `White Brewery` це могло б зрізати слово `white` з назви.

**Що стане гірше.**
- Кожен чистий стильовий сирота одиничної броварні з `abv > 0` і нулем кандидатів витрачатиме до `3` додаткових запитів Algolia за один прогін (`5` таких сиріт у поточному зліпку).
- Об'єднаний пул із `3` термів не бачить двійника, зареєстрованого на Untappd лише під четвертим словом (`Weissen` / `Weizenbier`), якщо жоден із трьох запитів його не поверне; крім того, якщо будь-який з до `3` запитів повертає `≥ ALGOLIA_HITS_PER_PAGE` (`15`), увесь ретрай чесно трактується як обрізаний і не рятує.
- Згортання `ß` → `ss` у `baseNormalize` стосується всіх `80` записів з `ß` у каталозі та `/match`; безпечність для живих лінків перевірятиме `replay:diff` у PR фіксу.

**Оцінка.** Власник: не запитувалась (відкритий PR спеки). Автор: S (`1` PR з кодом, ~4 файли: `normalize.ts`, `style-identity.ts`, `untappd-lookup.ts`, `spec.md` + тести; розподіл: `baseNormalize` й `style-identity` ~35%, zero-hit ретрай і зріз псевдоніма в `untappd-lookup.ts` ~45%, тести й `spec.md` ~20%). Дешевший варіант (XS): ручний пін `37340 → 7420` — прибирає лише конкретний рядок `#1216`, лишаючи дефект для майбутніх `Pszeniczne` / `Weißbier` / `Hefe-Weizen` записів і не розблоковуючи згортання `ß` → `ss`.

**Питання до власника.**
1. Яка твоя оцінка розміру цієї зміни (XS–XL)?
2. Чи погоджуєшся на згортання `ß` / `ẞ` → `ss` глобально в `stripDiacritics` (`baseNormalize`), а не лише локально в `style-identity.ts`?
3. Чи прийнятно опитувати всі до `3` канонічних термів групи в об'єднаний пул для zero-hit чисто-стильового сироти (`parts.length === 1`, `abv > 0`), щоб ловити колізії `Weizen` / `Hefe-Weizen`?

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
   - Виконується лише на зовнішньому виклику (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`) і лише для одиничної броварні (`parts.length === 1`), коли попередні кроки (основна драбина, `#732` банер серії, `#1215` якщо присутній, `#664`/`#271`/`#353`/`#731`) не повернули кандидатів (`nothingFound()` / `seenCandidates.length === 0`, ігноруючи банерні/право-формні кандидати, як у `#732`), `abv != null && Number.isFinite(abv) && abv > 0`, і `inputGroup = styleTranslationGroup(identityName, normalizeBrewery(brewery))` не `null`.
   - Скінченна таблиця канонічних пошукових термів (щонайбільше `3` запити на виклик):
     - `hefeweizen`: `['Weissbier', 'Weizen', 'Hefeweizen']`
     - `witbier`: `['Witbier', 'Blanche', 'White']`
   - Для єдиної частини `part = parts[0]` опитуються всі терми `term` із `STYLE_RETRY_TERMS[inputGroup]`, будуючи `query = searchQueryLadder(part, term)[0]` (пропускаючи лише запити, що вже є в `triedQueries`, або терми, тотожні наявному токену `identityName`).
   - Окремо по кожній відповіді перевіряється обрізання (`if (results.length >= ALGOLIA_HITS_PER_PAGE) refusedTruncatedPage = true`), щоб об'єднання до трьох необрізаних сторінок (`< 15` у кожній) не спричиняло хибного спрацювання `results.length >= ALGOLIA_HITS_PER_PAGE` над змердженим пулом. Помилка `HttpError` (block) або інший збій пошуку завершують `lookupBeer` як `blocked`/`transient`, як у основній драбині.
   - Усі отримані результати додаються до `triedUrls` і `seenCandidates`, а унікальний за `bid` об'єднаний пул один раз передається на оцінку `matchAgainst` / `styleTranslationRescue` (без по-запитового циклу, де `null` міг би пропустити решту, і без повторного тригера `results.length >= ALGOLIA_HITS_PER_PAGE` від суми сторінок).
   - Охорони приймання залишаються незмінними (`styleTranslationRescue`: `abv > 0`, `!refusedTruncatedPage`, `!isAlcoholClassMismatch`, `!styleFamiliesContradict`, рівно один `bid` у межах `ABV_TOLERANCE`).

5. **Оновлення `spec.md`:**
   - Задокументувати згортання `ß`/`ẞ` → `ss` у `baseNormalize` / `stripDiacritics`, двотокенне `'hefe weizen'` (`Hefe-Weizen`) і зріз перевіреного псевдоніма/префікса броварні кандидата в `styleTranslationRescue`, а також zero-hit ретрай перекладу стилю в `lookupBeer` (`parts.length === 1`, об'єднаний пул до `3` термів, по-запитова перевірка `ALGOLIA_HITS_PER_PAGE`).

---

## 3. Тести й доказ

- `src/domain/normalize.test.ts`:
  - `baseNormalize` і `normalizeName` згортають `ß` та `ẞ` у `ss` (`Erdinger Weißbier` → `erdinger weissbier`, `STRAẞE` → `strasse`);
  - `cleanSearchQuery` / `searchQueryLadder` зберігають сирі токени (і дедуплікують `Weiß` поруч із `Weiss`).
- `src/domain/style-identity.test.ts`:
  - `styleTranslationGroup('Hefe-Weizen', 'erdinger')` і `styleTranslationGroup('Weißbier / Hefe-Weizen', 'erdinger')` повертають `'hefeweizen'`;
  - негативні кейси (`White+`, `White +`, `Wit+`, `White#2`, `White beer`, `Hefe Dunkel`, `Hefe-Weizen Leicht`, `Hefe-Weizen (2024)`) повертають `null`.
- `src/domain/untappd-lookup.test.ts`:
  - рятує `Erdinger Brewery` / `Erdinger Pszeniczne 12.4°` (`5.3%`): перший запит `'Erdinger Pszeniczne'` → `[]`, ретрай запитує `['Erdinger Weissbier', 'Erdinger Weizen', 'Erdinger Hefeweizen']` → об'єднаний пул із `Erdinger Weissbräu — Erdinger Weißbier / Hefe-Weizen` (`bid 7420`, `5.3%`, `brewery_alias: ['erdinger brewery']`) → `matched` `7420` (включно з випадком, коли сумарно в об'єднаному пулі > 15 унікальних `bid`, але жодна з трьох відповідей не має `>= 15`);
  - рятує `bid 7420` і без `brewery_alias` через `leadingRun('erdinger weissbrau', 'erdinger')`;
  - zero-hit ретрай НЕ запускається без `abv` (`abv: null`, кейси `#1142`), при `abv <= 0`, для колабораційної броварні (`parts.length > 1`), при непорожньому пулі першого запиту, або на кваліфікованій назві (`Pszeniczne IPA`);
  - zero-hit ретрай відмовляє, якщо одна з відповідей ретраю обрізана (`>= ALGOLIA_HITS_PER_PAGE`), якщо в об'єднаному пулі різних термів (`Weizen` і `Hefeweizen`) є `2` різні `bid` у межах `ABV_TOLERANCE` (`Волинський Бровар` при `4.9%`), або при суперечності стилю/алкогольного класу (`Dunkelweizen`, `0.4%`).
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff` (перевірка впливу `ß` → `ss` на каталог) та `replay:issue-diff` для `#1216`.

---

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Згортання `ß` → `ss`, `'hefe weizen'` і зріз `erdinger` у пулі з `'Erdinger Weissbier'` / `'Weizen'` / `'Hefeweizen'` рятують `37340` | П2 (`data_agent_search`) + майбутні тести в `untappd-lookup.test.ts` та `replay:issue-diff` у PR фіксу | Живі запити (`5`, `10`, `3` hits — усі `< 15`) повертають `bid 7420` (`5.3%`) з достатнім описом для однозначного збігу `hefeweizen` | сильна |
| Згортання `ß` → `ss` у `baseNormalize` не ламає чинний матчинг каталогу | П4 (`80` записів і `2` `match_links` із `ß` у `snapshot.db`) + майбутній `replay:diff` на всьому зліпку | Локальний скан знаходить лише `2` зачеплені `match_links` (`Erdinger Weißbier`, `Paulaner Hefe-Weißbier Dunkel`), де згортання вирівнює написання; остаточну регресійну перевірку дасть `replay:diff` у PR фіксу | середня |
| Опитування всіх `3` термів групи при `abv > 0` виявляє колізії `Weizen` / `Hefe-Weizen` у каталозі | П4 (скан `175` злінкованих пив у `169` бакетах `snapshot.db`) + юніт-тести | У `168` із `169` відомих бакетів локальної БД `0` колізій у межах `ABV_TOLERANCE`; для виявленої колізії (`Волинський Бровар`, `1896077` vs `2396147` при `4.9%`) об'єднаний пул зводить обидва кандидати разом і `pickSingleAbvRescueCandidate` відмовляє. Залишковий ризик — двійник на Untappd поза цими 3 термами й неповнота локальної БД | середня |
| Zero-hit ретрай обмежений ≤ `3` запитами на виклик і не зачіпає `#1142` (`abv = null`) чи колаборації | П4 (`5` із `397` живих орфанів із `abv > 0` і `candidates_count = 0`) + юніт-тести | Ретрай спрацьовує лише за `parts.length === 1`, `abv > 0`, `seenCandidates.length === 0` і валідної `styleTranslationGroup` | сильна |

---

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] Послідовна зупинка на першому непорожньому термі дозволяє зберегти хибний лінк при колізії `Weizen` / `Hefe-Weizen` (`Волинський Бровар`, П4) | виправлено | §2.4, §3 і §«Для власника» оновлено: ретрай опитує всі терми групи (`Weissbier`, `Weizen`, `Hefeweizen` або `Witbier`, `Blanche`, `White`) і судить об'єднаний пул за один прохід, зводячи обидва двійники в `pickSingleAbvRescueCandidate`; оновлено питання 3 до власника |
| 2 | [3] Твердження в «Що зміниться для тебе», що наявні непорожні пошуки не змінюються, суперечить §2.2 і §2.3 | виправлено | «Що зміниться для тебе» уточнено: непорожні пошуки, які раніше закінчувалися `not_found`, також можуть почати рятуватись через `styleTranslationRescue` за рахунок `Hefe-Weizen`, `ß` і зрізу бренд-префікса кандидата |
| 3 | [3] Цикл по `parts` перевищує обіцяну власнику стелю «до `3` додаткових запитів» на колабораційних броварнях | виправлено | Ретрай обмежено одиничною броварнею (`parts.length === 1`), що гарантує рівно ≤ `3` додаткових запити на виклик `lookupBeer`; зафіксовано в «Для власника», §2.4, §3 і «Заявка → доказ» |
| 4 | [6] Правило зупинки циклу ретраю оминає звичайний результат `null` від `judge(results)` | виправлено | По-запитовий цикл із `judge()` прибрано; об'єднаний пул усіх термів ретраю оцінюється за один прохід, а по-запитова перевірка `>= ALGOLIA_HITS_PER_PAGE` відокремлена від сумарної довжини об'єднаного пулу |
