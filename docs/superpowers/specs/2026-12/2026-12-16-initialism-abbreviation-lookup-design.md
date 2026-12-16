# Узгодження ініціалізмів і стильових абревіатур у пошуку Untappd (issue #511)

Дата: 2026-12-16
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 2fca396 (author: agy) — 3 findings: 3 fixed, 0 rejected

## Для власника

**Мета.** Усунути промах пошуку Untappd, коли крамниця подає назву пива коротким ініціалізмом (`LSD`) або стильовою абревіатурою (`AIPA 15,5°`, `Ipa`), а Untappd реєструє те саме пиво під повною назвою (`Light Sour Delicious`, `American IPA`, `India Pale Ale`) в тій самій пивоварні та з тією самою міцністю (ABV). Після впровадження всі три живі рядки #511 (`30036`, `37448`, `37541`) автоматично знаходитимуться при строгому збігу пивоварні й ABV.

**Що зміниться для тебе.**
- Живі рядки #511 (`Moczybroda Brewery / LSD` @ `3.5%`, `Otwocki Brewery / AIPA 15,5°` @ `6.3%`, `De facto Brewery / Ipa` @ `4.7%`) після фіксу й деплою рятуватимуться на точні записи `Moczybroda — Light Sour Delicious` (`bid 3302091`), `Browar Otwocki — American IPA` (`bid 6846184`) і `Browar De Facto — India Pale Ale` (`bid 5300111`).
- Глобальний матчер каталогу (`/match`, `replay:links`), нормалізація назв у ньому і схема БД не змінюються; деплой звичайний (без `[deploy:hold]` і без міграцій).

**На чому стоїть рішення.**
- На поточному `main` (`71963768`) жива проба #511 відхиляє всі три рядки (`rescued: 0, unrescued: 3`), хоча живий пошук Untappd повертає всі три цільові записи з точним ABV у межах `0.3%` і неповними сторінками (`3`, `12` і `8` хітів при ліміті `ALGOLIA_HITS_PER_PAGE = 15`) `[проба]` (П1, П2).
- У живій відповіді для `37541` (`De facto / Ipa` @ `4.7%`) є два пива з однаковим ABV (`India Pale Ale` `4.7%` і `IPA Single Hop Citra` `4.7%`), а для `30036` (`LSD`) цільовий запис має `alias_alt: ["LSD"]`, але `37448` (`AIPA`) і `37541` (`Ipa`) не мають `alias_alt`; отже, потрібен саме розбір ініціалізмів і стильових абревіатур, а не лише опора на `alias_alt` `[проба]` (П2).
- Дозволяти довільне згортання за початковими літерами для слів зі списку стилів (`STYLE_WORDS`) небезпечно: у каталозі `Cloudwater` має `IPA` (6.0%) і `Intentionally Positive Affirmation` (6.5%), а `Lakefront` — `IPA` (6.7%) і `Imperial Pumpkin Ale` (9.5%). Тому для токенів зі `STYLE_WORDS` допускається лише скінченний словник розширень стилів (`ipa`, `apa`, `aipa`, `dipa`, `tipa`, `neipa`), а для інших однотокенних назв (3–10 літер) — точний збіг перших літер слів кандидата `[проба]` (П3).
- За цим правилом на всьому каталозі з 66 171 злінкованого пива зафіксовано `0` колізій при сумісному ABV і `4` пари на різних ABV (`Luckymen`, `Underwood`, `The Bad Beaver`, `Lisopylka`), які відсікаються вимогою узгодженого ABV `[проба]` (П3).
- Перевірка збережених 3-елементних `candidates_summary` (наявних для 331 із 977 активних сиріт; решта 646 сиріт не мають збережених кандидатів у зліпку) підтверджує спрацювання лише на рядках #511 (`30036`, `37541`) без жодного стороннього збігу в цих зведеннях, а для `37448` спрацювання перевірено на повній 12-елементній відповіді живого пошуку `[проба]` (П2, П4).

