# Розпізнавання скороченого ювілейного токена «<N>Y» у назвах пива (issue #953)

Дата: 2026-12-08
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 98e12e6 (author: agy) — 2 findings: 2 fixed, 0 rejected

## Для власника

**Мета.** Усунути промах матчингу та пошуку Untappd, коли крамниця або кран скорочує ювілейну позначку років у назві пива до `<N>Y` (наприклад, `10Y Recovery 40°`), а Untappd реєструє повне `<N> Years` (`10 Years: Recovery`). Після впровадження живий рядок #953 (`68428`) та майбутні крани з `<N>Y` однозначно зіставлятимуться з відповідним `<N> Years` за рівним числом років, не плутаючи різні випуски (`10Y` проти `12 Years`), навіть якщо їхні градуси Плато збігаються з чужими числами років.

**Що зміниться для тебе.**
- Живий рядок #953 (`Moersleutel Brewery / 10Y Recovery 40°` @ `14.0%`) після фіксу й деплою автоматично рятуватиметься на точний запис `Moersleutel Craft Brewery — 10 Years: Recovery` (`bid 6728577`).
- Нові крани та картки крамниць зі скороченням `<N>Y` одразу знаходитимуть уже зв'язаний запис `<N> Years` у каталозі без створення нової сироти.
- Схема БД не змінюється, міграцій немає; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На поточному `main` жива проба #953 відхиляє єдиний рядок (`probed: 1, rescued: 0, unrescued: 1`), хоча живий пошук Untappd за поточним запитом `Moersleutel 10Y Recovery` уже повертає `10 Years: Recovery` (`bid 6728577`, 14.0%, `rating_count: 3403`) на першій позиції `[проба]` (П1, П2).
- Причина відмови подвійна: зчитувач цифр назви не розпізнає приклеєне `10Y`, тому на кандидаті бачить м'яке число `10`, а на вході лише ступінь `40°` і відкидає кандидата як конфлікт градуса; додатково нормалізатор лишає `10y`, тоді як у кандидата число зрізається до `years recovery`, тож і після проходу цифр стадії назви розходяться `[проба]` (П2).
- Повний перегляд каталогу з 66 911 записів і 3 653 злінкованих кранів показує рівно 3 записи з `<N>Y` (`2651`, `27834`, `68428`) і **0** змін серед відтворюваних лінків кранів; водночас у каталозі є пари пив однієї броварні, що відрізняються лише числом років за однакового ABV (`10/12/13 Years of Happiness`, `Ola Dubh 12/16/18 Year`), тож число `<N>` обов'язково мусить зберігатися в окремому порівнянні ювілейних років незалежно від градусів Плато `[проба]` (П3).
- У каталозі 2 з 3 наявних записів `<N>Y` (`2651`, `27834`) зареєстровані на Untappd саме з `3Y` у канонічній назві, а живий пошук П2 уже знаходить `10 Years: Recovery` на запит із `10Y`, тому змінювати пошуковий запит не потрібно й шкідливо для `3Y`-записів `[проба]` (П2, П3).
- Для 977 активних сиріт поточного зліпка запропонована зміна зачіпає виключно рядок #953 (`68428`) і жодного іншого активного сироти `[проба]` (П3).

**Ключові рішення.**
1. **Спільне розширення `<N>Y` → `<N> years` (`1…99`) в обох місцях — у читанні цифр назви та у нормалізаторі назви, плюс окреме порівняння `anniversaryYears` у `digitIdentity`, а не вузьке правило в одному `lookupBeer`.** Відкинуто: окремий рядок rescue лише в пошуку Untappd — нові крани та картки крамниць із `<N>Y` і далі промахувалися б у локальному матчингу каталогу (`/match`) і плодили сиріт; без окремого поля `anniversaryYears` градуси Плато (`3Y ... 5°` vs `5 Years ... 3°`) могли б взаємно перекривати числа років у `digitIdentity`.
2. **Не змінювати побудову пошукового запиту (`cleanSearchQuery` / `searchQueryLadder`).** Відкинуто: заміна `10Y` → `10 years` у запиті — це могло б погіршити пошук пив, чия канонічна назва в Untappd містить `3Y` (`2651`, `27834`), тоді як `Moersleutel 10Y Recovery` уже повертає потрібного кандидата (П2).
3. **Обмежити скорочення двозначними додатними цілими `1…99` з межами токена (без `0`, дробів `1.5y`/`10y.5`, чотиризначних років `2024y` і кодів із літерами `WFP10Y`, `10yo`).** Відкинуто: ширший шаблон `\d+y` — календарні роки або цифрові коди не мають перетворюватися на кількість років.
4. **Не переписувати однину `Year` → `Years` глобально для всього каталогу.** Відкинуто: глобальна заміна змінила б збережені ключі для 172 наявних пив із `Year`/`Years`, тоді як наближений збіг для однини вже працює (`fuzzy('years', 'year') = 0.8`, П3).
- **Розглянуто стандартне:** додати ручний запис у `ALIAS_PAIRS` або міграцію `beers.normalized_name` — відкинуто, бо пивоварня `Moersleutel Brewery` вже проходить строгий гейт (`moersleutel`), а зв'язані `2651`/`27834` оновлюються за `untappd_id` і завантажуються в пам'ять динамічно; схему БД автономний PR також не змінює.

