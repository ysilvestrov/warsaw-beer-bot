# Підтвердження польських дробів хмелю («2/20», «3/20», «5/39») контекстом пари у `digitIdentity` (issue #1088)

Дата: 2026-12-15
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 648253d (author: agy) — 0 findings: 0 fixed, 0 rejected

## Для власника

**Мета.** Усунути промах матчингу та пошуку Untappd, коли кран або крамниця записує польський експериментальний дріб хмелю (`2/20`, `3/20`, `5/39`) без локальної позначки `EXP` чи слів `Polish Hops`, а парний запис Untappd цю позначку несе (наприклад, `Amora Preta & 3/20` проти `Amora Preta & Exp 3/20`). Після впровадження живий рядок #1088 (`68323`) та аналогічні майбутні пари не відсіюватимуться цифровим фільтром і зможуть знайти точне пиво без ручних правок.

**Що зміниться для тебе.**
- Живий рядок #1088 (`RECRAFT Brewery / Hazy Polish IPA Amora Preta & 3/20 14°` @ `4.8%`) після фіксу й деплою автоматично рятуватиметься на точний запис `ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20` (`bid 5487910`).
- Пари, де одна сторона явно позначає польський хміль (`EXP 3/20`, `Polish Hops`, броварня `PolishHops` чи ланцюг із підтвердженим кодом хмелю), а друга несе той самий голий дріб без маркерів дати чи партії, перестануть відхилятися як конфлікт чисел.
- Схема БД не змінюється, міграцій немає; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На поточному `main` (`964c3fba`) жива проба #1088 відхиляє єдиний рядок (`probed: 1, rescued: 0, unrescued: 1`), хоча живий пошук Untappd за поточним запитом `RECRAFT Hazy Polish IPA Amora Preta 20` уже повертає `ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20` (`bid 5487910`, `4.8%`, `rating_count: 261`) єдиним кандидатом `[проба]` (П1, П2).
- Причина відмови — цифровий фільтр: `3/20` на вході без `EXP`/`PolishHops` читається як звичайні числа `["20", "3"]`, тоді як на кандидаті `Exp 3/20` стає кодом хмелю `PolishHops:3/20` із порожніми `numbers`, через що `digitIdentity` повертає `'different'` і відкидає `5487910` до стадій назв; при знятті цифрової відмови пошукова стадія вже знаходить `5487910` `[проба]` (П2).
- У поточному зліпку (`67 147` пив, `4 231` злінкованих `match_links`, `979` активних сиріт) дроби `2/20`, `3/20`, `5/39` трапляються рівно в `14` записах `beers` (`13` уже злінкованих польських крафтових пив і `68323`) і в жодному хибному записі; серед `7` `match_links`, що згадують ці дроби, зміна не змінює жодного вердикту; `68323` — єдина активна сирота з цими дробами `[проба]` (П3).
- Локальний матчер каталогу (`matchPrepared`) на `main` для `68323` проти вже збереженого запису `7522` (`Polish Hazy IPA: Amora Preta & Exp 3/20`) додатково обмежений порогом цілорядкового нечіткого збігу (`fuzzy = 0.6774 < 0.75` через порядок слів і токен `exp`), що є окремою межею поза цифровим фільтром `[проба]` (П3).
- Зміна потребує нового речення у `spec.md` (у правилі #664 «номерні хмелі»), тому належить до повного циклу `[виведення]`.

**Ключові рішення.**
1. **Симетричне взаємне підтвердження польських дробів (`2/20`, `3/20`, `5/39`) усередині контекстного `digitIdentity`, без зміни самотнього `readNameDigits(name)`.**
   Коли одна сторона в контекстному виклику `digitIdentity` уже підтвердила `PolishHops:<дріб>` за чинними правилами #664, а друга сторона несе той самий чистий дріб (не заблокований маркерами `kegged`/`#`/`batch`/…, не тричастинною датою і не приклеєний до числа/літери), цей дріб теж визнається як `PolishHops:<дріб>` у межах цієї пари. Відкинуто: курований список назв сортів хмелю (`Amora Preta`, `Książęcy`, …) у `findHopSpans` (крихкий до нових сортів і помилок написання на зразок `Vermehlo`), а також ослаблення для самого поєднання слів `Polish` + `IPA` (прямо заборонено спекою #664).
2. **Не змінювати побудову пошукового запиту (`cleanSearchQuery` / `searchQueryLadder`).**
   Живий пошук уже знаходить `5487910` єдиним кандидатом за поточним запитом (П2). Відкинуто: підставляти `Exp` перед `3/20` у запиті — це звужувало б запити для пив Untappd без `Exp` у назві (як `38816` `POLISH HAZY IPA: 3/20 & KSIĄŻĘCY`).
3. **Не змінювати поріг чи токен-покриття `matchPrepared` у `matcher.ts` у межах цієї спеки.**
   П2 показує, що `lookupBeer` рятує `68323` через поточну `Stage 2a.5`. Відкинуто: чіпати глобальний `FUZZY_THRESHOLD = 0.75` у `matcher.ts` — це змінило б матчинг для всього каталогу з `67 147` пив.
- **Розглянуто стандартне:** одноразовий курований пін (`decisions/`) для `68323` → `5487910` — відкинуто, бо не лікує механізм для наступних релізів польських експериментальних хмелів без `EXP` на крані.

**Що стане гірше.**
- Якщо жодна зі сторін не має ані `EXP`, ані `Polish Hops` (і жодної іншої явної ознаки #664), а лише одна з них містить голий `3/20`, підтвердження не спрацює (коли обидва боки мають голий `3/20`, вони вже збігаються як звичайні числа `'same'`).
- Поки `68323` не буде врятовано й зв'язано з `5487910` через `lookupBeer`, локальний `matchPrepared` (`/match`, `refresh-ontap`) для формулювання `Hazy Polish IPA Amora Preta & 3/20 14°` проти `7522` (`Polish Hazy IPA: Amora Preta & Exp 3/20`) і далі повертатиме `null` через порядок слів і токен `exp` (`fuzzy = 0.6774 < 0.75`, П3). Після зв'язування крани підхоплюватимуться через `match_links`.
- Теоретично, якщо в одного пивовара співіснуватимуть два різних пива з однаковою назвою без цифр, де одне має `EXP 3/20` (хміль), а інше — голий `3/20` як номер партії без слів `batch`/`#`/дати, підтвердження визнає їх одним хмелевим кодом; у поточному зліпку таких колізій немає (П3).

**Оцінка.**
- Оцінка власника: не запитувалась у цій автономній сесії (мітка на issue #1088: `effort/M`).
- Оцінка автора: **S** (1 PR, до 3 задач у плані: тести + контекстне взаємне підтвердження у `digit-identity.ts` + оновлення `spec.md`, доказ `replay:links` і `replay:issue`). Розклад: логіка й модульні тести ~55%, оновлення `spec.md` і доказ реплею ~45%. Дешевший варіант: курований пін (`decisions/`, XS) — відкинуто, бо не усуває причину для майбутніх кранів.

**Питання до власника.**
1. Чи прийнятно залишити `matchPrepared` у `src/domain/matcher.ts` без зміни нечіткого порогу `0.75`, покладаючись на порятунок `68323` через `lookupBeer` і подальше утримання кранів через `match_links`?

---

## 1. Механізм і проби

### Проба П1 — живий стан #1088 на `origin/main` (`964c3fba`)

Зліпок: `fileSha256` `98338c546c45b0d138474eeff20020d11e191dd869ef9d2f3e33995d5a0cceaf`, `builtAt` `2026-12-15T06:04:37.807Z`, `schemaVersion: 53`.

Живий рядок #1088 у зліпку:
- `68323`: `RECRAFT Brewery` / `Hazy Polish IPA Amora Preta & 3/20 14°` (`abv: 4.8`, `style: "Hazy Polish IPA"`, `candidates_count: 1`, `review_class: matcher_bug`, `review_note`: `Name word-order/descriptor divergence vs exact same-brewery candidate (candidates present). → #938`, `candidates_summary`: `ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20 (bid 5487910, 4.8%, IPA - New England / Hazy)`).

`replay:issue --issue 1088 --max-rows 11 --calls-per-row 8`:
`{"issue":1088,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":11,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`.

### Проба П2 — живий пошук `data_agent_search` і трасування `lookupBeer`

1. `searchQueryLadder("RECRAFT Brewery", "Hazy Polish IPA Amora Preta & 3/20 14°")` дає один запит:
   `["RECRAFT Hazy Polish IPA Amora Preta 20"]` (`/` замінено на пробіл, односимвольний `3` відсіяно `MIN_QUERY_TOKEN_LENGTH = 2`).
2. `data_agent_search` із точним запитом `"RECRAFT Hazy Polish IPA Amora Preta 20"` повернув рівно одного кандидата:
   - `bid 5487910`: `ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20` (`abv: 4.8`, `style: "IPA - New England / Hazy"`, `brewery_alias: ["browar recraft", "recraft brewery"]`, `rating_count: 261`).
3. Локальне трасування `lookupBeer` (`probe-1088.ts`) на `964c3fba` із цим кандидатом:
   - На поточному коді `lookupBeer` повертає `not_found`.
   - `readNameDigits("Hazy Polish IPA Amora Preta & 3/20 14°")` дає `numbers: ["20", "3"], grades: ["14"]` без `hops` (`findHopSpans` вимагає `EXP`, `PolishHops` у `localRegion` чи полі броварні або ланцюга до вже підтвердженого хмелю).
   - `readNameDigits("Polish Hazy IPA: Amora Preta & Exp 3/20")` дає `numbers: [], hops: ["PolishHops:3/20"]`.
   - `digitIdentity` (`src/domain/digit-identity.ts`) не знаходить `["20", "3"]` серед `candidate.numbers` і повертає `'different'`, тому `matchAgainst` відкидає `5487910` до будь-якої стадії назв.
   - Симуляція проходження `digitIdentity` (видалення `3/20` з `input` і `3/20` з `cand`, залишаючи `Exp` у `cand` і порядок слів `"hazy polish amora preta"` проти `"polish hazy amora preta exp"`) у `lookupBeer` дає `matched` (`5487910`) через `Stage 2a.5` (`nearNameScore`).

### Проба П3 — охоплення каталогу, лінків кранів та `matchPrepared` (`snapshot.db`)

Скрипти `probe-1088-cat.ts` і `probe-1088-fuzzy.ts` перевірили весь зліпок (`67 147` записів `beers`, `4 231` злінкованих `match_links`, `979` активних сиріт):
- У `beers` рівно `14` записів містять `2/20`, `3/20` або `5/39`: `13` уже мають `untappd_id` (крафтові сорти `ReCraft`, `BROFAKTURA`, `Maryensztadt`) і `1` є активною сиротою (`68323`, #1088). Жоден нехмелевий запис (наприклад, `Equilibrium / Super Fractal Mandelbrot Set (12/20)`, `DouGall's / 02/20`, `Browar Stu Mostów / X Anniversary 3/10`, `ATELIER VRAI / ... 2/5`) не належить до множини `POLISH_FRACTIONS`.
- Серед усіх `match_links` рівно `7` рядків містять `2/20`, `3/20` або `5/39` (зокрема `1174`–`1176`, `167282` — обидва боки вже `PolishHops` або `same`/`number-fallback`; `580`, `73429` — лише `23' 2/20 + Amora Preta` без `PolishHops` на жодному боці; `130565` — сама сирота `68323`). Жоден злінкований рядок `match_links` не змінює `digitIdentity`.
- `matchPrepared` (`src/domain/matcher.ts`) на `main` повертає `null` для `68323` проти вже наявного запису `7522` (`bid 5487910`); цілорядковий `fuzzy('recraft hazy polish amora preta', 'recraft polish hazy amora preta exp')` дорівнює `0.6774 < 0.75`, тож навіть при `'same'` від `digitIdentity` сам `matchPrepared` без зміни порогу `matcher.ts` не зведе `68323` до `7522`.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/digit-identity.ts` та `spec.md` (без змін у `normalize.ts`, `untappd-lookup.ts`, `matcher.ts` або захищених файлах БД):

1. **Взаємне підтвердження польських дробів хмелю у контекстному `digitIdentity` (`src/domain/digit-identity.ts`):**
   - Розширити `findHopSpans(name, context, side, peerConfirmedPolish?: ReadonlySet<string>)`: під час проходу по `FRACTION_HOP` (після перевірок `POLISH_FRACTIONS.has(fraction)`, `completeCode(name, span)` і `!FRACTION_MARKER.test(scan.slice(0, span.start))`), якщо `peerConfirmedPolish?.has(fraction)` істинне, також зараховувати `span` як `{ ...span, kind: 'hop', id: 'PolishHops:' + fraction }`.
   - Розширити `readProfile(name, context, side, peerConfirmedPolish?: ReadonlySet<string>)` для передавання цього параметра. Самотній публічний `readNameDigits(name)` параметр не отримує й поводиться так само, як раніше.
   - У `digitIdentity(input, candidate, context)` за наявності `context`:
     1. Виконати перший прохід `readProfile` для обох сторін (`input`, `candidate`), як зараз.
     2. Виділити множину підтверджених польських дробів з першого проходу кожної сторони (`PolishHops:<fraction>` у `hops`, без урахування другого проходу — щоб виключити циклічне самопідсилення та зберегти симетрію).
     3. Якщо парна сторона підтвердила бодай один `PolishHops:<fraction>`, повторно прочитати цю сторону через `readProfile(..., peerConfirmedPolish)` і передати у подальші перевірки `digitIdentity`.
   - Межі зберігаються повністю: `completeCode` і далі відкидає тричастинні дати (`3/20/2026`, `2026 / 3/20`), `FRACTION_MARKER` відкидає `(kegged 3/20)`, `#3/20`, `series 3/20`, `batch 3/20`, а дроби поза `POLISH_FRACTIONS` (`2/2`, `3/10`, `12/20`) лишаються звичайними числами.
   - Усі наявні місця виклику `digitIdentity` (`untappd-lookup.ts`, `matcher.ts`, `web-fallback.ts`, `beers.ts`, `enrich.ts`, `dedupe-brewery-aliases.ts`, `digitsCompatibleAsPeers`) уже передають `context` із обома сторонами, тому підхоплюють правило автоматично.
2. **Оновлення `spec.md`:**
   - У розділі про ідентичність цифр (#664, «номерні хмелі») доповнити правило польських дробів `2/20`, `3/20`, `5/39`: якщо в контекстному порівнянні пари одна сторона вже підтвердила `PolishHops:<дріб>` за явними правилами вище, парний бік із тим самим чистим дробом (без маркерів дати чи серії) визнає його тим самим кодом `PolishHops:<дріб>` у межах цієї пари.

## 3. Тести й доказ

- **Модульні тести:**
  - `src/domain/digit-identity.test.ts`:
    - `digitIdentity` із контекстом `#1088` (`RECRAFT Brewery` / `Hazy Polish IPA Amora Preta & 3/20 14°` проти `ReCraft` / `Polish Hazy IPA: Amora Preta & Exp 3/20`) → `'same'`, включно зі зворотним напрямком (`candidate → input`);
    - `digitIdentity` із `EXP 3/20` на вході та голим `3/20` на кандидаті поза `PolishHops` → `'same'`;
    - негативні межі не ламаються: голий `3/20` проти `IPA` без `3/20` → `'different'`; `3/20` проти `EXP 2/20` (інший дріб) → `'different'`; `(kegged 3/20)` / `#3/20` / `series 3/20` / `3/20/2026` / `2026 / 3/20` проти `EXP 3/20` → `'different'`; `PŁ167 x 3/20 x 2/2` проти `PŁ167 x EXP 3/20` → `'different'`; `readNameDigits('Hazy Polish IPA Amora Preta & 3/20 14°')` без контексту лишається `{ numbers: ['20', '3'], grades: ['14'], ... }`.
  - `src/domain/untappd-lookup.test.ts`:
    - точний сценарій #1088 (`RECRAFT Brewery` / `Hazy Polish IPA Amora Preta & 3/20 14°` @ `4.8%` проти `ReCraft — Polish Hazy IPA: Amora Preta & Exp 3/20`, `bid 5487910`) → `matched` `bid 5487910`;
    - негативний сценарій із тим самим входом і кандидатом `EXP 2/20` замість `EXP 3/20` → `not_found`.
- **Доказ у PR реалізації:** повний гейт (`npm run typecheck && npm test`), `replay:links` (`changed: 0` проти `origin/main`), `replay:issue --issue 1088` (`1` з `1` rescued), оновлення `spec.md` та план у `docs/superpowers/plans/2026-12/`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `68323` (`Hazy Polish IPA Amora Preta & 3/20 14°`) рятується на `5487910` (`Polish Hazy IPA: Amora Preta & Exp 3/20`) у `lookupBeer` | Модульні тести `untappd-lookup.test.ts` та `replay:issue-diff` у PR реалізації | Живий пошук П2 знаходить `5487910` єдиним кандидатом, а взаємне підтвердження `3/20` знімає єдину відмову на `digitIdentity` | сильна на дату проби |
| Межі #664 для маркованих/датових дробів (`kegged 3/20`, `#3/20`, `3/20/2026`, `2/2`, інший дріб `2/20`) і безконтекстного `readNameDigits` зберігаються | Тести `digit-identity.test.ts` та `untappd-lookup.test.ts` | Перевірка `completeCode`, `FRACTION_MARKER`, належності до `POLISH_FRACTIONS` та вимога точного збігу дробу зі значенням парної сторони | сильна |
| Зміна не ламає жодного з `4 231` злінкованих `match_links` у поточному зліпку | Проба П3 (`0` змін на всіх `7` `match_links` із дробами) + `replay:diff` у PR реалізації | Безконтекстний `readNameDigits` незмінний, а в контекстних парах `match_links` жоден злінкований рядок не переходить у `different` | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| — | `codex/gpt-6.1-sol` @ `648253d` | — | 0 знахідок |
