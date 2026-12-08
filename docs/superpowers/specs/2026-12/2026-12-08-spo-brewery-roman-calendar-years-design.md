# Аліас `SPO` ↔ `Nano Brasserie SPO` та римські календарні роки (`MMX`–`MMXXIX`) у матчингу (issue #961)

Дата: 2026-12-08
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 1f3c609 (author: agy) — 4 findings: 4 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-961-spec`).

## Для власника

**Мета.** Усунути промах пошуку Untappd, коли крамниця подає броварню `SPO Brewery` з однолітерною переставною одруківкою в назві пива, а Untappd реєструє броварню як `Nano Brasserie SPO` і пише вінтаж римським календарним роком без арабських дужок (`Petits Fruits Rouges Du Jardin MMXXV`, 5,7%). Після впровадження, деплою та застосування вердиктів (`adjudicate`/`apply`) живий кран `68459` отримає рейтинг Untappd (`bid 6433389`).

**Що зміниться для тебе.**
- Після мерджу й деплою фіксу наступний прогін перевіряє `deployed` і запускає `adjudicate --issue 961`: рядок `68459` (`SPO Brewery / Petits Fruits Rogues Du Jardin`, 5,7%, зараз на крані) дістає вердикт `rescued` (`bid 6433389`), а `68475` — `unrescued`. Після застосування вердиктів (`apply` у сесії з правом запису або `npm run adjudicate -- --apply` на хості) `68459` розблоковується для лінкування, а `#961` лишається відкритим через `68475`.
- Рядок `68475` (`SPO Brewery / Saison Marc De Piont Noir`, 5,9%) і далі лишатиметься `not_found`, бо на Untappd існують два окремі записи 2024 року з тією самою назвою і тим самим ABV 5,9% (`bid 6216704` із 242 оцінками та дубль `bid 7024505` із 2 оцінками); для закриття `#961` після деплою знадобиться ручний пін `68475 → 6216704` або перемап `68475` у `#804`.
- Зміна зачіпає лише `lookupBeer`, `digitIdentity`, `extractYear` і пошуковий запит; `normalizeName` та `normalizeBrewery` не змінюються, тож збережені ключі `beers.normalized_name` і `beers.normalized_brewery` у БД лишаються чинними, а деплой проходить без `[deploy:hold]` і без міграцій.

**На чому стоїть рішення.**
- Жива проба `#961` на `origin/main` (`005bd6cd`) відхиляє обидва рядки (`probed: 2, rescued: 0, unrescued: 2`), хоча живий пошук Untappd повертає правильних кандидатів для обох `[проба]` (Тіло, П1).
- На крані `68459` діють дві причини одночасно: (а) `SPO Brewery` (`spo`) не проходить суворий гейт броварні проти `Nano Brasserie SPO` (`nano spo`, потрапляє лише в `relaxedPool`, де наближені стадії й `movedLetterRescue` вимкнено); (б) римський рік `MMXXV` (2025) не розпізнається як календарний рік, тож базова версія без року `4526759` (6,4%) обходить `MMXXV` (5,7%) у наближеній стадії через штраф за зайвий токен і перехоплює матч із хибним ABV `[проба]` (Тіло, П2, П5).
- У всьому каталозі з 65 884 пив рівно 10 записів мають токен `MMX`–`MMXXIX` (2010–2029), і кожен із них — календарний рік вінтажу зі збереженою непорожньою назвою після його зрізу; `BrewDog — MMXXX` (2030) лежить поза цим діапазоном і лишається недоторканим `[проба]` (Тіло, П3).
- У каталозі 594 пари різних записів однієї броварні поділяють однакову нормалізовану назву, цифри та ABV у межах допуску (включно з `Ржа (Red Wine BA)` / `Ржа (Whiskey BA)`), тому послаблення вимоги унікального `bid` у `movedLetterRescue` чи зниження `FLAGSHIP_MIN_RATINGS = 1000` для порятунку `68475` небезпечне `[проба]` (Тіло, П4).
- Додавання аліасу `spo` ↔ `nano spo` не змінює жодного з 1 775 відтворюваних непінених лінків поточного зліпка (`changed: 0`), а збереження `normalizeName`/`normalizeBrewery` незмінними гарантує нульову розбіжність зі збереженими ключами `beers` `[проба]` (Тіло, П5).
- Прийнятий евристичний ризик: якщо в майбутньому якась броварня назве пиво нерік-токеном із діапазону `MMX`–`MMXXIX`, він розглядатиметься як рік у `digitIdentity` і зрізатиметься в `nameIdentity` (з fallback через `restored`, якщо інших токенів немає) `[вимога власника]`.

