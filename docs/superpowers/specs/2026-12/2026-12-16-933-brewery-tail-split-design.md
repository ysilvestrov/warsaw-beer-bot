# Розщеплення хвоста броварні з дескриптором у `lookupBeer` (issue #933)

Дата: 2026-12-16
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 9ee957f (author: agy) — 2 findings: 2 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-933-spec`).

## Для власника

**Мета.** Усунути промах пошуку Untappd, коли заклад вписує дескриптор або стиль пива у хвіст поля броварні (`Amber Bezalkoholowe IPA Brewery`), а в полі назви лишає лише стиль і міцність (`IPA 0% 12°`). Після впровадження, деплою та застосування вердиктів живий рядок #933 (`68299`) автоматично зв'яжеться з пивом `Browar Amber — Bezalkoholowe IPA` (`bid 3806345`).

**Що зміниться для тебе.**
- Після мерджу спеки наступний прогін реалізує фікс (відкриє PR `Refs #933`), а після мерджу й деплою коду запустить `adjudicate` / `apply` і закриє `#933` за `closeout`.
- Подібні помилки розбиття полів на кранах і в крамницях (коли префікс поля броварні збігається з броварнею кандидата Untappd, а решта токенів броварні разом із назвою утворює точну назву цього пива) почнуть знаходитися автоматично без переписування `beers.normalized_brewery` і без втручання в `/match`.
- Схема БД, міграції, ключі збережених рядків у `bot.db` і розширення не змінюються; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На `origin/main` (`71963768`) жива проба `#933` відхиляє єдиний рядок (`probed: 1, rescued: 0, unrescued: 1`), хоча живий пошук Untappd за поточним запитом `Amber Bezalkoholowe IPA` уже повертає `Browar Amber — Bezalkoholowe IPA` (`bid 3806345`, `0.5%`, `2123` оцінок) і `Bezalkoholowe Tropical IPA` (`bid 6336959`, `0.5%`, `357` оцінок) `[проба]` (Тіло, П1, П2).
- Обидва кандидати проходять суворий гейт броварні (`amber` — провідний префікс `amber bezalkoholowe ipa`), цифровий фільтр і охорону класу алкоголю (`0.0%` і `0.5%` обидва ≤ `0.7%`), але стадії назв бачать лише `IPA 0% 12°` без `Bezalkoholowe` і завершуються `not_found` `[проба]` (Тіло, П2).
- У каталозі з 66 171 злінкованих пив рівно одна пара (`Kykao - Handcrafted` проти `Kykao` / `Handcrafted - Sour Berliner Weisse - Raspberry Edition (2025)`) збігається при перенесенні хвоста броварні в назву, і вона виключається забороною розщеплення, якщо серед отриманих кандидатів є броварня на повний вхідний рядок; серед 977 активних сиріт `68299` — єдиний збіг `[проба]` (Тіло, П3).
- Безалкогольна толерантність (`abv <= 0.7` і `result.abv <= 0.7`) необхідна для таких кранів, бо польські паби пишуть `0%` (`0.0`), тоді як Untappd тримає `0.5%` (`|0.0 - 0.5| = 0.5 > ABV_TOLERANCE = 0.3`); у зліпку `681` злінковане пиво має `0 < abv <= 0.7`, а `1 346` — `abv = 0` `[проба]` (Тіло, П3).
- Додаткова логіка потрібна саме в `lookupBeer`, а не в парсері `ontap.pl`: парсер читає те, що паб справді написав у полі `.brewery`, і зміна парсера не врятує уже збережений рядок `68299` `[виведення]`.