**Ключові рішення.**
1. **Вузьке уточнення відмови `initialismRescue` лише у відхилених суворих пулах `lookupBeer`, без зміни `normalizeName`, `STYLE_WORDS` і `/match`.** Відкинуто: додавання розширень абревіатур до `nameIdentity` чи глобального `normalizeName` — це змінило б поведінку `/match` і підмінило б Stage 2a/2a.5 замість роботи лише після їхньої відмови.
2. **Розділення: скінченна таблиця `STYLE_ABBR` для `STYLE_WORDS` vs загальний ініціалізм для нестильових токенів довжиною 3–10 літер.** Відкинуто: загальний ініціалізм на `STYLE_WORDS` (дає помилкові збіги на кшталт `IPA → Imperial Pumpkin Ale` за П3) та 2-літерні ініціалізми (надто великий ризик випадкових колізій на двох словах). Відкинуто також покладання лише на `alias_alt`: це не рятує `37448` (`AIPA`) і `37541` (`Ipa`).
3. **Узгоджений ABV і заборона прихованої конкуренції: відомий ABV у кожного кандидата-розширення та неповна сторінка пошуку (`< ALGOLIA_HITS_PER_PAGE`).** Відкинуто: ігнорування кандидатів-розширень із `abv == null` (інакше `Lemon Sour Dream @ null` не блокує вибір `Light Sour Delicious @ 3.5%`), прийняття результату при обрізаній відповіді (`>= 15` хітів може ховати другого конкурента за межею сторінки) та допуск укорочених ретраями `#271`/`#353` назв (`origClean === inputClean` блокує `AIPA, Raspberry` → `AIPA`).
- **Розглянуто стандартне:** опертися виключно на `alias_alt` у строгому пулі чи ручні піни `decisions/` — відкинуто, бо для `37448` та `37541` Algolia не містить `alias_alt`, а ручні піни не закривають повторювані крани з `AIPA`/`IPA`/ініціалізмами.

**Що стане гірше.**
- Рядки з ініціалізмом або стильовою абревіатурою, де крамниця **не** передала ABV (`abv: null`), де довжина ініціалізму менша за 3 літери, де сторінка пошуку Algolia заповнена до межі (`>= 15` хітів), де є інший кандидат-розширення з невідомим ABV або де назва кандидата містить зайві слова поза абревіатурою (наприклад, рік у назві чи артикль), далі лишатимуться `not_found`.
- З'являється ще одне вузьке уточнення відмови в `lookupBeer` (поруч із `#746`, `#659`, `#927`, `#964`), яке потрібно тримати в `spec.md` і під негативними тестами.