**Що стане гірше.**
- Якщо трапиться пара, де кран подає `<N>Y`, а Untappd має `<N> Year` в однині (`Year` без `s`) і водночас у пулі є рівний конкурент без популярності (або точний шлях каталогу `/match` із розбіжністю в токені пивоварні), точний ключ `years` ≠ `year` не спрацює, покладаючись на наближену стадію.
- Збережене поле `beers.normalized_name` у БД для **трьох** наявних записів (`2651`, `27834` зі старим `3y` та незлінкованої сироти `68428` зі старим `'10y recovery'`) не переписується без міграції:
  - при звичайному `refresh-ontap` локальний матчер `matchPrepared` переобчислює нормалізацію в пам'яті (`'years recovery'`) і ловить крани `10Y Recovery` ще до `ensureOrphan`, а пошук для `2651`/`27834` іде за `untappd_id` `[виведення]`;
  - однак у вікні між деплоєм і рятуванням `68428` (до першого запуску `enrich-orphans` або ручного `unlock-fixed-orphans`) позачерговий синк чекінів або `/import` саме `bid 6728577` не знайде `68428` через `resolvableOrphan` (який фільтрує SQL-індексом `normalized_name`) і створить окремий канонічний рядок `6728577`, куди `68428` зіллється лише наступним проходом `enrich-orphans` `[виведення]`.
- Якщо для майбутнього `<N>Y` сам пошук Algolia не поверне запис `<N> Years` на запит із `<N>Y`, цей дизайн додаткового запиту з `Years` не запускає.

