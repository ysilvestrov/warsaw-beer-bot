# Узгодження суфікса «Ale» / «Fruit Ale» у пошуку Untappd (issue #927)

Дата: 2026-12-07
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 6a3e5b5 (author: agy) — 2 findings: 2 fixed, 0 rejected

## Для власника

**Мета.** Усунути промах пошуку Untappd, коли крамниця подає коротку назву сорту або фруктового пива зі ступенем Плато (`Mango 15°`, `Piernikowe 18°`), а Untappd реєструє те саме пиво з кінцевим стилем `Fruit Ale` або `Ale` (`Mango Fruit Ale`, `Piernikowe Ale`). Після впровадження обидва живі рядки #927 (`68275` і `68326`) автоматично знаходитимуться за точним збігом основи та міцності (ABV).

**Що зміниться для тебе.**
- Живі рядки #927 (`Reden Brewery / Mango 15°` @ `5.6%` та `Nowomiejski Brewery / Piernikowe 18°` @ `7.5%`) після фіксу й деплою рятуватимуться на точні записи `Reden — Mango Fruit Ale` (`bid 4951287`) і `Browar Nowomiejski — Piernikowe Ale` (`bid 5179531`).
- Глобальний матчер каталогу (`/match`, `replay:links`) і схема БД не змінюються; деплой звичайний (без `[deploy:hold]` і без міграцій).

**На чому стоїть рішення.**
- На поточному `main` жива проба #927 відхиляє обидва рядки (`rescued: 0, unrescued: 2`), хоча живий пошук Untappd повертає обидва цільові записи на першій позиції з точним ABV і `rating_count` 263 та 32 `[проба]` (П1, П2).
- Додавання `ale` та `fruit` до глобального `STYLE_WORDS` ламає відтворювані лінки каталогу (зокрема `Otwocki Brewery / FRUIT SOUR` і `Pravda (Ukraina) Brewery / Lviv Dark Ale`, загалом 60 розбіжностей у локальній пробі на `matchPrepared`), тому `normalizeName` та `/match` мають лишитися незмінними `[проба]` (П3).
- Причина відмови на обох рядках — нічия у наближеній стадії (Stage 2a.5 `nearNameScore`): для `68275` три кандидати (`Mango Fruit Ale` 5.6%, `Ananas & Mango & Marakuja` 5.5%, `Mango Session Fruit Ale` 4.5%) отримують однакову оцінку `0.94`, а для `68326` два записи `Piernikowe Ale` (7.5% і дубль без ABV із 1 оцінкою) ділять `0.97`; далі правило популярності відхиляє обидві нічиї, бо лідери мають менше 1 000 оцінок `[проба]` (П2).
- У каталозі з 65 884 зматчених пив зрізання кінцевого `ale`/`fruit ale` породжує 11 пар однакового ABV у межах однієї пивоварні; 10 із них — конфлікт явного стилю входу (`IPA`/`Lager`/`Porter`/`Stout`/`Wheat` проти `Ale`), а єдина пара без іншого стилю (`Islay Whisky Cask` проти `Islay Whisky Cask Ale`) уже покрита прямим збігом і захистом від наявності прямого кандидата `[проба]` (П4).
- Перевірка всіх активних незлінкованих рядків поточного зліпка показує, що запропонований добір спрацьовує лише на двох рядках #927 і не зачіпає жодного іншого активного сироти `[проба]` (П5).