**Ключові рішення.**
1. **Термінальний рятівний крок у `lookupBeer` (`breweryTailSplitRescue`) лише на відхилених суворих пулах (`refusedStrictPools`), без змін `normalizeName`/`normalizeBrewery`.** Відкинуто: змінювати `normalizeBrewery` або переписувати `sanitizeBrewery` — перше не зачіпає наявні рядки БД і створює розбіжність зі збереженими ключами, друге не рятує `68299` в `replay:issue` та `adjudicate`.
2. **Виділяти хвіст із сирого тексту броварні після префікса `candAlias` зі збереженням чисел/номерів (`#7`, `0%`, `12°`), розщеплювати лише одинарні броварні (без розділювача колаборацій) і блокувати розщеплення, коли серед отриманих кандидатів уже є броварня на повну нормалізовану назву входу.** Відкинуто: брати хвіст із `normalizeBrewery` (воно стирає `#7` і числа серії, через що `Amber Galaxy #7 Brewery / IPA` міг би прийняти `Galaxy #4 IPA` через `number-fallback`) або розщеплювати безумовно (конфлікт на парі `Kykao - Handcrafted` проти `Kykao`).
3. **Дозволяти різницю ABV до `0.7%` лише коли обидва боки безалкогольні (`abv <= 0.7` і `result.abv <= 0.7`), для решти тримати `ABV_TOLERANCE = 0.3`, а без вхідного ABV вимагати щонайменше 2 токени нормалізованої назви.** Відкинуто: безумовний `ABV_TOLERANCE = 0.3` (блокує `0.0%` на крані проти `0.5%` на Untappd) або повне ігнорування ABV (ризик переплутати різні варіанти міцності одного пива).
4. **Не змінювати `matchPrepared` (`src/domain/matcher.ts`) у цьому PR.** Відкинуто: розширювати `#169` на `nn === ''` — проба П3 на 1 741 живих кранах не дала жодного додаткового збігу, а коли `68299` отримає `untappd_id = 3806345`, наявний рядок `match_links` (`id 128300`) уже посилається на `68299`.
- **Розглянуто стандартне:** закрити `68299` ручним курованим піном (`68299 → 3806345`) через PR із рішенням — відкинуто, бо `68299` не має живих кранів зараз, а причина є системною для вхідних рядків із дескриптором у полі броварні (зокрема аналогічно сформованого `38906`: `Hösl Märzen Brewery / Oktoberfest`), і саме вона є темою `#933`.

**Що стане гірше.**
- Якщо на крані з'явиться вигадана складена назва броварні на кшталт `<існуюча броварня> <назва її іншого пива>` і пошук не поверне жодного кандидата на повну назву броварні, термінальний крок може прийняти коротшу броварню з відповідною назвою за умови збігу ABV та унікального `bid`.
- У `lookupBeer` додається ще один термінальний крок після промаху основних стадій, що потребує супроводу й окремого пункту у `spec.md`.

