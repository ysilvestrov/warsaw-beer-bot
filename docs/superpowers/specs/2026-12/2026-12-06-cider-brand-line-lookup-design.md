# Узгодження бренд-ліній і категорії «Cydr» у пошуку Untappd (issue #485)

Дата: 2026-12-06
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 0dcf964 (author: agy) — 2 findings: 2 fixed, 0 rejected

## Для власника

**Мета.** Усунути розрив між назвою з крамниці й записом Untappd для сидрів, де крамниця ставить у поле пивоварні бренд-лінію (`CYDR DZIK`), а в назву — слово `Cydr` (`Cydr półsłodki`, `Cydr Gruszka`), тоді як Untappd реєструє компанію (`Cydrownia`) і переносить бренд на початок назви продукту (`Dzik Półsłodki`, `Dzik Polska Gruszka`), а також зупинити хибну прив'язку `CYDR DZIK / polski cydr` на `0%` сидр. Після впровадження живі рядки #485 `288` і `11989` почнуть знаходитися автоматично, а `31299` чесно відхилятиметься без хибного лінку.

**Що зміниться для тебе.**
- Рядки `288` (`CYDR DZIK / Cydr półsłodki`) та `11989` (`CYDR DZIK Brewery / Cydr Gruszka`) після фіксу й деплою рятуватимуться на точні записи `Cydrownia — Dzik Półsłodki` (`bid 5441672`) і `Cydrownia — Dzik Polska Gruszka` (`bid 880240`).
- Рядок `31299` (`CYDR DZIK / polski cydr` @ `4.5%`) перестане хибно матчитися на `Cydrownia — Dzik Jabłko i Trawa Cytrynowa 0%` (`bid 4670053`, `abv: null`): без смакового диференціатора й за відсутності домінантного флагмана за порогом #487 (`500` оцінок < `1 000`, перевага `3.42×` < `5×`) він лишатиметься `unrescued` (для подальшого `adjudicate` або ручного піну).
- Глобальний матчер каталогу (`/match`, `replay:links`) і схема БД не змінюються; деплой звичайний (без `[deploy:hold]` і без міграцій).

**На чому стоїть рішення.**
- На поточному `main` жива проба issue #485 рятує `31299` хибним матчем на `bid 4670053` (`0%`) і відхиляє `288` та `11989`, хоча пошук Untappd повертає всі цільові записи на першій позиції `[проба]` (П1, П2).
- Додавання `cydr`/`cider` у глобальний `STYLE_WORDS` ламає 4 з 1 806 відтворюваних лінків каталогу в `replay:links`, тому `normalizeName` та `/match` мають лишитися незмінними `[проба]` (П3).
- Хибний матч `31299 → 4670053` (і аналогічний кейс `32126 → 4670053`) виникає через відсутність наскрізного вето класу алкоголю з перевіркою `0%` у назві кандидата при `abv: null` на вході `matchAgainst` (а в Stage 2a.5 `swappedBrandNameScore` ще й давав асиметричний `fuzzy('cydr', 'cytrynowa') = 0.75` без перевірки відомих ABV) `[проба]` (П4).
- У каталозі з 65 884 зматчених записів є лише 1 запис із `abv IS NULL` та `0%/0,0%` у назві (`Zlatopramen Radler 0,0%`), тож перевірка `0%` у назві при `abv: null` не зачіпає алкогольних напоїв `[проба]` (П5).
- Збереження порогів флагмана #487 не дозволяє `polski cydr` (`31299`) навмання обирати `Dzik 4.5%` (`bid 825830`) серед інших `4.5%` сортів `Cydrownia` `[виведення]` (спирається на П2 та інваріант #487).