**Оцінка.**
- Оцінка власника: не запитувалась у цій автономній сесії (мітка на issue #953: `effort/M`).
- Оцінка автора: **S** (1 PR, до 4 задач у плані: модульні тести + спільний допоміжний перетворювач у нормалізаторі та `anniversaryYears` у зчитувачі цифр + оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: логіка й тести ~60%, оновлення `spec.md` і доказ реплею ~40%. Дешевший варіант: закрити `68428` одноразовим курованим піном (`decisions/`) — відкинуто, бо це не лікує механізм для наступних ювілейних релізів `<N>Y` із градусом Плато.

**Питання до власника.**
1. Чи підтверджуєш збереження пошукового запиту (`cleanSearchQuery`) без переписування `<N>Y` у `years`, покладаючись на поточну відповідь Algolia (П2) і не зачіпаючи записи `3Y`?
2. Чи прийнятно залишити однину `Year` окремо від `Years` у нормалізації назви (покладаючись на наближений збіг П3), щоб не рухати 172 наявні записи каталогу?

---

## 1. Механізм і проби

### Проба П1 — живий стан #953 на `origin/main` (`005bd6cd`)

Зліпок: `fileSha256` `0d2dfb9fe08836ae7329f3795db709718e916f5d851482264e19e6c7b93df353`, `builtAt` `2026-12-08T06:03:17.971Z`, `schemaVersion: 52`.

Живий рядок #953 у зліпку:
- `68428`: `Moersleutel Brewery` / `10Y Recovery 40°` (`abv: 14.0`, `candidates_count: 1`, `review_class: matcher_bug`, `review_note`: `Edition-abbrev name '10Y...40°' vs registered '10 Years: Recovery' (same brewery, matching 14% ABV) blocks fuzzy match. → #953`).

`replay:issue --issue 953 --max-rows 10 --calls-per-row 8`:
`{"issue":953,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":52,"codeSchemaHead":52,"schemaMismatch":false}`.

### Проба П2 — пошук `data-agent search` і трасування `lookupBeer`

1. `data-agent search --query "Moersleutel 10Y Recovery"` повернув:
   - `bid 6728577`: `Moersleutel Craft Brewery — 10 Years: Recovery` (`abv: 14`, `style: "Stout - Imperial / Double"`, `rating_count: 3403`).
2. Локальне трасування (`probe_lookup.ts`) на `005bd6cd` показало:
   - `searchQueryLadder("Moersleutel Brewery", "10Y Recovery 40°")` = `["Moersleutel 10Y Recovery"]`.
   - `readNameDigits("10Y Recovery 40°")` = `{ numbers: [], soft: [], grades: ["40"], versions: [], years: [], hasLetters: true }`: регулярний вираз `NUMBER` у `src/domain/digit-identity.ts` вимагає межі `(?![\p{L}\p{N}])` (крім `st|nd|rd|th`), тому пропускає `10Y`.
   - `readNameDigits("10 Years: Recovery")` = `{ numbers: [], soft: ["10"], grades: [], versions: [], years: [], hasLetters: true }`.
   - `digitIdentity` викликає `softContradictsGrade(candidate, input)` (`src/domain/digit-identity.ts:304,388`), бачить `cand.soft = ["10"]`, `input.soft = []`, `input.grades = ["40"]` і повертає `'different'`, через що `matchAgainst` викидає `6728577` ще до будь-якої стадії назв.
   - Навіть без фільтра цифр `normalizeName("10Y Recovery 40°")` = `"10y recovery"` проти `normalizeName("10 Years: Recovery")` = `"years recovery"`, тож `nameKeys`, `nearNameScore` (`fuzzy("10y", "years") = 0.25 < 0.75`), Stage 2b і `colonPrefixRescue` (хвіст `"recovery"` ≠ `"10y recovery"`) також відхилили б кандидата.

### Проба П3 — охоплення каталогу, лінків кранів та колізії (`snapshot.db`)

Скрипти `probe_953_full.ts`, `probe_953_edges.ts` та `probe_953_sim.ts` перевірили всі 66 911 записів `beers`, 4 077 `match_links` (3 653 злінкованих) та 977 активних сиріт `enrich_failures`:
- Серед 66 911 записів `beers` шаблон `\b\d+y\b` і розширення `([1-9]\d?)y` змінюють `normalizeName` рівно у **3** рядків:
  - `2651` `Uiltje Brewing Company / 3Y Anniversary Beer Uiltje Bar` (`untappd_id: 2526721`) → `"years anniversary beer uiltje bar"`;
  - `27834` `Blackout Brewing / Blackout X De Bierstudio - 3Y Anniversary BA Barleywine` (`untappd_id: 5953828`) → `"blackout x de bierstudio years anniversary ba"`;
  - `68428` `Moersleutel Brewery / 10Y Recovery 40°` (`untappd_id: null`, #953) → `"years recovery"`.
- Серед 3 653 злінкованих `match_links` змінено **0** рядків (єдиний лінк із `10Y` належить сироті `68428`).
- Серед 977 активних сиріт шаблон `\b\d+y\b` зустрічається виключно у `68428`.
- У каталозі 172 пива містять `<N> year(s)` і жоден із 66 911 записів не містить більше одного різних значень `<N>Y`/`<N> year(s)`, включно з серіями з однаковим нормалізованим текстом і різними числами років за одного ABV (`Pivovar ZICHOVEC`: `12 Years of Tradition 12` vs `11 Years of Tradition 12`, `Harviestoun Brewery`: `Ola Dubh 12/16/18 Year Special Reserve`), які розділяє саме `digitIdentity`.
- Симуляція `expand` (`probe_953_sim.ts`):
  - `normalizeName` обох боків `68428` збігається точно (`"years recovery" === "years recovery"`).
  - `digitIdentity("10Y Recovery 40°", "10 Years: Recovery")` → `'same'` (`soft: ["10"]` з обох боків); проти `"12 Years: Recovery"` → `'different'`; `"3Y Anniversary Beer"` проти `"3 Years: Anniversary Beer"` → `'same'` (`numbers: ["3"]`), проти `"5 Years: Anniversary Beer"` → `'different'`; граничні значення `1.5y`, `10y.5`, `2024y`, `WFP10Y` не спрацьовують.
  - Для однини `Year` проти `Years`: `fuzzy("years", "year") = 0.8 >= 0.75`, `fuzzy("years recovery", "year recovery") = 0.929 >= 0.85`.

## 2. Зміни в коді та межі

Зміни поведінки — у `src/domain/normalize.ts`, `src/domain/digit-identity.ts` та `spec.md` (жодних змін у `cleanSearchQuery`/`searchQueryLadder`, `src/domain/untappd-lookup.ts`, `src/domain/matcher.ts` чи захищених `src/storage/schema.ts` / `migrations/`):

1. **Спільний перетворювач `expandAnniversaryYearAbbrev(s: string): string`** у `src/domain/normalize.ts`:
   - Шаблон: `/(?<![\p{L}\p{N}.,])([1-9]\d?)y(?![\p{L}\p{N}]|[.,]\p{N})/giu`, заміна на `' $1 years '`.
   - Залишає недоторканими: `0Y`/`05Y`, ≥3-значні роки/коди (`100Y`, `2024Y`), дроби (`1.5y`, `10y.5`, `10,5y`), приклеєні коди (`WFP10Y`) та слова з продовженням (`10yo`).
2. **Нормалізація назви (`normalizeName` у `src/domain/normalize.ts`):**
   - Викликає `expandAnniversaryYearAbbrev` після `preserveDecimalIdentifiers(stripSearchNoise(s))` і до `baseNormalize`, після чого `isNumericNoise` прибирає `<N>`, залишаючи токен `years` — тотожно до `<N> Years`.
   - `cleanSearchQuery`, `searchQueryLadder` та `normalizeBrewery` **не змінюються**.
   - Вплив на наявні рядки БД без міграції: `refresh-ontap` виконує `matchPrepared` (через `prepareBeer` у пам'яті) до `ensureOrphan`, тож `10Y Recovery` знаходить `68428` навіть до його рятування; `resolvableOrphan` (`upsertBeerByBid`) шукає сиріт за індексованим `beers.normalized_name`, тож у разі появи чекіна/імпорту `6728577` до першого запуску `enrich-orphans` створиться запис `6728577`, у який `enrich-orphans` зіллє `68428` на наступному циклі.
3. **Читання й перевірка цифр (`readProfile` / `readOrdinaryNameDigits` / `digitIdentity` у `src/domain/digit-identity.ts`):**
   - Додати до `NameDigits` необов'язкове поле `anniversaryYears?: string[]` (опускається, коли порожнє, як `hops`/`tapCodes`/`hardCodes`), що витягується з `/(?<![\p{L}\p{N}.,])([1-9]\d?)\s*(?:years?|y)(?![\p{L}\p{N}]|[.,]\p{N})/giu` на замаскованій від градусів/ABV/кодів назві.
   - У `digitIdentity` перевіряти `if (differentNonEmptySets(input.anniversaryYears ?? [], candidate.anniversaryYears ?? [])) return 'different'` ще до порівняння `grades` і звичайних чисел — це гарантує, що різні ювілейні випуски (`3Y Recovery 5°` проти `5 Years: Recovery 3°`) не можуть перекрити одне одного через градуси Плато.
   - У `readOrdinaryNameDigits` після вирізання `ABV`, `ABV_LABELLED` та `GRADE` викликати `expandAnniversaryYearAbbrev`, тож `<N>Y` також розбирається за тими самими правилами, що й `<N> Years` (`8…14` без маркера → `soft`, `1…7` або `15…99` або після `#`/`no.`/`vol.` → `numbers`; `hasLetters` стає `true`), зберігаючи узгодженість із `softContradictsGrade` і випадками, де лише один бік несе `Years`/`Y` або `10th Anniversary`.
4. **Оновлення `spec.md`:**
   - У розділах про `normalizeName` та ідентичність цифр (#636) зафіксувати правило скорочення `<N>Y` (`1…99`) → `<N> years`, поле `anniversaryYears` у `digitIdentity` і те, що `cleanSearchQuery` лишається незмінним.

## 3. Тести й доказ

- **Модульні тести:**
  - `src/domain/normalize.test.ts`: `normalizeName('10Y Recovery 40°') === 'years recovery'`, `normalizeName('10 Years: Recovery') === 'years recovery'`, `normalizeName('(10Y) Recovery') === 'years recovery'`, `normalizeName('3Y Anniversary Beer') === 'years anniversary beer'`; негативні межі (`0Y`, `2024Y`, `WFP10Y`, `1.5y`, `10y.5`, `10yo`); перевірка, що `cleanSearchQuery('Moersleutel Brewery', '10Y Recovery 40°') === 'Moersleutel 10Y Recovery'` не змінився.
  - `src/domain/digit-identity.test.ts`: `readNameDigits('10Y Recovery 40°')` → `{ numbers: [], soft: ['10'], grades: ['40'], anniversaryYears: ['10'], ... }`; `readNameDigits('3Y Anniversary')` → `{ numbers: ['3'], soft: [], anniversaryYears: ['3'], ... }`; `digitIdentity('10Y Recovery 40°', '10 Years: Recovery') === 'same'`; `digitIdentity('10Y Recovery 40°', '12 Years: Recovery') === 'different'`; `digitIdentity('3Y Anniversary', '5 Years: Anniversary') === 'different'`; `digitIdentity('3Y Recovery 5°', '5 Years: Recovery 3°') === 'different'` (захист від взаємного перекриття градусами); `digitIdentity('10Y Recovery', 'Recovery 12°') === 'different'`; межі (`WFP10Y`, `1.5y`, `10y.5`, `2024y`).
  - `src/domain/untappd-lookup.test.ts`: точний сценарій #953 (`Moersleutel Brewery / 10Y Recovery 40°` @ `14.0%` проти `Moersleutel Craft Brewery — 10 Years: Recovery` `bid 6728577`) → `matched` `bid 6728577`, і негативний тест із тим самим кандидатом під `12 Years: Recovery` (`14.0%`) → `not_found`.
  - `src/domain/matcher.test.ts`: `matchPrepared` зіставляє `Moersleutel Brewery / 10Y Recovery 40°` (`14.0%`) до `Moersleutel Craft Brewery / 10 Years: Recovery` (`exact`), і відхиляє `12 Years: Recovery` та `3Y Recovery 5°` проти `5 Years: Recovery 3°`.
- **Доказ у PR реалізації:** повний гейт (`npm run typecheck && npm test`), `replay:links` (`changed: 0` проти `origin/main`), `replay:issue --issue 953` (`1` з `1` rescued), оновлення `spec.md`, план у `docs/superpowers/plans/2026-12/`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `68428` (`10Y Recovery 40°`) рятується на `10 Years: Recovery` (`6728577`) і в `lookupBeer`, і в `matchPrepared` | Модульні тести + `replay:issue-diff` у PR реалізації | Живий пошук П2 повертає `6728577`, а спільне розширення `<N>Y` → `<N> years` вирівнює цифри і назви | сильна на дату проби |
| Розширення не плутає випуски з різним числом років навіть при збігу градусів Плато (`3Y ... 5°` ≠ `5 Years ... 3°`, `10Y` ≠ `12 Years`) | Тести `digit-identity.test.ts`, `untappd-lookup.test.ts`, `matcher.test.ts` + П3 | `anniversaryYears` у `digitIdentity` перевіряється через `differentNonEmptySets` до перекриття градусами | сильна |
| Зміна не ламає відтворюваних лінків каталогу й пошуку записів із `3Y` | П3 (`0` змін на 3 653 лінках, `cleanSearchQuery` незмінний) + `replay:diff` у PR реалізації | Розширення спрацьовує лише на `[1-9]\d?y` з чистими межами токена і не торкається `cleanSearchQuery` | сильна |
| Застарілий `beers.normalized_name` на `68428` не дублює сироту при `refresh-ontap` | Аналіз `src/jobs/refresh-ontap.ts` (`matchPrepared` до `ensureOrphan`) + §2 | `prepareBeer` обчислює `normalizeName` у пам'яті; вікно для `resolvableOrphan` до рятування `68428` явно задокументовано | сильна |
| Граничні токени (`0Y`, `2024Y`, `WFP10Y`, `1.5y`, `10y.5`, `10yo`) лишаються незмінними | Тести `normalize.test.ts` та `digit-identity.test.ts` + симуляція П3 | Регулярний вираз обмежує число до `1…99` і відкидає сусідні літери, цифри та десяткові | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: різні ювілейні випуски можуть зійтися через взаємне перекриття чисел градусами Плато (`3Y Recovery 5°` vs `5 Years: Recovery 3°`) | виправлено | Додано `anniversaryYears?: string[]` у `NameDigits` (`readProfile`) і перевірку `differentNonEmptySets` у `digitIdentity` до перекриття градусами (§2, §3, «Заявка → доказ») |
| 2 | 6: застарілий збережений `beers.normalized_name` стосується не лише `2651` і `27834`, а й самої сироти `68428` (`'10y recovery'`) | виправлено | Уточнено перелік трьох рядків у «Що стане гірше» та §2, простежено поведінку `refresh-ontap` (`matchPrepared` знаходить `68428` у пам'яті до `ensureOrphan`) та задокументовано вікно для `resolvableOrphan` до злиття `68428` у `6728577` |