**Ключові рішення.**
1. **Додати пару `['spo', 'nano spo']` у курований `ALIAS_PAIRS`, не додаючи `nano` в глобальний `BREWERY_NOISE`.** Відкинуто: додавати `nano` в `BREWERY_NOISE` — це поламало б бренди на кшталт `Nano Cinco` / `Mandrill Nano Brewing` (застереження вже зафіксовано в коді).
2. **Розпізнавати римські календарні роки `MMX`–`MMXXIX` (2010–2029) у `digitIdentity`, `extractYear`, `stripQueryTokenNoise` і `nameIdentity` (`src/domain/name-identity.ts`), не змінюючи `normalizeName` та `normalizeBrewery`.** Відкинуто: (а) змінювати `isNumericNoise` / `normalizeName` — це по-перше зачіпало б `normalizeBrewery` (`MMXXV Brewery` став би порожнім), а по-друге створило б розбіжність із уже збереженими в SQLite `beers.normalized_name` (пошук `listBeersByNormalized` / `resolvableOrphan` / `ensureOrphan` плодив би дублікати сиріт без бекфілу або міграції); (б) розширювати на `MMXXX` (`BrewDog — MMXXX` — назва пива).
3. **Не змінювати `hits.size === 1` у `movedLetterRescue` і поріг `FLAGSHIP_MIN_RATINGS = 1000` заради `68475`.** Відкинуто: вибирати за `rating_count` при менш ніж 1 000 оцінок або зливати дублі з однаковою нормалізованою назвою (П4 показала 594 пари однакового ABV, включно з різними бочковими витримками, чиї дужки зрізає `stripSearchNoise`).
- **Розглянуто стандартне:** виправити `68459` курованим піном замість змін у коді — відкинуто, бо `SPO Brewery` / `MMXXV` + одруківка є системним збігом трьох чинних правил, а кран `68459` зараз живий у пабах і повторюватиметься на нових вінтажах `SPO`.

**Що стане гірше.**
- У `digitIdentity`, `extractYear`, `stripQueryTokenNoise` і `nameIdentity` додається правило для токенів `MMX`–`MMXXIX` (2010–2029): нерік-токен із цього діапазону трактуватиметься як календарний рік.
- Рядок `68475` лишиться `not_found` після впровадження й `adjudicate`, тож блокуватиме автоматичне закриття `#961` до окремого рішення власника (пін `68475 → 6216704` або перемап у `#804`).