**Ключові рішення.**
1. **Зрізання категорії `cydr`/`cider` лише в `lookupBeer` (симетрично на вході й кандидаті), а не в глобальному `STYLE_WORDS`.** Відкинуто: додавання `cydr`/`cider` до `STYLE_WORDS` — П3 показала 4 регресії в `replay:links` (`WINE BOYZ BAND & SPOKO`, `Pfeiffer's Brewery / Cydr`, `CYDR DZIK / Cydr`).
2. **Зрізання бренд-аліаса кандидата в `strictPool` лише за підтвердженим перетином із вхідною пивоварнею.** Відкинуто: безумовне видалення всіх `aliasNeighbors` компанії з назви кандидата — для мультибрендового виробника це стирало б власні назви інших лінійок (`CiderInn`, `Grójecki`).
3. **Наскрізне вето `isAlcoholClassMismatch` у `matchAgainst` (включно зі Stage 2a) із перевіркою `0%` у `beer_name` при `abv: null`, при збереженні `swappedBrandNameScore` у `strictPool` (із перевіркою `!isDescriptorAbvMismatch(abv, result.abv)`).** Відкинуто: часткова заборона лише на слово `cydr` або лише в Stage 2a.5 — точний збіг ключів Stage 2a теж пропустив би `0%` кандидата з порожнім `abv`; також відкинуто заміну на `exactSwappedBrandNameScore` з обов'язковим `abv != null` — `abv: null` означає невідомий ABV, і така вимога ламає кейси без відомого ABV або з додатковими токенами в назві кандидата (`#234` `bid 31271`).
4. **Без ослаблення порогів флагмана #487 для `31299`.** Відкинуто: зниження `FLAGSHIP_MIN_RATINGS` нижче 1 000 заради `Dzik 4.5%` (`500` оцінок, `3.42×`) — це повернуло б хибні лінки на сусідніх брендах (#487).
- **Розглянуто стандартне:** додавання ще однієї пари в `ALIAS_PAIRS` — відкинуто, бо `['cydr dzik', 'cydrownia']` та `['dzik', 'cydrownia']` уже присутні в `ALIAS_PAIRS`, і гейт пивоварні (`strict`) вже проходить.

**Що стане гірше.**
- У `replay:issue-diff` рядок `31299` покаже `lostRescue` (втрату хибного матчу `4670053`), тож до запуску `adjudicate` або ручного піну на `825830` кількість врятованих у #485 буде 2 з 3, а не 3 з 3.
- Додаткове симетричне очищення категорії `cydr`/`cider` і бренд-аліаса в `strictPool` ускладнює Stage 2 `lookupBeer` і потребує окремих негативних тестів проти хибних зрізань.
- Алкогольний вхід (`>= 2.0%`) відхилятиметься проти кандидата з `abv: null` і `0%`/`0,0%` у назві на всіх стадіях `lookupBeer` навіть у гіпотетичному випадку, якщо назва алкогольного напою містить `0%` як марку при відсутньому `abv` (у поточному каталозі П5 таких випадків нуль).