**Ключові рішення.**
1. **Звуження виключно до етапу відхилення суворої пивоварні в `lookupBeer` (`refusedStrictPools`), а не в глобальний `STYLE_WORDS` чи Stage 2a.** Відкинуто: додавання `ale`/`fruit` до `STYLE_WORDS` — П3 показала регресії на каталозі; також відкинуто раннє зрізання до Stage 2a, бо воно приховало б прямі збіги на кшталт `Islay Whisky Cask`.
2. **Обмеження суфіксів виключно до кінцевого `Ale` та `Fruit Ale` на базі `baseNormalize(stripSearchNoise(...))`, без проміжних стилів (`Session`, `Pale`, `Sour`, `Brown`, `Wheat`).** Відкинуто: зрізання `Session Fruit Ale` чи `Pale Ale` або використання `normalizeName` — тоді `Mango Session Fruit Ale` (4.5%) і `Mango Fruit Ale` (5.6%) зливались би за назвою до перевірки ABV, а `Dark Ale` / `Pale Ale` втрачали б відмінний стильовий диференціатор.
3. **Обов'язкова вимога відсутності зрізаного `STYLE_WORDS` у первинному вводі (`identityName`, включно крізь ретраї), відомого й узгодженого ABV з обох боків (`|cand.abv - abv| <= ABV_TOLERANCE`) та унікального `bid` у всіх відхилених суворих пулах.** Відкинуто: добір без ABV (не розрізняє `Piernikowe Ale` 7.5% від порожнього дубля `6551432` і `Mango Fruit Ale` 5.6% від сусідніх міцностей) або перевірка лише укороченого `name` на ретраї (П4: 10 міжстильових колізій, якщо `IPA`/`Lager`/`Porter` зрізано перед ретраєм).
- **Розглянуто стандартне:** зниження порога `FLAGSHIP_MIN_RATINGS` нижче 1 000 — відкинуто, бо це зруйнує інваріант #487 / #409 і поверне хибні вибори на всіх не-флагманських нічиїх.

**Що стане гірше.**
- Рядки з кінцевим `Ale`/`Fruit Ale`, де крамниця **не** передала ABV (`abv: null`) або де Untappd має два різні записи з однаковим коренем і однаковим ABV (`Mango Ale` і `Mango Fruit Ale` при `5.6%`), і далі лишатимуться `not_found`.
- З'являється ще одне вузьке уточнення відмови в `lookupBeer` (поруч із `#746` та `#659`), яке потрібно документувати в `spec.md` і тримати під негативними тестами.