**Оцінка.**
- Оцінка власника: не запитувалась у цій автономній сесії (мітка на issue #511: `effort/M`).
- Оцінка автора: **S** (1 PR, до 4 задач у плані: тести + `initialismRescue` в `untappd-lookup.ts` + оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: логіка й модульні тести ~60%, оновлення `spec.md` і реплей ~40%. Дешевший варіант: закрити три рядки #511 ручними пінами (`decisions/`) — відкинуто, бо нові крани з `AIPA`/`IPA` та ініціалізмами й далі падатимуть у сироти.

**Питання до власника.**
1. Чи підтверджуєш обов'язкову вимогу узгодженого ABV з обох боків, блокування при конкуренті-розширенні з `abv == null` чи обрізаній сторінці (`>= 15` хітів), а також обмеження мінімальної довжини загального ініціалізму до 3 літер?

---

## 1. Механізм і проби

### Проба П1 — живий стан #511 на `origin/main` (`71963768`)

Зліпок: `fileSha256` `183df98b3af29c3c9d60cee3ce3f48cc1446a7cb402f3b27c79b7d7da18ccc30`, `builtAt` `2026-12-16T06:03:41.531Z`, `schemaVersion: 53`.

Живі рядки #511 у зліпку (рядок `37586` перенесено в #1106 через PR #1107):
- `30036`: `Moczybroda Brewery` / `LSD` (`abv: 3.5`, `style: "Marakuja Sour Ale"`, `candidates_count: 3`, `review_class: matcher_bug`)
- `37448`: `Otwocki Brewery` / `AIPA 15,5°` (`abv: 6.3`, `style: "American IPA"`, `candidates_count: 5`, `review_class: matcher_bug`)
- `37541`: `De facto Brewery` / `Ipa` (`abv: 4.7`, `style: "Ipa"`, `candidates_count: 5`, `review_class: matcher_bug`, `unrescued_issue: 679`)

`replay:issue --issue 511 --max-rows 11 --calls-per-row 8`:
`{"issue":511,"counts":{"rowsTotal":3,"probed":3,"rescued":0,"unrescued":3,"inconclusive":0,"unreached":0,"marked":1},"stoppedBy":null,"maxRows":11,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`

### Проба П2 — пошук `data-agent search` і трасування `lookupBeer`

1. `data-agent search --query "Moczybroda LSD"` повернув 3 записи `Moczybroda` (`rawCount = 3 < 15`):
   - `bid 3302091`: `Moczybroda — Light Sour Delicious` (`abv: 3.5`, `style: "Sour - Fruited"`, `alias_alt: ["LSD"]`, `rating_count: 1964`);
   - `bid 5692571`: `Moczybroda — Łódż K...!` (`abv: 4.7`, `rating_count: 35`);
   - `bid 6590813`: `Moczybroda — Lodoherbapa` (`abv: 3.0`, `rating_count: 5`).
   Причина відмови: суворий гейт `moczybroda` проходить, але `Stage 2a` (`nameKeys`) відкидає 1-токенну назву `lsd`, `identityHits` вимагає повний префікс пивоварні (`moczybroda lsd`), а `Stage 2a.5` і `Stage 2b` звіряють лише `beer_name` (`light sour delicious`) без `alias_alt` і без ініціалізму.
2. `data-agent search --query "Otwocki AIPA"` повернув 12 записів `Browar Otwocki` (`rawCount = 12 < 15`):
   - `bid 6846184`: `Browar Otwocki — American IPA` (`abv: 6.3`, `style: "IPA - American"`, `alias_alt: []`, `rating_count: 26`);
   - решта 11 записів мають інші ABV (`5.1`, `5.2`, `5.4`, `6.2`, `6.5`, `6.6`, `6.8`, `6.9`, `8.5`, `null`), і жоден інший запис не є розширенням `AIPA` (`West Coast IPA No5` з `abv: null` не є розширенням `AIPA`).
   Причина відмови: `styleNameIdentity("AIPA 15,5°", "otwocki")` = `"aipa"` (`nameIdentity` має `restored: true`), тоді як у кандидата `candIdent("American IPA")` після зрізу `ipa` зі `STYLE_WORDS` лишається `"american"`, що не збігається з `"aipa"` на жодній стадії.
3. `data-agent search --query "De facto Ipa"` повернув 6 записів `Browar De Facto` і 2 сторонні (`rawCount = 8 < 15`):
   - `bid 5300111`: `Browar De Facto — India Pale Ale` (`abv: 4.7`, `style: "IPA - American"`, `alias_alt: []`, `rating_count: 69`);
   - `bid 6022524`: `Browar De Facto — IPA Single Hop Citra` (`abv: 4.7`, `style: "IPA - American"`, `alias_alt: []`, `rating_count: 36`);
   - решта мають інші ABV (`5.0`, `5.6`, `5.8`, `6.2`).
   Причина відмови: `styleNameIdentity("Ipa", "de facto")` = `"ipa"`, тоді як у `5300111` назва `"india pale ale"` — абревіатурного містка між `ipa` та `india pale ale` немає (а `6022524` не підходить під розширення `ipa`, бо містить `Single Hop Citra`).

### Проба П3 — перевірка колізій на каталозі з 66 171 злінкованого пива (`snapshot-511.db`)

Скрипти `probe-511-2.ts` / `probe-511-4.ts` перевірили всі 66 171 записів `beers` з `untappd_id IS NOT NULL` у межах однієї нормалізованої пивоварні:
- Без обмеження на `STYLE_WORDS` знайдено ризикові пари для `IPA`: `Cloudwater — IPA` (`6.0%`) поруч із `Cloudwater — Intentionally Positive Affirmation` (`6.5%`), а також `Lakefront — IPA` (`6.7%`) поруч із `Lakefront — Imperial Pumpkin Ale` (`9.5%`). Це доводить, що слова зі `STYLE_WORDS` не можна зводити до довільних слів за першими літерами.
- Із фінальним предикатом (`STYLE_WORDS` обмежено скінченним `STYLE_ABBR`; інші однотокенні назви 3–10 літер — збіг перших літер токенів `candClean` із тою самою кількістю слів; узгоджений ABV `<= 0.3%`):
  - **`0` колізій при сумісному ABV**;
  - `4` пари при різних ABV (відсікаються перевіркою ABV): `Luckymen IPA` (`4.8%`) vs `India Pale Ale` (`5.5%`), `Underwood IPA` (`6.0%`) vs `India Pale Ale` (`6.5%`), `The Bad Beaver APA` (`0%`) vs `American Pale Ale` (`5.3%`), `Lisopylka DIPA` (`5.3%`) vs `Imperial IPA` (`6.7%`).
- Для 2-літерних токенів у каталозі при сумісному ABV теж зафіксовано `0` пар, але через вузький простір (`26^2`) мінімальна довжина загального ініціалізму фіксується на рівні 3 літер.

### Проба П4 — перевірка збережених `candidates_summary` активних сиріт і живих відповідей пошуку

- У зліпку 977 активних рядків `enrich_failures`: 331 із них мають збережене `candidates_summary` (до 3 хітів Algolia; решта 646 не мають збережених кандидатів у зліпку), серед цих 331 рядків `112` мають чисту однотокенну назву з 3–10 літер. Скрипт `probe-511-3.ts` на доступних 3-елементних `candidates_summary` показав збіги лише на `#511` (`30036 → 3302091`, `37541 → 5300111`; `37448` у 3-елементне `candidates_summary` не потрапив, бо `American IPA` був 7-м у відповіді Algolia).
- На повних відповідях живого пошуку з П2 фінальний предикат із перевіркою неповної сторінки й невідомого ABV конкурента повертає єдиного кандидата для всіх трьох рядків #511 (`30036 → 3302091`, `37448 → 6846184`, `37541 → 5300111`).

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/untappd-lookup.ts` (плюс експорт/спільне джерело `STYLE_WORDS` і `SPEC_LABEL_WORDS` із `src/domain/normalize.ts` та оновлення `spec.md`); `normalizeName`, `STYLE_WORDS` і `matchPrepared` (`/match`) не змінюються.

Додати суворе уточнення відмови `initialismRescue(pool)` у `judge()` та фінальному кроці `lookupBeer` (після `seriesVariantAbvRescue`, зі спільним прапорцем `rescueDecided`):

1. **Первинна і поточна чисті назви без втрати слів крізь ретраї, з відомим ABV і неповною сторінкою пошуку:**
   - `abv != null && Number.isFinite(abv)`.
   - Жоден виклик `matchAgainst`, що зробив внесок у `refusedStrictPools` поточного пошуку, не отримав обрізану сторінку Algolia (`unfiltered.length >= ALGOLIA_HITS_PER_PAGE`): якщо хоч одна сира відповідь досягла `ALGOLIA_HITS_PER_PAGE` (15), `initialismRescue` утримується (поруч із `seriesVariantAbvRescue`, щоб обрізана сторінка не приховала конкурента за межею 15-го результату).
   - `breweryNorm = normalizeBrewery(brewery)`, `origClean = styleNameIdentity(identityName, breweryNorm)`, `inputClean = styleNameIdentity(name, breweryNorm)`.
   - Вимагається `origClean === inputClean` — це блокує ретраї `#271`/`#353`, що відсікли значущий хвіст (`AIPA, Raspberry` → `AIPA`, де `origClean` = `"aipa raspberry"` ≠ `"aipa"`), але пропускає ступінь Плато та дужки (`AIPA 15,5°` дає `"aipa"` в обох).
   - `inputClean` має відповідати `/^\p{L}{3,10}$/u` і не входити до `SPEC_LABEL_WORDS` (`alc`, `abv`, `ibu`).
2. **Відсутність прямого кандидата в суворому пулі:**
   - Якщо в `pool` є кандидат, для якого `styleNameIdentity(result.beer_name, normalizeBrewery(result.brewery_name)) === inputClean` або `candIdent(result).value === inputClean`, rescue утримується (не перевизначає відмову Stage 2a.5 при наявному прямому збігу).
3. **Розширення або ініціалізм кандидата з обов'язковим ABV для кожного сумісного розширення:**
   - Усі кандидати `pool` із сумісним алкогольним класом (`!isAlcoholClassMismatch(abv, identityName, result)`), для яких `candClean = styleNameIdentity(result.beer_name, normalizeBrewery(result.brewery_name))` ≠ `inputClean` і виконується умова розширення:
     - якщо `STYLE_WORDS.has(inputClean)`: `candClean` входить до `STYLE_ABBR[inputClean]`, де:
       - `ipa`: `['india pale ale']`
       - `apa`: `['american pale ale']`
       - `aipa`: `['american ipa', 'american india pale ale']`
       - `dipa`: `['double ipa', 'imperial ipa', 'double india pale ale', 'imperial india pale ale']`
       - `tipa`: `['triple ipa', 'triple india pale ale']`
       - `neipa`: `['new england ipa', 'new england india pale ale']`
       (інші слова `STYLE_WORDS` на кшталт `lager`, `stout`, `pils`, `sour` не мають записів і ніколи не спрацьовують);
     - інакше (`!STYLE_WORDS.has(inputClean)`): `candTokens = candClean.split(' ').filter(Boolean)` має довжину `inputClean.length` (≥ 3) і `candTokens.map((t) => t[0]).join('') === inputClean`.
   - Усі такі кандидати-розширення формують множину `expansions`. Якщо **хоча б один** кандидат із `expansions` має невідомий чи невалідний ABV (`result.abv == null || !Number.isFinite(result.abv) || result.abv <= 0`), `initialismRescue` утримується (повертає `null`): невідоме ABV конкурента не доводить, що це інше пиво.
   - Із `expansions` до `hits` потрапляють кандидати з `Math.abs(result.abv - abv) <= ABV_TOLERANCE`.
4. **Унікальний `bid`:**
   - Rescue повертає кандидата лише коли `hits.size === 1` по всьому `refusedStrictPools`.

## 3. Тести й доказ

- Модульні тести в `src/domain/untappd-lookup.test.ts`:
  - `30036`: `Moczybroda Brewery / LSD` @ `3.5%` проти реальних кандидатів П2 → `matched` `bid 3302091`;
  - `37448`: `Otwocki Brewery / AIPA 15,5°` @ `6.3%` проти реальних кандидатів П2 → `matched` `bid 6846184`;
  - `37541`: `De facto Brewery / Ipa` @ `4.7%` проти реальних кандидатів П2 (`India Pale Ale` + `IPA Single Hop Citra`) → `matched` `bid 5300111`;
  - негативні тести утримання rescue:
    - відсутній вхідний ABV (`abv: null`) або ABV кандидата за межами допуску (`Luckymen IPA` `4.8%` vs `India Pale Ale` `5.5%`) → `not_found`;
    - конкурент-розширення з невідомим ABV (`Light Sour Delicious @ 3.5%` поруч із `Lemon Sour Dream @ null` для `LSD @ 3.5%`) → `not_found`;
    - обрізана сторінка пошуку (`ALGOLIA_HITS_PER_PAGE = 15` результатів у відповіді) → `not_found`;
    - захист `STYLE_WORDS`: `IPA` @ `6.5%` проти `Intentionally Positive Affirmation` `6.5%` та `Sour` @ `5.0%` проти `Some Old Ugly Recipe` `5.0%` → `not_found`;
    - захист ретраїв `#271`/`#353`: `Otwocki Brewery / AIPA, Raspberry` @ `6.3%`, де первинний запит дає нуль, а ретрай `headBeforeTail` повертає `American IPA` `6.3%` → `not_found`;
    - неоднозначність (два різні `bid` з тими самими ініціалами й ABV) або наявність прямого кандидата `IPA` поруч з `India Pale Ale` → `not_found`;
    - коротка 2-літерна назва (`AB` @ `5.0%` проти `Amber Bock` `5.0%`) або `SPEC_LABEL_WORDS` (`IBU` @ `5.0%` проти `India Brown Union` `5.0%`) → `not_found`;
    - несумісний алкогольний клас (`0.0%` vs `>= 2.0%`) → `not_found`.
- У PR реалізації: повний гейт (`npm run typecheck && npm test`), `replay:links` (`0` змін проти `origin/main`), `replay:issue --issue 511` (`3` з `3` rescued), і оновлення `spec.md`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `30036`, `37448`, `37541` рятуються на точні записи П2 | Модульні тести + `replay:issue-diff` у PR реалізації | Реальні відповіді Untappd (П2, `< 15` хітів) розв'язуються через `initialismRescue` при узгодженому ABV | сильна на дату проби |
| Конкурент із невідомим ABV або обрізана сторінка (`>= 15` хітів) не дають хибної унікальності | Негативні тести утримання `initialismRescue` на конкуренті `abv: null` і 15-елементній відповіді | Повна перевірка `expansions` на відомий ABV та перевірка `unfiltered.length < ALGOLIA_HITS_PER_PAGE` | сильна |
| Слова `STYLE_WORDS` (`IPA`, `Sour` тощо) не дають випадкових збігів за літерами | Негативні тести + скан каталогу П3 (`Cloudwater`, `Lakefront`) | `STYLE_WORDS.has(inputClean)` обмежує пошук скінченним `STYLE_ABBR` | сильна |
| Зведення за абревіатурою не поєднує різні міцності й не розгортає вкорочені ретраї `#271`/`#353` | Скан каталогу П3 (`4` diff-ABV пари відхилено) + негативні тести ABV і ретраю | Перевірка `ABV_TOLERANCE` і `origClean === inputClean` над `identityName` | сильна |
| Глобальний `/match` (`replay:links`) не зачеплений | `replay:diff` у PR реалізації (`changed: 0`) | `normalizeName`, `STYLE_WORDS` і `matchPrepared` не змінені | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: конкурент-розширення з невідомим ABV (`null`) відсіювався до перевірки унікальності, створюючи хибну унікальність (наприклад, `LSD @ 3.5%` при `Light Sour Delicious @ 3.5%` і `Lemon Sour Dream @ null`) | виправлено | У §2 (п. 3) спочатку формуються всі `expansions`, і якщо хоча б один має невідомий/невалідний ABV (`null` чи `<= 0`), rescue утримується; додано негативний тест у §3 і рядок у «Заявка → доказ» |
| 2 | 6: обрізана сторінка Algolia (`ALGOLIA_HITS_PER_PAGE = 15`) могла сховати другого конкурента за межею перших 15 результатів, давши хибну унікальність | виправлено | У §2 (п. 1) додано перевірку неповної сторінки (`unfiltered.length < ALGOLIA_HITS_PER_PAGE`) для кожного внеску в `refusedStrictPools`; додано негативний тест у §3 |
| 3 | 3: секція власника перебільшувала покриття скану П4 (`977` активних сиріт, хоча `candidates_summary` зберігається лише для `331` і містить до 3 хітів) | виправлено | Секцію «На чому стоїть рішення» і П4 уточнено: розмежовано 331 рядок зі збереженим 3-елементним `candidates_summary`, 646 без нього та повну 12-елементну живу відповідь для `37448` |