**Оцінка.**
- Оцінка власника: не запитувалась в автономному прогоні (мітка issue: `effort/M`).
- Оцінка автора: **S** (1 PR, до 4 задач у плані: курований аліас `['spo', 'nano spo']` + хелпери `parseRomanCalendarYear`/`stripRomanCalendarYears` у `normalize.ts`/`name-identity.ts`/`digit-identity.ts`/`matcher.ts` + модульні тести та оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: логіка і тести ~65%, оновлення `spec.md` і реплей ~35%. Дешевший варіант: залишити `68459` і `68475` на ручні піни без змін коду — втрачається автоматичне впізнавання нових кранів `SPO Brewery` і римських вінтажів `MMX`–`MMXXIX`.

**Питання до власника.**
1. Чи підтверджуєш звуження римських календарних років діапазоном `MMX`–`MMXXIX` (2010–2029) у `nameIdentity`/`digitIdentity`/`stripQueryTokenNoise` (зі збереженням `normalizeName`/`normalizeBrewery` незмінними) і залишення `68475` у `not_found` (під пін `68475 → 6216704` чи `#804`) без послаблення `hits.size === 1` у `movedLetterRescue`?

---

## 1. Рядки issue і проби

### Проба П1 — живий стан `#961` на `origin/main` (`005bd6cd`)

Зліпок: `fileSha256` `0d2dfb9fe08836ae7329f3795db709718e916f5d851482264e19e6c7b93df353`, `builtAt` `2026-12-08T07:03:32.315Z`, `schemaVersion: 52`.

Живі рядки `#961` у зліпку:
- `68459`: `SPO Brewery` / `Petits Fruits Rogues Du Jardin` (`5.7%`, `candidates_count: 5`, `review_class: matcher_bug`, зараз на крані `2026-12-08T00:00:09.450Z`).
- `68475`: `SPO Brewery` / `Saison Marc De Piont Noir` (`5.9%`, `candidates_count: 3`, `review_class: matcher_bug`, востаннє бачено `2026-11-24T12:00:12.315Z`).

`replay:issue --issue 961 --max-rows 10 --calls-per-row 8`:
`{"issue":961,"counts":{"rowsTotal":2,"probed":2,"rescued":0,"unrescued":2,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":52,"codeSchemaHead":52,"schemaMismatch":false}`

### Проба П2 — живі пошуки `data_agent_search` і трасування на `main`

1. `data_agent_search` для `"SPO Petits Fruits Rogues Du Jardin"` (єдиний щабель драбини `68459`) повернув 5 кандидатів `Nano Brasserie SPO`:
   - `bid 4526759`: `Petits Fruits Rouges Du Jardin` (`6.4%`, `rating_count: 199`);
   - `bid 6433389`: `Petits Fruits Rouges Du Jardin MMXXV` (`5.7%`, `rating_count: 145`; уже є в каталозі як `beers.id = 28496`);
   - `bid 5578276`: `Petits Fruits Rouges Du Jardin MMXXIII (2023)` (`6.2%`, `rating_count: 126`);
   - `bid 5025957`: `Petits Fruits Rouges Du Jardin MMXXII (2022)` (`7.4%`, `rating_count: 57`);
   - `bid 5988867`: `Petits Fruits Rouges du Jardin MMXXIV (2024)` (`6.2%`, `rating_count: 50`).
2. `data_agent_search` для `"SPO Saison Marc De Piont Noir"` (єдиний щабель драбини `68475`) повернув 3 кандидати `Nano Brasserie SPO`:
   - `bid 6216704`: `Saison Marc De Pinot Noir 2024` (`5.9%`, `global_rating: 3.74`, `rating_count: 242`; є в каталозі як `beers.id = 10258` під назвою `Saison Marc De Pinot 2024`);
   - `bid 5312562`: `Saison Marc De Pinot Noir (2023)` (`8.3%`, `global_rating: 4.1`, `rating_count: 146`);
   - `bid 7024505`: `Saison Marc De Pinot Noir (2024)` (`5.9%`, `global_rating: null`, `rating_count: 2`).
3. Локальна симуляція `diag961_sim.ts` на `main`:
   - `breweryAliases('SPO Brewery')` = `['spo']`, `breweryAliases('Nano Brasserie SPO')` = `['nano spo']`: `breweryAliasesMatch` = `false`, `breweryAliasContained` = `true` → усі кандидати йдуть у `relaxedPool` (`strictPool = []`), де наближений пошук і `movedLetterRescue` не запускаються.
   - Якщо тимчасово подати броварню в `strictPool` **без** розпізнавання `MMXXV`:
     - `68459` дає **хибний матч** на `bid 4526759` (`Petits Fruits Rouges Du Jardin`, `6.4%`) замість `6433389` (`MMXXV`, `5.7%`): `nearNameScore` дає `4526759` оцінку `0.9667`, а `6433389` — `0.9367` (штраф `-0.03` за нерозпізнаний токен `mmxxv`), тож `4526759` одноосібно виграє Stage 2a.5 без ABV-перевірки.
     - `68475` лишається `not_found`: у Stage 2a.5 усі три кандидати ділять `0.95` (`242 < FLAGSHIP_MIN_RATINGS = 1000`), а в `movedLetterRescue` фільтр ABV відсікає `5312562` (`8.3%`), лишаючи 2 різні `bid` (`6216704` і `7024505`) → `hits.size === 2 !== 1` → `not_found`.

### Проба П3 — римські календарні роки в каталозі (`probe_961_roman.ts`, `probe_961_impact.ts`)

Усі 65 884 злінковані записи `beers` зліпка:
- Токени `MMX`–`MMXXIX` (2010–2029) зустрічаються в **10** пивах каталогу: `MMXVI` (`69688`), `MMXVIII` (`1721`), `MMXXIII` (`26807`), `MMXXIV` (`8067`, `18757`, `46932`, `64011`), `MMXXV` (`28496`, `28619`, `66150`). Усі 10 позначають календарний рік вінтажу й зберігають непорожній корінь після зрізу (`abricot`, `ris`, `zwanze`, `petits fruits rouges du jardin` тощо).
- Єдиний запис із токеном `MMXXX` (`44284`: `BrewDog — MMXXX`, 10%) лежить за межами `2010–2029` і лишається незмінним.
- У всьому каталозі немає жодного пива броварні з назвою, де `MMX`–`MMXXIX` позначав би не рік, а в активних сиротах немає інших рядків `SPO Brewery` або з `MMX`–`MMXXIX`.

### Проба П4 — пари однакового `(normalized_brewery, normalized_name, digits)` і сумісного ABV (`probe_961_dups.ts`)

Скан усіх злінкованих пив каталогу виявив **594** пари різних `untappd_id` з однаковим `(normalized_brewery, normalized_name, digits)` і `|ΔABV| ≤ 0.3` — включно з різними стилями (`Blanche de Namur` vs `Blanche de Namur IPA`, `Smoked Porter` vs `Smoked Stout`) та різними бочковими витримками (`Ржа (Red Wine BA)` vs `Ржа (Whiskey BA)` — `11.3%`), у яких `stripSearchNoise` зрізає дужки. Це доводить, чому послаблення `hits.size === 1` у `movedLetterRescue` або зниження `FLAGSHIP_MIN_RATINGS = 1000` небезпечне.

### Проба П5 — спайк змін (`probe_961_spike.ts`, обидва варіанти)

- У спайку v1 (`replay:links` + `replay:diff` на `snapshot.db` із `['spo', 'nano spo']`): `compared: 1775, changed: 0, onlyInBefore: 0, onlyInAfter: 0`.
- У спайку v2 (зі збереженням `normalizeName` і `normalizeBrewery` незмінними; римські роки знімаються в `nameIdentity`, `stripQueryTokenNoise` і парсяться в `digitIdentity`):
  - Наявні набори тестів `name-identity.test.ts` (16), `normalize.test.ts` (161), `digit-identity.test.ts` (275), `matcher.test.ts` (243), `untappd-lookup.moved-letter.test.ts` (18), `untappd-lookup.test.ts` (292) — разом **1 005 тестів** зелені.
  - Симуляція `lookupBeer` на збережених відповідях П2:
    - `68459` → `matched` (`bid 6433389`, `Petits Fruits Rouges Du Jardin MMXXV`, `5.7%`);
    - `68475` → `not_found`.
  - `readNameDigits('Petits Fruits Rouges Du Jardin MMXXV')` → `years: ['2025']`, `digitIdentity` проти `2025` → `'same'`, проти `2024` → `'different'`; `normalizeName` зберігає `'petits fruits rouges du jardin mmxxv'`.

## 2. Зміни в коді та межі

1. **Курований аліас броварні (`src/domain/brewery-aliases.ts`):**
   - Додати пару `['spo', 'nano spo']` до `ALIAS_PAIRS` (перевірено `normalizeBrewery('SPO Brewery') === 'spo'` і `normalizeBrewery('Nano Brasserie SPO') === 'nano spo'`).
   - `BREWERY_NOISE` і `normalizeBrewery` у `src/domain/normalize.ts` не змінюються (`nano` лишається значущим токеном).
2. **Римські календарні роки `MMX`–`MMXXIX` (`src/domain/normalize.ts`, `src/domain/name-identity.ts`, `src/domain/digit-identity.ts`, `src/domain/matcher.ts`):**
   - У `src/domain/normalize.ts` додати спільні хелпери `parseRomanCalendarYear(token: string): string | null` (для автономних токенів діапазону `MMX`–`MMXXIX`, 2010–2029, нечутливо до регістру: `^mm(x|xx)(ix|iv|v?i{0,3})?$`, повертає `'2010'`–`'2029'`) та `stripRomanCalendarYears(norm: string): string`.
   - `normalizeName` та `isNumericNoise` **не змінюються** — збережені `beers.normalized_name` і `beers.normalized_brewery` у БД лишаються узгодженими без міграції та бекфілу (`listBeersByNormalized`, `resolvableOrphan`, `ensureOrphan` у `src/storage/beers.ts` не розходяться зі старими рядками).
   - У `nameIdentity` (`src/domain/name-identity.ts`) пропустити результат `normalizeName(rawName)` через `stripRomanCalendarYears(...)` до перевірки `hasIdentity` (тож `Petits Fruits Rouges Du Jardin MMXXV` дає `'petits fruits rouges du jardin'`, `restored: false`; якщо після зрізу не лишилось інших токенів, працює наявний fallback на `baseNormalize` з `restored: true`, як і для `2025`).
   - У `stripQueryTokenNoise` (`src/domain/normalize.ts`) прибирати автономні римські календарні роки без `#` попереду (`(?<!#)\bmm(?:xx|x)(?:ix|iv|v?i{0,3})?\b`), як і `19xx`/`20xx`, щоб зайвий римський рік у крамниці не занулював пошук на Untappd із `(2025)`.
   - У `readOrdinaryNameDigits` (`src/domain/digit-identity.ts`) розпізнавати автономні токени `MMX`–`MMXXIX` (окрім маркованих `#`/`no.`/`nr.` через `HASH_MARKER_BEFORE`) як календарний рік у `years` (`Set<string>`, тож `(MMXXIV / 2024)` дає одне значення `'2024'`), маскуючи зчитаний токен пробілом перед обчисленням `hasLetters`.
   - У `extractYear` (`src/domain/matcher.ts`) узгоджено читати як `19xx`/`20xx`, так і `parseRomanCalendarYear` (щоб `collabTokenBoundaryRescue` бачив римський рік так само, як арабський).
3. **Межі та післядеплойний порядок:**
   - `movedLetterRescue` (`hits.size === 1`), `FLAGSHIP_MIN_RATINGS = 1000`, `DOMINANCE_RATIO = 5`, `ABV_TOLERANCE = 0.3`, `normalizeName`, `normalizeBrewery`, схема БД і розширення не змінюються.
   - Оновити `spec.md` (опис `nameIdentity`, `stripQueryTokenNoise` та `readNameDigits` щодо римських календарних років `MMX`–`MMXXIX`).
   - **Після мерджу і деплою фіксу:** оскільки заблокований рядок `matcher_bug` (#421/#697) не повертається до enrich-крону сам по собі після простого деплою, наступний прогін перевіряє `deployed` → `closeout` → запускає `adjudicate --issue 961` (`68459` отримує `rescued`, `68475` — `unrescued`). Застосування вердиктів (`apply` у сесії з правом запису або `npm run adjudicate -- --apply` на хості) фіксує позитивний доказ для `68459` (розблоковує рядок для збагачення/лінкування) і маркер `unrescued` для `68475`; `#961` лишається відкритим, доки власник не розв'яже `68475` (пін `68475 → 6216704` або перемап у `#804`).

## 3. Тести й доказ

- Модульні тести в `src/domain/normalize.test.ts`, `src/domain/name-identity.test.ts`, `src/domain/digit-identity.test.ts`, `src/domain/matcher.test.ts`, `src/domain/untappd-lookup.moved-letter.test.ts`:
  - `parseRomanCalendarYear` / `stripRomanCalendarYears`: валідні `MMX` (`2010`), `MMXVI` (`2016`), `MMXXV` (`2025`), `MMXXIX` (`2029`), невалідні (`MMXXX`, `MM`, `IV`, `MMXXL`, `mmxxv-foo`);
  - `normalizeName('Petits Fruits Rouges Du Jardin MMXXV')` і `normalizeBrewery('MMXXV Brewery')` лишаються незмінними (`'mmxxv'` зберігається в обох);
  - `stripQueryTokenNoise` прибирає `MMXXV`, зберігає `MMXXX` і `#MMXXV`;
  - `nameIdentity` зрізає `MMXXV`, зберігає `MMXXX`, і дає `restored: true` на суто рік-рядку `'MMXXV'`;
  - `readNameDigits` / `digitIdentity`: `MMXXV` ↔ `2025` дає `'same'`, `MMXXV` ↔ `MMXXIV` дає `'different'`, `MMXXIII (2023)` дає `years: ['2023']` без дубля, `#MMXXV` не потрапляє в `years`;
  - `breweryAliases('SPO Brewery')` включає `'nano spo'`, `breweryAliasesMatch` проти `'Nano Brasserie SPO'` є `true`;
  - фікстури `#961` у `untappd-lookup.moved-letter.test.ts`:
    - `68459` (`SPO Brewery / Petits Fruits Rogues Du Jardin`, 5,7%) проти 5 кандидатів П2 → `matched` `bid 6433389` (`5.7%`);
    - негативний тест без вхідного ABV або з суперечливим ABV (`6.0%`) на тих самих кандидатах → `not_found`;
    - `68475` (`SPO Brewery / Saison Marc De Piont Noir`, 5,9%) проти 3 кандидатів П2 (з дублем `6216704` і `7024505`) → `not_found` (перевіряє утримання rescue на дублі).
- У PR реалізації: повний гейт (`npm run typecheck && npm test`), `replay:links` проти `origin/main` (`0` змін), `replay:issue --issue 961` (`68459` rescued, `68475` unrescued через дубль Untappd) і оновлення `spec.md`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `68459` (`SPO Brewery / Petits Fruits Rogues Du Jardin`, 5,7%) рятується на `bid 6433389` (`MMXXV`, 5,7%) | Модульний тест + `replay:issue-diff` у PR реалізації; далі `adjudicate` + `apply` на проді | Аліас `['spo', 'nano spo']` відкриває `strictPool`, зріз `MMXXV` у `nameIdentity` урівнює `4526759` і `6433389` у Stage 2a.5, а `movedLetterRescue` обирає `6433389` за ABV | сильна на дату проби |
| Токени `MMX`–`MMXXIX` у каталозі позначають лише календарні роки | Проба П3 на 65 884 пивах каталогу + тести меж (`MMXXX`, `#MMXXV`) | Усі 10 збігів у каталозі — роки вінтажів; `MMXXX` виключено | сильна |
| Збережені `beers.normalized_name` і `normalizeBrewery` не розходяться з новими рядками | Незмінність `normalizeName` і `normalizeBrewery` (перевірка в П5 + тести) | Ключі в `src/storage/beers.ts` (`resolvableOrphan`, `ensureOrphan`) не потребують міграції й не плодять дублікатів | сильна |
| Збереження `hits.size === 1` захищає від помилкових збігів на 594 парах | Проба П4 (594 пари, incl. `Ржа (Red Wine BA)` / `(Whiskey BA)`) + негативний тест `68475` | Дужки прибираються `stripSearchNoise`, тому різні варіанти збігаються по тексту й ABV | сильна |
| Каталоговий `/match` не ламає чинних кранів | Проба П5 `replay:diff` (`changed: 0` з `1775`) + перевірка в PR реалізації | Аліас `spo`/`nano spo` та зміни `nameIdentity` не змінюють жодного з 1 775 живих лінків | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: сам деплой не розблоковує `68459` (`#421`/`#697`), а `68475` блокує автоматичне закриття `#961` | виправлено | Додано явну післядеплойну послідовність `deployed` → `closeout` → `adjudicate` → `apply` (хто застосовує) і статус `68475` у «Що зміниться для тебе» та §2 |
| 2 | 6: зміна `normalizeName` без міграції/бекфілу створює розбіжність зі збереженими `beers.normalized_name` у БД (`src/storage/beers.ts`) | виправлено | Перенесено зняття римських календарних років із `normalizeName` у `nameIdentity` (`src/domain/name-identity.ts`), лишаючи `normalizeName` незмінним і гарантуючи 0 дрейфу в БД (перевірено спайком v2) |
| 3 | 6: розширення `isNumericNoise` зачіпало `normalizeBrewery` (`MMXXV Brewery`) | виправлено | Вилучено зміну `isNumericNoise`; `normalizeBrewery` не змінюється, римські роки знімаються лише в `nameIdentity`, `stripQueryTokenNoise` і `digitIdentity` |
| 4 | 2: `[виведення]` про те, що броварні ніколи не назвуть нерік словом `MMX`–`MMXXIX`, не випливає з 10 прикладів каталогу | виправлено | Переформульовано як явно прийнятий евристичний ризик із fallback-захистом `restored` у «На чому стоїть рішення» |