**Оцінка.**
- Оцінка власника: не запитувалась у цій автономній сесії (мітка на issue #485: `effort/M`).
- Оцінка автора: **S** (1 PR, до 4 задач у плані: тести + логіка `lookupBeer` + оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: зміни в `untappd-lookup.ts` та модульні тести ~70%, оновлення `spec.md` і прогін реплею ~30%. Дешевший варіант: лишити код без змін і закрити `288`/`11989` через ручні вердикти/пін — відкинуто, бо нові крани `CYDR DZIK` і далі потраплятимуть у сироти.

**Питання до власника.**
1. Чи підтверджуєш, що рядок `31299` (`CYDR DZIK / polski cydr` @ `4.5%`) після зняття хибного `4670053` має чесно відхилятися як `not_found` за #487 (а не підтягуватися на `825830` ослабленням порогів флагмана)?
2. Чи погоджуєшся звузити зрізання категорії `cydr`/`cider` лише до `lookupBeer` (щоб зберегти `0` змін у `replay:links` на `/match`)?

---

## 1. Механізм і проби

### Проба П1 — живий стан #485 на `origin/main` (`219abc27`)

Зліпок: `fileSha256` `b45a0d48428785eae533a244ef416f1d7a0e3179f0709fbe25d4f9359196b4c2`, `builtAt` `2026-12-06T06:03:16.660Z`, `schemaVersion: 52`.

`replay:issue --issue 485 --max-rows 10 --calls-per-row 8`:
`{"issue":485,"counts":{"rowsTotal":3,"probed":3,"rescued":1,"unrescued":2,"inconclusive":0,"unreached":0,"marked":3},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":52,"codeSchemaHead":52,"schemaMismatch":false}`

| `beer_id` | Крамниця (`brewery` / `name`, `abv`) | Вердикт `main` | Запис Untappd, що відповідає крану |
|---|---|---|---|
| `288` | `CYDR DZIK` / `Cydr półsłodki` (`4.5%`) | `unrescued` | `Cydrownia — Dzik Półsłodki` (`bid 5441672`, `4.5%`) |
| `11989` | `CYDR DZIK Brewery` / `Cydr Gruszka` (`4.5%`) | `unrescued` | `Cydrownia — Dzik Polska Gruszka` (`bid 880240`, `4.5%`) |
| `31299` | `CYDR DZIK` / `polski cydr` (`4.5%`) | `rescued` → `bid 4670053` (хибний!) | `Cydrownia — Dzik 4.5%` (`bid 825830`, `4.5%`, `rating_count: 500`) |

### Проба П2 — пошук `data-agent search` і `hydrate`

- Запит `CYDR DZIK półsłodki`: ранг 1 — `bid 5441672` (`Cydrownia — Dzik Półsłodki`, `4.5%`, `rating_count: 146`).
- Запит `CYDR DZIK Gruszka`: ранг 1 — `bid 880240` (`Cydrownia — Dzik Polska Gruszka`, `4.5%`, `rating_count: 285`).
- Запит `CYDR DZIK polski`: ранг 1 — `bid 825830` (`Cydrownia — Dzik 4.5%`, `4.5%`, `rating_count: 500`); у тому ж списку `bid 4670053` (`Cydrownia — Dzik Jabłko i Trawa Cytrynowa 0%`, `abv: null`, `style: Cider - Other`, `rating_count: 101`).
- `hydrate` для `4670053`: підтверджує `beer_name: "Dzik Jabłko i Trawa Cytrynowa 0%"`, `abv: null`, `brewery_alias: ["ciderinn", "dzik polski cydr", "JRBB"]`.

### Проба П3 — вплив додавання `cydr`/`cider` у глобальний `STYLE_WORDS`

Локальний прогін `matchPrepared` на всіх `1 806` відтворюваних непінених лінках `match_links` у зліпку `snapshot.db` показав `changed: 4`:
- `link_id 1326` (`WINE BOYZ BAND & SPOKO / SPOKO CYDR (Rose Edition)`): `30107 → null`;
- `link_id 1407` (`WINE BOYZ BAND & SPOKO / Spoko Cydr`): `30107 → null`;
- `link_id 189842` (`CYDR DZIK / Cydr`): `69014 → null`;
- `link_id 216903` (`Pfeiffer's Brewery / Cydr`): `30207 → null`.

Причина: після видалення `cydr` у `normalizeName` рядок `Spoko Cydr` стискається до голої назви бренду `spoko` (`isBareBrandName` повертає `true`), а голий `Cydr` переходить на гілку `nn === ''`. Тому `STYLE_WORDS` не змінюється.

### Проба П4 — причина відмови `288`/`11989` та хибного збігу `31299 → 4670053`

Локальне трасування `lookupBeer` (`trace.ts`, `probe_32126.ts`) на збережених відповідях пошуку показало:
1. Для `288` і `11989` гейт пивоварні (`strict`) проходить через `['cydr dzik', 'cydrownia']`, але:
   - `nameIdentity` на вході лишає `cydr polslodki` / `cydr gruszka` (`stripBreweryFromName` шукає лише суцільний рядок `cydr dzik`, не окреме `cydr`);
   - `candidateIdentity` на кандидаті лишає `dzik polslodki` / `dzik polska gruszka` (зрізає `cydrownia`, а не бренд-лінію `dzik`).
   Через неперекриті токени `cydr` і `dzik` на різних сторонах `nearNameScore` повертає `null`.
2. Для `31299` (`CYDR DZIK / polski cydr` @ `4.5%`) Stage 2a.5 викликає `swappedBrandNameScore` у `strictPool` без перевірки ABV. Через асиметричний підрядковий збіг у `fast-fuzzy` (`fuzzy('cydr', 'cytrynowa') === 0.75 >= NEAR_TOKEN_SIM`) і наявність `'cydr polski'` у `breweryAliases('Cydrownia')` кандидат `4670053` отримує оцінку `0.72` і виграє як єдиний.
3. Аналогічно, для запису з каталогу `32126` (`CYDR DZIK Brewery / Cydr Jabłko` @ `4.5%`) `nearNameScore` матчить `4670053` (`(0.75 + 1.0) / 2 - 0.06 = 0.815`), оскільки `isAlcoholClassMismatch` не перевіряє `0%` у назві кандидата при `abv: null`.

### Проба П5 — перевірка `0%` у `beer_name` по каталогу (`snapshot.db`)

Серед `65 884` зматчених записів у `beers` знайдено:
- `abv >= 2.0` і `0%`/`0,0%` (без попередньої крапки/цифри, тобто не `5.0%`): **0** записів (єдине попереднє входження з простою межею слова було через `.` у `5.0%`, `4.0%`, `2.0%`; виключається lookbehind-перевіркою `(?<![\d.,])`);
- `abv IS NULL` і `0%`/`0,0%`: **1** запис (`id 50805`, `Zlatopramen Radler 0,0% Černý rybíz a levandule`, `style: Non-Alcoholic - Shandy / Radler`).

## 2. Зміни в коді та межі

Усі зміни поведінки — лише в `src/domain/untappd-lookup.ts` (плюс відповідне оновлення `spec.md`); `src/domain/normalize.ts` і `src/domain/matcher.ts` (`matchPrepared` / `/match`) не змінюються.

1. **Симетричне очищення категорії `cydr`/`cider` у `lookupBeer` (Stage 2a.5 / варіанти у `strictPool`):**
   - Для кандидатів і входів, де токен `cydr` або `cider` стоїть у назві, додатково формувати очищений варіант назви без токенів `cydr`/`cider` **лише якщо після зрізання лишається ≥ 1 токен** (щоб голий `Cydr` і `Cydr` без диференціатора лишалися незмінними).
   - Зрізання має застосовуватися **симетрично** до вхідної цілі й кандидата (перевірка на `#832`: `CYDR ROYAL / Cydr Jabłko` проти `Royal Apple — Cydr Jabłkowy` зберігає 1-токенне порівняння `jablko` vs `jablkowy`, інакше правило `#746` відкинуло б `Cydr Jabłkowy` через зайвий токен `cydr`).
   - Правило `#746` (`targetTokens.length === 1 && candidateTokens.length > 1` з покриттям `< 1.0`) лишається чинним: воно відхиляє `5540885` (`gruszkowy`) і `1760278` (`gruszkowy`) для `11989` (`gruszka`, `fuzzy = 0.857 < 1.0`), пропускаючи точний токен `gruszka` у `polska gruszka` (`880240`). Водночас для `32126` (`jablko`) проти `4670055` (`Dzik Jabłko i Marakuja 0%`) `#746` не спрацьовує (бо `jablko` точно покриває перший токен із оцінкою `1.0`) — цей хибний збіг відсікається виключно наскрізним алкогольним вето нижче (`0%` у назві кандидата при `4.5%` на вході).
2. **Зрізання підтвердженого бренд-аліаса кандидата в `strictPool`:**
   - Коли кандидат у `strictPool` має `normalizeBrewery(cand.brewery_name) !== normalizeBrewery(input.brewery)` (тобто гейт пройшов через аліас, наприклад `Cydrownia` ↔ `CYDR DZIK`), при побудові варіантів назви кандидата додатково застосовувати `stripBreweryFromName` з кожним аліасом із `breweryAliases(cand.brewery_name)`, чиї токени є підмножиною токенів `normalizeBrewery(input.brewery)` або `inputBreweryAliases` (наприклад, `dzik` із `cydr dzik`, але не довільні інші лінійки `Cydrownia` на кшталт `ciderinn`).
   - Непорожній захист `stripBreweryFromName` зберігається: `Dzik 4.5%` (`dzik`) не обнуляється.
   - Зберігати штраф `0.03` за кожен зрізаний токен бренд-аліаса (аналогічно до штрафу за зайві токени в `nearNameScore`), щоб зберегти очікувану нічию в тесті `#409` (`Tomatol / Bulgogi` проти `Tomatøl:BULDAK BULGOGI` і `Tomatol: Bulgogi Sriracha`).
3. **Наскрізне вето класу алкоголю та захист від хибних збігів у `strictPool`:**
   - У `isAlcoholClassMismatch` для кандидата з `cand.abv == null` додатково перевіряти `cand.beer_name` на маркери безалкогольності (`NON_ALCOHOLIC_REGEX` із границею `(?<![\d.,])0(?:[,.]0+)?%` замість голого `0%`, щоб не зачіпати `5.0%` тощо).
   - У `matchAgainst` фільтрувати кандидатів через `!isAlcoholClassMismatch(abv, identityName, result)` **до всіх стадій матчингу** (поряд із `digitIdentity`, тобто ще до Stage 2a `keyHits`, Stage 2a.5 `nearMatches`/`exactSwappedBrandNameScore`, Stage 2b і `relaxedExact`), а не лише в окремих гілках. Так алкогольний вхід (`>= 2.0%`) ніколи не проскочить у Stage 2a на точних ключах проти `0%` кандидата з `abv: null` (`Cydrownia / Dzik Jabłko` @ `4.5%` vs `Dzik Jabłko 0%`).
   - У `Stage 2a.5` (`strictPool`) зберегти `swappedBrandNameScore` (без заміни на двосторонній `exactSwappedBrandNameScore` і без вимоги `abv != null && cand.abv != null`), оскільки `abv: null` в Untappd або крамниці означає невідомий ABV, а не безалкогольність. Для захисту від розбіжності відомих ABV застосовувати `!isDescriptorAbvMismatch(abv, result.abv)`. Поточні тести `#234` (`bid 31271`) і `#660` (`PanIPAni Brewery / Trzech Kumpli`, `abv: 6.0 === 6.0`) продовжують проходити. Сам `NEAR_TOKEN_SIM = 0.75` не змінюється, щоб не зламати існуючі тести одруків.

## 3. Тести й доказ

- Модульні тести в `src/domain/untappd-lookup.test.ts`:
  - `288`: `CYDR DZIK / Cydr półsłodki` @ `4.5%` → `matched` `bid 5441672` (`Dzik Półsłodki`) проти `5540885`;
  - `11989`: `CYDR DZIK Brewery / Cydr Gruszka` @ `4.5%` → `matched` `bid 880240` (`Dzik Polska Gruszka`) проти `5540885` і `1760278`;
  - `31299`: `CYDR DZIK / polski cydr` @ `4.5%` → `not_found` (зокрема відмова на `4670053` `0%` з повним списком кандидатів `Cydrownia`);
  - `32126`: `CYDR DZIK Brewery / Cydr Jabłko` @ `4.5%` → `not_found` (відмова на `4670053` та `4670055` `0%` через алкогольне вето);
  - точний обхід Stage 2a (`Cydrownia / Dzik Jabłko` @ `4.5%` проти `Cydrownia / Dzik Jabłko 0%`, `abv: null`) → `not_found`;
  - негативний тест на збереження `5.0%` у назві при `abv: null` або `abv: 5.0`, та збереження `#832` (`CYDR ROYAL / Cydr Jabłko` → `5965384`), `#660` (`PanIPAni Brewery / Trzech Kumpli`), `#234` (`bid 31271`) і `#409` (`Tomatol / Bulgogi`);
  - оновлення синтетичної фікстури в тесті `#137` (`Rohozec Brewery / Rohozec Nealko` без вхідного `abv` проти `{ beer_name: 'Nealko', style: 'IPA', abv: 5 }` — тест перевіряє зрізання дубльованої пивоварні, тож фікстуру кандидата узгодити з безалкогольною назвою, наприклад `abv: 0.5`).
- У PR реалізації: повний гейт (`npm run typecheck && npm test`), `replay:links` (`0` змін проти `origin/main`), `replay:issue --issue 485` (очікувано `288` і `11989` rescued, `31299` `lostRescue` від хибного `4670053` із поясненням у PR), і оновлення `spec.md`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `288` та `11989` рятуються на точні записи `Cydrownia` | Модульні тести `untappd-lookup.test.ts` + `replay:issue-diff` у PR реалізації | Збережені живі кандидати Untappd (`5441672`, `880240`) виграють при симетричному зрізанні `cydr` і бренд-аліаса `dzik` | сильна на дату проби |
| `31299` і `32126` не матчаться хибно на `0%` при `abv: null` (на всіх стадіях, включно зі Stage 2a) | Модульні тести `31299`, `32126` і Stage 2a-обходу + `replay:issue-diff` (`lostRescue` із поясненням) | Наскрізне вето `isAlcoholClassMismatch` у `matchAgainst` (+ `!isDescriptorAbvMismatch` у `swappedBrandNameScore`) блокує хибний лінк без ламання `#234` (`31271`) | сильна |
| Глобальний `/match` (`replay:links`) не зачеплений | `replay:diff` у PR реалізації (`changed: 0`) | `normalizeName` та `matchPrepared` не змінені (на відміну від глобального `STYLE_WORDS` з П3) | сильна |
| Перевірка `0%` у назві при `abv: null` не чіпає `5.0%` | Запит П5 по 65 884 рядках `snapshot.db` + тест із `5.0%` | Lookbehind `(?<![\d.,])` відсікає десяткові міцності й зачіпає лише безалкогольні `0%`/`0,0%` | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: правило `#746` відхиляє однотокенну ціль лише коли покриття `< 1.0`, тож для `32126` (`jablko`) воно не відсікає `jablko i marakuja` (`4670055`) | виправлено | Перевірено в `src/domain/untappd-lookup.ts:476`: прибрано хибне посилання на `#746` для `32126`; зазначено, що `32126` відхиляє `4670055` виключно наскрізним алкогольним вето (`0%` у назві проти `4.5%` на вході), а `#746` лишається для `11989` (`gruszka` vs `gruszkowy`) |
| 2 | 6: `isAlcoholClassMismatch` лише в `nearNameScore`/пізніх гілках може обходитися точним збігом ключів у Stage 2a (`Cydrownia / Dzik Jabłko` @ `4.5%` проти `Dzik Jabłko 0%`, `abv: null`) | виправлено | Перенесено фільтрацію `!isAlcoholClassMismatch(...)` на вхід `matchAgainst` (перед Stage 2a, 2a.5, 2b і `relaxedExact`) і додано відповідний модульний тест |
| 3 | Поправка після проби реалізації (#485): `exactSwappedBrandNameScore` з `abv != null` ламає `#234` (`31271`), `isAlcoholClassMismatch` на вході зачіпає синтетичну фікстуру `#137`, а зрізання аліаса без штрафу знімає нічию `#409` | виправлено | Збережено `swappedBrandNameScore` у `strictPool` з `!isDescriptorAbvMismatch` (бо `abv: null` означає невідомий ABV); додано штраф `0.03`/токен при зрізанні аліаса для `#409`; погоджено оновлення синтетичної фікстури `#137` |