**Оцінка.**
- Оцінка власника: не запитувалась в автономному прогоні (мітка issue: `effort/M`).
- Оцінка автора: **S** (1 PR, до 3 задач у плані: реалізація `breweryTailSplitRescue` у `src/domain/untappd-lookup.ts`, модульні тести граничних і негативних випадків, оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: код і тести ~65%, `spec.md` і реплей ~35%. Дешевший варіант: курований пін `68299 → 3806345` (`XS`, без коду) — лишає невиправленим механізм для майбутніх кранів із дескриптором у броварні.

**Питання до власника.**
Немає.

---

## 1. Рядки issue і проби

### Проба П1 — живий стан `#933` на `origin/main` (`71963768`)

Зліпок: `fileSha256` `183df98b3af29c3c9d60cee3ce3f48cc1446a7cb402f3b27c79b7d7da18ccc30`, `builtAt` `2026-12-16T07:03:40.193Z`, `schemaVersion: 53`.

Живий рядок `#933` у зліпку (після перемапу `68382 → #1108` у PR #1109):
- `68299`: `Amber Bezalkoholowe IPA Brewery` / `IPA 0% 12°` (`abv: 0.0`, `candidates_count: 2`, `review_class: parser_bug`, `last_at: 2026-10-31T00:03:00.515Z`, `match_links.id = 128300`).

`replay:issue --issue 933 --max-rows 10 --calls-per-row 8`:
`{"issue":933,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`.

### Проба П2 — живий пошук `data_agent_search` і трасування `lookupBeer`

1. `searchQueryLadder("Amber Bezalkoholowe IPA Brewery", "IPA 0% 12°")` дає один запит:
   `["Amber Bezalkoholowe IPA"]`.
2. `data_agent_search` для `"Amber Bezalkoholowe IPA"` повернув рівно двох кандидатів:
   - `bid 3806345`: `Browar Amber — Bezalkoholowe IPA`, `style: "IPA - American"`, `abv: 0.5`, `rating_count: 2123` (є в каталозі як `beers.id = 9194`);
   - `bid 6336959`: `Browar Amber — Bezalkoholowe Tropical IPA`, `style: "IPA - Other"`, `abv: 0.5`, `rating_count: 357` (є в каталозі як `beers.id = 64978`).
3. Трасування на `71963768`:
   - `normalizeBrewery("Amber Bezalkoholowe IPA Brewery")` = `"amber bezalkoholowe ipa"`;
   - `breweryAliases("Browar Amber")` = `["amber"]`;
   - `digitIdentity` (`"IPA 0% 12°"` проти `"Bezalkoholowe IPA"`) = `"same"`;
   - `isAlcoholClassMismatch(0.0, "IPA 0% 12°", cand1)` = `false`;
   - `nameIdentity("IPA 0% 12°", "amber bezalkoholowe ipa")` = `{ value: "ipa 0 12", restored: true }`, `candIdent(cand1)` = `{ value: "bezalkoholowe", restored: false }` → жодна наявна стадія `matchAgainst` не знаходить збігу, `lookupBeer` повертає `not_found`.
4. Локальна симуляція `probe_933.ts` із `breweryTailSplitRescue` на тих самих двох кандидатах:
   - Сирий хвіст `"Bezalkoholowe IPA"` + `"IPA 0% 12°"` нормалізується в `"bezalkoholowe"`, що за множиною токенів збігається лише з `cand1` (`3806345`, `"bezalkoholowe"`), і не збігається з `cand2` (`"bezalkoholowe tropical"`).
   - Результат: `matched` (`bid 3806345`).

### Проба П3 — охоплення каталогу, сиріт і живих кранів (`snapshot.db`)

Скан усіх `67 178` пив (`66 171` злінкованих), `977` активних сиріт і `1 741` живих рядків кранів (`4 245` `match_links`):
- Серед усіх `66 171` злінкованих пив зафіксовано рівно `1` пару зі збігом при розщепленні префікса броварні: `beers.id = 25996` (`Kykao - Handcrafted` / `Sour Berliner Weisse - Raspberry Edition (2025)`, `bid 6479503`) проти `beers.id = 25700` (`Kykao` / `Handcrafted - Sour Berliner Weisse - Raspberry Edition (2025)`, `bid 3965838`), яку блокує перевірка наявності повної броварні серед отриманих кандидатів.
- Серед усіх `977` активних сиріт єдиним рядком зі збігом у каталозі через хвіст броварні є `68299` (`#933`).
- Серед усіх `1 741` живих рядків кранів із `normalizeName(beer_ref) === ''` зафіксовано `0` розщеплених збігів.
- `matchPrepared` на `71963768` для `("Amber Bezalkoholowe IPA Brewery", "IPA 0% 12°", abv = 0.0)` повертає `null` (`nn === ''` пропускає `#169`, а `beers.id = 49090` `Browar Amber / IPA` з `abv = 5.8%` відкидається через `|5.8 - 0.0| > 0.3`).
- Безалкогольних записів у каталозі: `681` злінковане пиво з `0 < abv <= 0.7`, `1 346` з `abv = 0`, `21` активна сирота з `abv = 0`.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/untappd-lookup.ts` і `spec.md` (без змін у `normalize.ts`, `matcher.ts`, `ontap/identity.ts`, БД чи розширенні):

1. Додати в `lookupBeer` (`src/domain/untappd-lookup.ts`) термінальний рятівний крок `breweryTailSplitRescue(pool)` у ланцюжок уточнень відмови (після `colonPrefixRescue`, `movedLetterRescue` і `styleAleSuffixRescue`, перед `seriesVariantAbvRescue`), який читає лише `refusedStrictPools` та `seenCandidates` і спрацьовує не більше одного разу (`rescueDecided`).
2. Умови `breweryTailSplitRescue`:
   - вхідна броварня не є колаборацією (`!BREWERY_COLLAB_SEP.test(brewery)`), а `inputBreweryNorm = normalizeBrewery(brewery)` непорожній;
   - у `seenCandidates` немає жодного кандидата, чий `breweryAliases(c.brewery_name)` містить `inputBreweryNorm` або починається з `inputBreweryNorm` як повного префікса (`leadingRun(ca, inputBreweryNorm)`);
   - у `refusedStrictPools` немає кандидата з прямою тотожною назвою або невідновленою ідентичністю;
   - для кандидата в `refusedStrictPools` існує `candAlias ∈ breweryAliases(result.brewery_name)`, де `leadingRun(inputBreweryNorm, candAlias)` і `inputBreweryNorm !== candAlias`;
   - **виділення сирого хвоста без втрати цифр:** із сирого рядка `brewery` (після `stripLegalForm(canonicalizeBreweryBrand(brewery)).replace(SUPERSCRIPT_FOOTNOTE, '')`) відкушуються рівно провідні токени префікса `candAlias` (з урахуванням прилеглих `BREWERY_NOISE` і числових токенів усередині бренду) і знімаються кінцеві `BREWERY_NOISE`, лишаючи `rawTail` з усіма ідентифікаторами та номерами серії (`#7`, `0%`, `12°`, `2025`, `3/20`);
   - разом із початковою назвою `identityName` (`reconstructedRaw = `${rawTail} ${identityName}``) нормалізоване ім'я `stripBreweryFromName(normalizeName(reconstructedRaw), candAlias)` дає непорожню множину токенів, що дорівнює множині токенів канонічної назви кандидата `stripBreweryFromName(normalizeName(result.beer_name), normalizeBrewery(result.brewery_name))` (непорожня);
   - повторні семантичні запобіжники над `reconstructedRaw`: `!isAlcoholClassMismatch(abv, reconstructedRaw, result)`, `!styleFamiliesContradict(reconstructedRaw, result.brewery_name, result.beer_name, result.brewery_name)` і `digitIdentity` не дає `'different'`;
   - перевірка ABV: якщо `abv != null && Number.isFinite(abv)`, то `result.abv` мусить бути відомим скінченним і або обидва боки безалкогольні (`abv <= 0.7 && result.abv <= 0.7`), або `result.abv > 0 && Math.abs(result.abv - abv) <= ABV_TOLERANCE`; якщо `abv == null`, нормалізована реконструйована назва мусить мати ≥ 2 токени;
   - умовам відповідає рівно один distinct `bid` (`hits.size === 1`).
3. Оновити `spec.md` (документація нового термінального кроку `lookupBeer`).

## 3. Тести й доказ

- Юніт-тести в `src/domain/untappd-lookup.test.ts` (або окремий тестовий файл `src/domain/untappd-lookup.brewery-tail.test.ts`):
  - порятунок `Amber Bezalkoholowe IPA Brewery` / `IPA 0% 12°` (`abv: 0.0`) на `Browar Amber — Bezalkoholowe IPA` (`bid 3806345`, `0.5%`) при сусіді `Bezalkoholowe Tropical IPA` (`bid 6336959`);
  - збереження цифр із сирого хвоста броварні: `Amber Galaxy #7 Brewery` / `IPA` (`6.0%`) проти єдиного кандидата `Browar Amber — Galaxy #4 IPA` (`6.0%`) мусить повертати `not_found` (не `number-fallback`);
  - відмова при наявності кандидата на повну броварню (`Kykao - Handcrafted` проти `Kykao`) у захопленому пулі пошуку з конкуруючими ідентичностями;
  - відмова на колаборації (`A x B`);
  - відмова при суперечності ABV поза безалкогольним класом (`abv: 5.0` vs `6.0`) і при відсутньому ABV з однотокенною назвою;
  - відмова при неоднозначності (`hits.size > 1`) або суперечності стилю у хвості;
  - збереження поведінки, коли вхідна назва має прямий збіг.
- Повний гейт (`npm run typecheck && npm test`), `replay:links`/`replay:diff` (`changed: 0` для незміненого `matchPrepared`) та `replay:issue-diff` для `#933`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Пошук Untappd для `68299` повертає `3806345` і `6336959`, а наявний `lookupBeer` його відхиляє | вивід `replay:issue` та `data_agent_search` (П1, П2) | живий запит Algolia уже знаходить правильного кандидата; проблема лише в розборі полів у `lookupBeer` | сильна |
| Розщеплення не змінює жодного результату чинних стадій `lookupBeer` і не плутає серійні номери у хвості броварні | термінальна позиція `breweryTailSplitRescue` (лише після `not_found`), вилучення `rawTail` із сирого тексту та юніт-тести на пулах із конкуруючими ідентичностями і `#7` vs `#4` | стадії `matchAgainst` не чіпаються; цифри хвоста броварні перевіряються так само суворо, як цифри назви | сильна |
| Захист від повної броварні в пулі запобігає хибному розщепленню `Kykao - Handcrafted`, коли повна броварня є серед кандидатів пошуку | скан усіх `66 171` злінкованих пив і `977` сиріт у `snapshot.db` (П3) + юніт-тест із захопленим пулом | єдина зафіксована в каталозі колізія нейтралізується, коли пошук повертає реальну повну броварню (залежить від видачі Algolia) | середня |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] Нормалізація хвоста броварні (`normalizeBrewery`) до перевірки цифр губить `#7` (`Amber Galaxy #7 Brewery` → `Galaxy #4 IPA` через `number-fallback`) | виправлено | §2 і §3 оновлено: хвіст `rawTail` вирізається із сирого рядка `brewery` після префікса `candAlias` зі збереженням чисел/маркерів серії (`#7`), і додано обов'язковий юніт-тест `Galaxy #7` vs `Galaxy #4` |
| 2 | [4] Заявка про відсутність регресій у `lookupBeer` посилалася на `replay:diff` (`matchPrepared`), який не викликає `lookupBeer`, а скан каталогу не доводить склад пулів Algolia | виправлено | Таблицю «Заявка → доказ» звужено до реально виміряних тверджень (термінальна позиція в `lookupBeer`, юніт-тести з конкуруючими ідентичностями і сила «середня» там, де захист спирається на видачу Algolia) |