**Оцінка.**
- Оцінка власника: не запитувалась у цій автономній сесії (мітка на issue #927: `effort/M`).
- Оцінка автора: **S** (1 PR, до 4 задач у плані: тести + `styleAleSuffixRescue` в `untappd-lookup.ts` + оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: логіка й модульні тести ~65%, оновлення `spec.md` і реплей ~35%. Дешевший варіант: закрити `68275` і `68326` ручними вердиктами/піном — відкинуто, бо нові крани зі ступенем Плато та кінцевим `Ale`/`Fruit Ale` далі падатимуть у сироти.

**Питання до власника.**
1. Чи підтверджуєш звуження до кінцевих `Ale` та `Fruit Ale` з обов'язковим узгодженим ABV (залишаючи `not_found` для рядків без ABV)?

---

## 1. Механізм і проби

### Проба П1 — живий стан #927 на `origin/main` (`4d08d067`)

Зліпок: `fileSha256` `eeef2e517e04b1189f0c3cfccf71f77e6aca82833c9c88ef269fa79ed1fa2bd2`, `builtAt` `2026-12-07T06:04:41.851Z`, `schemaVersion: 52`.

Живі рядки #927 у зліпку (рядок `68484` `Ziemia Obiecana / LAS` уже злінкований/вибув):
- `68275`: `Reden Brewery` / `Mango 15°` (`5.6%`, `candidates_count: 4`, `review_class: matcher_bug`)
- `68326`: `Nowomiejski Brewery` / `Piernikowe 18°` (`7.5%`, `candidates_count: 2`, `review_class: matcher_bug`)

`replay:issue --issue 927 --max-rows 10 --calls-per-row 8`:
`{"issue":927,"counts":{"rowsTotal":2,"probed":2,"rescued":0,"unrescued":2,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":52,"codeSchemaHead":52,"schemaMismatch":false}`

### Проба П2 — пошук `data-agent search` і трасування `lookupBeer`

1. `data-agent search --query "Reden Mango"` повернув:
   - `bid 4951287`: `Reden — Mango Fruit Ale` (`abv: 5.6`, `style: "Fruit Beer"`, `rating_count: 263`);
   - `bid 5879770`: `Reden — Ananas & Mango & Marakuja` (`abv: 5.5`, `style: "Sour - Fruited"`, `rating_count: 23`);
   - `bid 6215830`: `Reden — Mango Session Fruit Ale` (`abv: 4.5`, `style: "IPA - Session"`, `rating_count: 12`);
   - `bid 3402301`: `Minibrowar Reden — Mangomeda` (`abv: 5.5`, `rating_count: 9`).
2. `data-agent search --query "Nowomiejski Piernikowe"` повернув:
   - `bid 5179531`: `Browar Nowomiejski — Piernikowe Ale` (`abv: 7.5`, `style: "Spiced / Herbed Beer"`, `rating_count: 32`);
   - `bid 6551432`: `Browar Nowomiejski — Piernikowe Ale` (`abv: null`, `style: "Other"`, `rating_count: 1`).
3. Локальне трасування (`trace_927.ts`, `probe_927.ts`) показало:
   - Для `68275` `normalizeName("Mango 15°") = "mango"`, а для `4951287` і `6215830` `normalizeName` дає однаковий рядок `"mango fruit ale"` (оскільки `"session"` уже є в `STYLE_WORDS`, а `"fruit"` та `"ale"` — ні). У Stage 2a.5 `nearNameScore` три кандидати (`4951287`, `5879770`, `6215830`) ділять оцінку `0.94`, і `dominantCandidate` відхиляє нічию (`263 < FLAGSHIP_MIN_RATINGS = 1000`).
   - Для `68326` `normalizeName("Piernikowe 18°") = "piernikowe"`, а обидва кандидати `Piernikowe Ale` дають `"piernikowe ale"`, ділячи `0.97` у Stage 2a.5; `dominantCandidate` відхиляє нічию (`32 < 1000`).

### Проба П3 — вплив додавання `ale`/`fruit` у глобальний `STYLE_WORDS`

Локальний прогін `matchPrepared` (`probe_927_links.ts`) на 1 795 непінених лінках `snapshot.db` зі зрізанням `ale` і `fruit` дав `changed: 60` (зокрема `Otwocki Brewery / FRUIT SOUR` втратив лінк `46869 -> null`, `Pravda (Ukraina) Brewery / Lviv Dark Ale` втратив лінк `15302 -> null`), і суперечить чинному тесту `normalizeName('Belgian Christmas Ale') === 'belgian christmas ale'` у `src/domain/normalize.test.ts`. Тому `STYLE_WORDS` і `normalizeName` не змінюються.

### Проба П4 — колізії в каталозі з 65 884 злінкованих пив (`snapshot.db`)

Скрипт `probe_927_collisions.ts` перевірив усі 65 884 записи `beers` з `untappd_id IS NOT NULL` на збіг `(normalized_brewery, stem)` в межах `ABV_TOLERANCE = 0.4` при зрізанні кінцевого `ale`/`fruit ale`:
- Знайдено 11 колізій.
- 10 із 11 — контраст із явним стилем у другій назві (`Dead Guy Ale` vs `Dead Guy IPA`, `Gotter Ale` vs `Gotter Porter`, `India Pale Ale` vs `India Pale Lager`, `Kentucky Bourbon Barrel Ale` vs `Stout`, `Burgomistr English Brown Ale` vs `Porter`, `SMASH WOLF ALE` vs `LAGER`, `Old Bobby Ale` vs `LAGER`, `Shvas Ale` vs `IPA`, `Karhu Summer Ale` vs `Wheat`, `Whisky Malt Ale` vs `Stout`). Перевірка на первинному вводі (`identityName`) відсікає всі 10, бо на вході зі стилем `IPA`/`Lager`/`Porter`/`Stout`/`Wheat` `STYLE_WORDS` змінює `origIdent.value` відносно `origClean` навіть після ретраю.
- 1 з 11 (`59498 "Islay Whisky Cask" @7.4` vs `59499 "Islay Whisky Cask Ale (2022)" @7.4`) має нестильову основу без `Ale` в `59498`; за наявності `59498` перемагає прямий Stage 2a, а захист від прямого збігу в пулі блокує rescue.

### Проба П5 — охоплення активних сиріт у `snapshot.db`

Скрипт `probe_927_snapshot.ts` перевірив усі активні рядки `enrich_failures` із непустим `candidates_summary` у зліпку:
- Спрацював рівно на **2** рядках: `#927` `68275` → `4951287` (`5.6%`) і `#927` `68326` → `5179531` (`7.5%`).
- Жоден інший активний сирота не дав збігу.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/untappd-lookup.ts` (плюс відповідне оновлення `spec.md`); `src/domain/normalize.ts` і `src/domain/matcher.ts` (`matchPrepared` / `/match`) не змінюються.

Додати суворе уточнення відмови `styleAleSuffixRescue(pool)` у `judge()` і фінальному кроці `lookupBeer` (після `colonPrefixRescue` та `movedLetterRescue`, зі спільним прапорцем `rescueDecided`):

1. **Первинний вхід (`identityName`) без зрізаних `STYLE_WORDS` і з відомим ABV:**
   - `abv != null` (відомий вхідний ABV).
   - Перевірка виконується над **`identityName`** (`originalName ?? name`), щоб зберегти захист на шляхах ретраїв `#271`/`#353`: `origIdent = nameIdentity(identityName, normalizeBrewery(brewery))` має `!origIdent.restored && origIdent.value !== ''`, а `origClean = stripBreweryFromName(baseNormalize(stripSearchNoise(identityName)), normalizeBrewery(brewery))` дорівнює `origIdent.value` (гарантія, що первинна назва не містила явного `ipa`/`lager`/`porter`/`stout`/`wheat` із `STYLE_WORDS`, який зрізався).
   - Ціль порівняння — `ident = nameIdentity(name, normalizeBrewery(brewery))` (`!ident.restored && ident.value !== ''`), і `cleanInput = stripBreweryFromName(baseNormalize(stripSearchNoise(name)), normalizeBrewery(brewery))` дорівнює `ident.value`.
2. **Відсутність прямого кандидата в суворому пулі:**
   - Як у `colonPrefixRescue`/`movedLetterRescue`, якщо в `pool` є кандидат із `baseNormalize(stripSearchNoise(result.beer_name))`, `candIdent(result).value` або `stripBreweryFromName(..., normalizeBrewery(result.brewery_name))` рівним `ident.value`, rescue утримується.
3. **Кандидат із кінцевим `Ale` / `Fruit Ale` і тим самим ABV:**
   - `!isAlcoholClassMismatch(abv, identityName, result)`.
   - `result.abv != null && result.abv > 0 && Math.abs(result.abv - abv) <= ABV_TOLERANCE`.
   - На **базово-нормалізованій** назві без `STYLE_WORDS` (`candClean = stripBreweryFromName(baseNormalize(stripSearchNoise(result.beer_name)), normalizeBrewery(result.brewery_name))` — так `Mango Session Fruit Ale` лишається `"mango session fruit ale"` і не втрачає `"session"`) застосовується патерн `/\s+(?:fruit\s+)?ale$/`: якщо суфікс зрізається до непорожнього кореня `stem === ident.value`, кандидат потрапляє в `hits`.
4. **Унікальний `bid`:**
   - Rescue повертає кандидата лише коли `hits.size === 1` по всьому `refusedStrictPools`.

## 3. Тести й доказ

- Модульні тести в `src/domain/untappd-lookup.test.ts`:
  - `68275`: `Reden Brewery / Mango 15°` @ `5.6%` проти [`4951287` `Mango Fruit Ale` 5.6%, `5879770` `Ananas & Mango & Marakuja` 5.5%, `6215830` `Mango Session Fruit Ale` 4.5%, `3402301` `Mangomeda` 5.5%] → `matched` `bid 4951287`;
  - `68326`: `Nowomiejski Brewery / Piernikowe 18°` @ `7.5%` проти [`5179531` `Piernikowe Ale` 7.5%, `6551432` `Piernikowe Ale` `abv: null`] → `matched` `bid 5179531`;
  - негативні тести утримання rescue (коли Stage 2a.5 завершується нічиєю `not_found`, щоб перевірити саме `styleAleSuffixRescue`, не змінюючи чинну одиночну поведінку Stage 2a.5):
    - без вхідного ABV (`abv: null`) для `Piernikowe 18°` проти `[5179531, 6551432]` → `not_found`;
    - із суперечливим ABV (`4.5%` для `Mango 15°` проти [`4951287` `Mango Fruit Ale` 5.6%, `5879770` `Ananas & Mango & Marakuja` 5.5%]) → `not_found`;
    - захист проміжного слова: `Mango 15°` @ `4.5%` проти [`6215830` `Mango Session Fruit Ale` 4.5%, `5879770` `Ananas & Mango & Marakuja` 5.5%] → `not_found` (суфікс `Session Fruit Ale` не зрізається);
    - міжстильовий захист: `Dead Guy IPA` @ `6.8%` проти `Dead Guy Ale` `6.8%` → `not_found`, і `Reden / Mango IPA` @ `5.6%`, де первинний запит дає нуль, а `descriptorRetry` повертає 4 кандидати П2 → `not_found` (`origClean !== origIdent.value` зберігає захист крізь ретрай);
    - неоднозначність (`Mango Ale` `5.6%` + `Mango Fruit Ale` `5.6%`) або наявність прямого кандидата (`Islay Whisky Cask` + `Islay Whisky Cask Ale`) → rescue утримується;
    - несумісний алкогольний клас (безалкогольний вхід проти алкогольного `Ale`) → `not_found`.
- У PR реалізації: повний гейт (`npm run typecheck && npm test`), `replay:links` (`0` змін проти `origin/main`), `replay:issue --issue 927` (`2` з `2` rescued), і оновлення `spec.md`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `68275` і `68326` рятуються на точні записи `Mango Fruit Ale` і `Piernikowe Ale` | Модульні тести + `replay:issue-diff` у PR реалізації | Живі відповіді пошуку Untappd (П2) розв'язуються через `styleAleSuffixRescue` при узгодженому ABV | сильна на дату проби |
| Первинний вхід зі зрізаним стилем (`IPA`/`Lager`/`Porter`/`Stout`/`Wheat`) не колідує з `... Ale`, зокрема й після ретраїв | Перевірка каталогу П4 (`10/10` міжстильових колізій заблоковано) + тести `Dead Guy IPA` і `Mango IPA` через `descriptorRetry` | Умова `origClean === origIdent.value` над `identityName` утримує захист на всьому виклику `lookupBeer` | сильна |
| Збережені `Mango Session Fruit Ale` не злипаються з `Mango Fruit Ale` | Негативний тест у нічиї Stage 2a.5 + перевірка `baseNormalize` на П2 | `candClean` не пропускає кандидата через `STYLE_WORDS`, тож `session` лишається частиною основи | сильна |
| Глобальний `/match` (`replay:links`) не зачеплений | `replay:diff` у PR реалізації (`changed: 0`) | `normalizeName`, `STYLE_WORDS` і `matchPrepared` не змінені (на відміну від П3) | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: перевірка `cleanInput === ident.value` лише над `name` губить захист від явного `IPA`/`Lager` під час ретраїв `#271`/`#353`, де `name` уже вкорочено, а оригінал лишається в `identityName` | виправлено | Перенесено перевірку відсутності `STYLE_WORDS` на `identityName` (`origClean === origIdent.value`) у §2 та додано тест ретраю `Reden / Mango IPA` у §3 |
| 2 | 6: запропоновані негативні тести на одиночних пулах (`Mango Session Fruit Ale` `4.5%` та `Mango Fruit Ale` `5.6%`) уже проходять Stage 2a.5 без ABV-вето ще до `styleAleSuffixRescue` | виправлено | Оновлено негативні тести в §3: додано конкурента нічиєї Stage 2a.5 (`Ananas & Mango & Marakuja`), щоб перевіряти саме утримання `styleAleSuffixRescue` без зміни чинної одиночної поведінки Stage 2a.5 |
