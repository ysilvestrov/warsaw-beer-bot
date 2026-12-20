# Термінальний порятунок описок у шумових словах броварні (`BREWERY_NOISE`) у `lookupBeer` (issue #483)

Дата: 2026-12-20
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 513044a (author: agy) — 3 findings: 2 fixed, 1 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-483-spec`).

## Для власника

**Мета.** Усунути промах пошуку Untappd і гейту броварні, коли в полі броварні поруч із назвою пивовара стоїть слово із `BREWERY_NOISE` з опискою (наприклад, `BRAURIE KEESMANN Brewery` замість `Brauerei`, або `Brouweriij Bosteels Brewery` замість `Brouwerij`), яка руйнує і пошуковий запит, і гейт броварні. Після реалізації, деплою та застосування вердиктів живий рядок #483 (`30617`) автоматично зв'яжеться з `Keesmann Bräu — Bamberger Herren Pils` (`bid 1672`).

**Що зміниться для тебе.**
- Після мерджу цієї спеки наступний прогін реалізує фікс (відкриє PR `Refs #483`), а після мерджу й деплою коду запустить `adjudicate` / `apply` і закриє `#483` за `closeout`.
- Подібні описки в шумових словах броварні (включно з нерозподіленими сиротами `32488` `BRAURIE KEESMANN Brewery / HELL` та `30391` `Brouweriij Bosteels Brewery / Kwak`) рятуватимуться в `lookupBeer` після промаху основних стадій — без правки `beers.normalized_brewery` і без змін у `/match`.
- Схема БД, міграції, ключі збережених рядків у `bot.db` і розширення не змінюються; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На поточному `origin/main` (`ee879813`) жива проба `#483` рятує `34816` (`Braurei eichhorn Brewery / Kellerbier` → `bid 343881` через наявну пару `ALIAS_PAIRS`), але відхиляє `30617` (`BRAURIE KEESMANN Brewery / Bambergen Herren`, `4.8%`) `[проба]` (П1).
- Запит `"BRAURIE KEESMANN Bambergen Herren"` дає `0` результатів Untappd, тоді як `"KEESMANN Bambergen Herren"` повертає `Keesmann Bräu — Bamberger Herren Pils` (`bid 1672`, `4.8%`, `16 934` оцінок) і `lookupBeer` на очищеній броварні матчить `bid 1672` `[проба]` (П2).
- `braurie` має відстань Левенштейна `3` від `brauerei` (через пропуск `e` та перестановку `ie`→`ei`, OSA-відстань `2` зі збереженим скелетом приголосних `brr`), тож запропонована в тексті issue відстань редагування `≤ 1` рядок `30617` не рятує `[проба]` (П1, П3).
- Глобальне додавання нечітких збігів `BREWERY_NOISE` у `normalizeBrewery` або наївне `osa <= 2` ламає реальні бренди каталогу (`Wrowar`, `Brewers`, `BrewDog`, `The Bruery`, `BrewArt`, `Mad Brewger`, `Pilsvar`, `Berging`, `Brown`, `BREWERS Pub`); натомість термінальний фільтр за однаковим першим символом, довжиною `≥ 6`, OSA `1` або OSA `2` зі збереженим скелетом приголосних та залишковим токеном бренду довжиною `≥ 4` не чіпає жодного з названих брендів серед `7 064` токенів (`50` спрацювань у `6 373` броварнях — переважно іншомовні/множинні форми на кшталт `Pivovara`, `Cervecera`, `Brasseries`, `Foam Brewers` та описки) і знаходить усі `4` цільові сироти з `997` активних (`30617`, `32488`, `30391`, `34816`) `[проба]` (П3).
- Перевірка потрібна не лише при `0` результатах пошуку (`30617`), а й при ненульовій відмові (`not_found`), бо `30391` уже повертає `bid 358` із `Brouwerij Bosteels` і падає на гейті броварні, а `32488` отримує `1` сторонній `alias_alt`-хіт (`bid 3014076` `Brauerei Greifenklau`) `[проба]` (П2).

**Ключові рішення.**
1. **Термінальний крок `breweryNoiseTypoRescue` у `lookupBeer` (`src/domain/untappd-lookup.ts`), який не змінює `normalizeBrewery`, `cleanSearchQuery` та `matchPrepared` (`/match`).** Відкинуто: змінювати `normalizeBrewery()` у `src/domain/normalize.ts` — це перерахувало б `beers.normalized_brewery` для всіх `67k+` рядків і злило б реальні пивоварні (`Foam Brewers` → `foam`, `Wrowar` → `""`, `Unseen Contract Company` → `unseen`) у `/match`.
2. **Вузьке правило детекції описки шумового слова (чистий хелпер `stripBreweryNoiseTypos` у `src/domain/normalize.ts`): токен `t` поза `BREWERY_NOISE` довжиною `≥ 6`, шумове слово `n ∈ BREWERY_NOISE` довжиною `≥ 6` із `t[0] === n[0]`, та або `osa(t, n) === 1`, або `osa(t, n) === 2` при однаковому скелеті приголосних (`replace(/[aeiou]/g, '')`), плюс обов'язковий залишок хоча б одного нешумового токена бренду довжиною `≥ 4`.** Відкинуто: загальне `osa <= 2` без скелета й однакового початку (зачіпає `BrewDog`, `The Bruery`, `Mad Brewger`, `Wrowar`, `Pilsvar`, `Brown`, П3); відстань `≤ 1` із тексту issue (пропускає `braurie` у `30617` і `32488`, П1).
3. **Двокроковий порядок усередині термінального кроку (у тому числі після невдалих ретраїв назви `#271`/`#353`): спершу повторна оцінка вже отриманих `seenCandidates` очищеною броварнею (без мережі), і лише за потреби — повторний прохід `lookupBeer` із очищеною броварнею (`noiseTypoRetried: true`, пропускаючи вже виконані запити `triedQueries`), з ABV/alcohol-class запобіжниками та без `bareBrandTarget`-флагмана.** Відкинуто: обмежуватися лише `seenCandidates.length === 0` (пропускає `30391` і `32488`, П2); повертати `not_found` із ретраїв `#271`/`#353` до запуску цього кроку (не рятує `BRAURIE KEESMANN Brewery / Bambergen Herren IPA`); дозволяти `bareBrandTarget` після зняття токена броварні (ризик вгадати чужий флагман).
- **Розглянуто стандартне:** одноразовий курований аліас `['braurie keesmann', 'keesmann brau']` у `ALIAS_PAIRS` або ручний пін (`decisions/`) для `30617 → 1672` — відкинуто, бо аліас не змінює `cleanSearchQuery` (запит `"BRAURIE KEESMANN Bambergen Herren"` далі дає `0` результатів, П2), а пін не вирішує `32488` і `30391` та майбутні описки шумових слів.

**Що стане гірше.**
- Якщо на крані з'явиться вигадане або рідкісне пиво справжньої багатотокенної броварні, у чиїй назві є слово на кшталт `Brewers`, `Cervecera`, `Pivovara` або `Contract` (`50` рядків у каталозі, П3), і основний пошук не знайде жодного збігу (`not_found`), термінальний крок виконає додатковий пошук без цього слова і прийме кандидата з іншою сумісною формою (або іншої броварні з тим самим залишковим префіксом), якщо зійдуться назва й ABV.
- Кожен неврятований `not_found`-рядок із таким токеном витрачатиме додаткові пошукові запити Untappd (пошук без знятого токена, за потреби з `#271`/`#353`, пропускаючи вже виконані запити `triedQueries`).
- У `lookupBeer` з'являється ще один термінальний крок, який потребує окремого абзацу в `spec.md`.

**Оцінка.**
- Оцінка власника: не запитувалась в автономному прогоні (мітка issue `#483`: `effort/S`).
- Оцінка автора: **S** (1 PR, до 3 задач у плані: `stripBreweryNoiseTypos` у `normalize.ts` + інтеграція термінального кроку в `lookupBeer`, модульні тести на `30617`/`32488`/`30391` і негативні охоронці `BrewDog`/`The Bruery`/`Wrowar`/`BREWERS Pub`, оновлення `spec.md` + `replay:links` і `replay:issue`). Розклад: код і тести ~65%, `spec.md` і реплей ~35%. Дешевший варіант: курований пін `30617 → 1672` (`XS`, без коду) — лишає без лікування `32488`, `30391` і всі майбутні описки шумових слів.

**Питання до власника.**
Немає.

---

## 1. Рядки issue і проби

### Проба П1 — живий стан `#483` на `origin/main` (`ee879813`)

Зліпок: `fileSha256` `ff787062dc05105fb0b1062883b67f264865db3cdeeb1c1d600fc85331e08ddb`, `builtAt` `2026-12-20T06:03:39.460Z`, `schemaVersion: 53`.

Живі рядки `#483` у зліпку (після перемапу `12184`, `30021 → #1149` і `34734 → #1150` у PR #1151):
- `30617`: `BRAURIE KEESMANN Brewery` / `Bambergen Herren` (`abv: 4.8`, `candidates_count: 0`, `review_class: matcher_bug`, `unrescued_at: 2026-09-14T22:18:26.753Z`, `match_links.id = 5331`, `pubs_now = 0`).
- `34816`: `Braurei eichhorn Brewery` / `Kellerbier` (`abv: 5.2`, `candidates_count: 5`, `review_class: matcher_bug`, `unrescued_at: 2026-09-14T22:18:26.753Z`, `match_links.id = 33092`, `pubs_now = 0`).

`replay:issue --issue 483 --max-rows 11 --calls-per-row 8` на `ee879813`:
`{"issue":483,"counts":{"rowsTotal":2,"probed":2,"rescued":1,"unrescued":1,"inconclusive":0,"unreached":0,"marked":2},"stoppedBy":null,"maxRows":11,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`.
- `34816` врятовано (`bid: 343881`, `Brauerei Eichhorn Dörfleins — Kellerbier` через `['braurei eichhorn', 'eichhorn dorfleins']` у `src/domain/brewery-aliases.ts:144`).
- `30617` не врятовано (`verdict: "unrescued"`, `bid: null`).

### Проба П2 — живий пошук `data_agent_search` і симуляція `lookupBeer`

1. `data_agent_search("BRAURIE KEESMANN Bambergen Herren")` → `results: []`.
2. `data_agent_search("KEESMANN Bambergen Herren")` →
   - `bid 1672`: `Keesmann Bräu — Bamberger Herren Pils`, `abv: 4.8`, `rating_count: 16934`;
   - `bid 2766632`: `Keesmann Bräu — Bamberger Herren Pils (Wildhopfen)`, `abv: 4.8`, `rating_count: 23`.
3. Споріднені нерозподілені сироти (`issue_number IS NULL`) у `snapshot.db`:
   - `32488` (`BRAURIE KEESMANN Brewery` / `HELL`, `abv: 4.8`): `data_agent_search("BRAURIE KEESMANN HELL")` → `1` сторонній кандидат `bid 3014076` (`Brauerei Greifenklau — Jubiläumsbier 200 Jahre Altenburgverein`, бо `alias_alt` згадує `Keesmann Bräu`); `data_agent_search("KEESMANN HELL")` → `bid 20175` (`Keesmann Bräu — Hell`, `abv: 4.8`, `rating_count: 7679`).
   - `30391` (`Brouweriij Bosteels Brewery` / `Kwak`, `abv: 8.4`): `data_agent_search("Brouweriij Bosteels Kwak")` уже повертає `bid 358` (`Brouwerij Bosteels — Pauwel Kwak`, `abv: 8.4`, `rating_count: 323951`), але `normalizeBrewery("Brouweriij Bosteels Brewery") === "brouweriij bosteels"` не проходить гейт проти `"bosteels"`.
4. Офлайн-симуляція `lookupBeer` (`probe483_sim.ts`) на очищеній броварні з тими самими результатами пошуку:
   - `("KEESMANN Brewery", "Bambergen Herren", 4.8)` → `matched` `bid 1672` (`Bamberger Herren Pils`);
   - `("KEESMANN Brewery", "HELL", 4.8)` → `matched` `bid 20175` (`Hell`);
   - `("Bosteels Brewery", "Kwak", 8.4)` → `matched` `bid 358` (`Pauwel Kwak`).

### Проба П3 — скан усіх 997 активних сиріт і 7 064 токенів пивоварень (`snapshot.db`)

Скан усіх `997` активних сиріт, `6 373` унікальних `beers.brewery` (`5 730` унікальних `normalized_brewery`) і `7 064` унікальних не-шумових токенів у `beers.brewery` та `match_links.brewery_ref`:
- Наївне `lev <= 2` або `osa <= 2` для токенів довжиною `≥ 5` проти `BREWERY_NOISE` (`len >= 6`) зачіпає `76` пар, зокрема хибні бренди: `brewdog ~ brewing` (`214` пив), `bruery ~ brewery` (`157` пив), `brewart ~ browar` (`132`), `wrowar ~ browar` (`72`), `pilsvar ~ pivovar` (`12`), `brewger ~ brewery` (`7`), `molla ~ collab` (`3`), `berging ~ brewing` (`3`), `brown ~ browar` (`1`), `broda ~ browar` (`1`).
- Із правилом `t.length >= 6`, `n ∈ BREWERY_NOISE` (`n.length >= 6`), `t[0] === n[0]`, `(osa(t, n) === 1 || (osa(t, n) === 2 && consonantsWithY(t) === consonantsWithY(n)))` та вимогою залишкового токена довжиною `≥ 4`:
  - серед усіх `997` активних сиріт збігаються рівно `4` рядки: `30617` (`braurie`, `#483`), `34816` (`braurei`, `#483`), `32488` (`braurie`, `issue=null`), `30391` (`brouweriij`, `issue=null`);
  - серед усіх `6 373` назв пивоварень каталогу `Brower`, `Browars`, `Pivobar` (однотокенні) і `BREWERS Pub` (залишок `"pub"` довжиною `3 < 4`) відкидаються, спрацьовують `50` багатотокенних рядків (реальні іншомовні/множинні форми на кшталт `Pivovara`, `Cervecera`, `Brasseries`, `Foam Brewers`, `Unseen Contract Company` та описки `BRAURIE`, `Braurei`, `Brouweriij`), і `0` непов'язаних брендів типу `BrewDog`/`The Bruery`/`Wrowar`/`Pilsvar`.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/normalize.ts`, `src/domain/untappd-lookup.ts` і `spec.md` (без змін у `normalizeBrewery`, `cleanSearchQuery`, `matcher.ts`, БД чи розширенні):

1. У `src/domain/normalize.ts` додати експортовану чисту функцію `stripBreweryNoiseTypos(part: string): string | null`:
   - розкладає `part` через `baseNormalize(stripLegalForm(canonicalizeBreweryBrand(part)).replace(SUPERSCRIPT_FOOTNOTE, ''))` на токени (без зміни вихідного `normalizeBrewery` або `cleanSearchQuery`);
   - знаходить токени `t` поза `BREWERY_NOISE` довжиною `≥ 6`, для яких існує `n ∈ BREWERY_NOISE` (`n.length >= 6`, `t[0] === n[0]`) із `osa(t, n) === 1` або (`osa(t, n) === 2` і `consonantsWithY(t) === consonantsWithY(n)`), де `consonantsWithY(s) = s.replace(/[aeiou]/g, '')`;
   - якщо таких токенів немає — повертає `null`;
   - прибирає знайдені токени (порівнюючи кожен сирий токен за його нормалізованою формою) і перевіряє, що `normalizeBrewery(cleaned)` містить щонайменше один токен довжиною `≥ 4`; інакше повертає `null`.
2. У `src/domain/untappd-lookup.ts` додати термінальний крок `breweryNoiseTypoRescue` на зовнішньому рівні `lookupBeer` (`!headRetried && !descriptorRetried && !noiseTypoRetried`), який виконується в обох точках виходу з `not_found`: і коли основний пошук/існуючі термінальні кроки (`colonPrefixRescue`..`initialismRescue`) не знайшли збігу, і коли ретраї назви `#271` (`headBeforeTail`) або `#353` (`stripDescriptorAndPackaging`) повернули `not_found` (щоб ретрай назви не обходив цей крок достроково):
   - обчислює для кожної колаб-частини `part` її `cleanedPart = stripBreweryNoiseTypos(part) ?? part`; якщо жодна частина не змінилася — повертає `notFound()`;
   - будує `cleanedBrewery` із `cleanedParts` і спершу оцінює вже зібрані унікальні за `bid` `seenCandidates` через `matchAgainst` із `cleanedBrewery` (щоб не витрачати мережевий запит на випадки на кшталт `30391`);
   - якщо `seenCandidates` не дав збігу — запускає один прохід `lookupBeer` із `cleanedBrewery` і `noiseTypoRetried = true` (попередньо пропускаючи або кешуючи запити з `triedQueries`, щоб не повторювати вже виконані запити до Untappd, і передаючи `triedUrls` далі);
   - на всьому шляху `breweryNoiseTypoRescue` додатково діють запобіжники: без `bareBrandTarget`-флагмана, `!isAlcoholClassMismatch(abv, identityName, result)`, `!isDescriptorAbvMismatch(abv, result.abv)`, і якщо `abv != null`, вимагати відомий `result.abv` у межах `ABV_TOLERANCE` (або обидва `<= 0.7`).
3. Оновити `spec.md` (опис термінального кроку `breweryNoiseTypoRescue` у `lookupBeer` із застереженням, що `normalizeBrewery` і `/match` не змінюються).

## 3. Тести й доказ

- Юніт-тести (у `src/domain/normalize.test.ts` та `src/domain/untappd-lookup.test.ts`):
  - `stripBreweryNoiseTypos`: очищає `BRAURIE KEESMANN Brewery` → `KEESMANN Brewery`, `Brouweriij Bosteels Brewery` → `Bosteels Brewery`, `Braurei eichhorn Brewery` → `eichhorn Brewery`, `Browaf Minister Brewery` → `Minister Brewery`; повертає `null` для `Brower`, `Browars`, `Wrowar Brewing`, `BREWERS Pub`, `BrewDog`, `The Bruery`, `Mad Brewger`, `Pilsvar`.
  - `lookupBeer`:
    - рятує `BRAURIE KEESMANN Brewery` / `Bambergen Herren` (`4.8%`) при порожньому першому пошуку й повторному запиті `"KEESMANN Bambergen Herren"` → `bid 1672` (`Keesmann Bräu — Bamberger Herren Pils`);
    - рятує `BRAURIE KEESMANN Brewery` / `Bambergen Herren IPA` (`4.8%`), коли `#353` спершу знімає `IPA` і повертає `not_found` без зняття `BRAURIE`, після чого `breweryNoiseTypoRescue` із `cleanedBrewery` знаходить `bid 1672`;
    - рятує `BRAURIE KEESMANN Brewery` / `HELL` (`4.8%`) при сторонньому хіті першого пошуку й повторному запиті `"KEESMANN HELL"` → `bid 20175` (`Keesmann Bräu — Hell`);
    - рятує `Brouweriij Bosteels Brewery` / `Kwak` (`8.4%`) без додаткового пошуку прямо з `seenCandidates` → `bid 358` (`Brouwerij Bosteels — Pauwel Kwak`);
    - не спрацьовує для контрольних негативних кейсів `Mad Brewger`, `BREWERS Pub`, `Wrowar Brewing`, `BrewDog Deutschland`, а також відмовляє при суперечності ABV або алкогольного класу та не викликає `bareBrandTarget`.
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff` та `replay:issue-diff` для `#483`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Очищення `BRAURIE` у `BRAURIE KEESMANN Brewery` рятує `30617` на живих результатах Untappd | `data_agent_search` + офлайн-прогін `lookupBeer` (П1, П2) і майбутній `replay:issue-diff` PR-у фіксу | Живий пошук `"KEESMANN Bambergen Herren"` уже повертає `bid 1672`, а чинний `matchAgainst` його приймає | сильна |
| Контрольні нецільові бренди (`BrewDog`, `The Bruery`, `Wrowar`, `Pilsvar`, `Mad Brewger`, `BREWERS Pub`) не змінюють поведінки | Скан `7 064` токенів / `6 373` броварень у `snapshot.db` (П3) + модульні тести | Ці конкретні бренди не проходять правило першої літери / OSA + скелета / довжини залишку `≥ 4`; водночас `50` багатотокенних рядків у каталозі проходять фільтр і в рідкісному промаху основного пошуку можуть підібрати іншу форму (ризик розкрито в «Що стане гірше») | середня |
| Основні стадії `lookupBeer` і глобальний матчер `/match` не змінюються | Термінальна позиція кроку в `lookupBeer` + `normalizeBrewery` без змін + майбутній `replay:diff` | Регресій для пив, що вже матчилися раніше, немає; `match_links.id = 5331` автоматично успадковує `untappd_id` після порятунку `30617` | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] Невдалі ретраї назви `#271`/`#353` повертають `not_found` до досягнення зовнішнього термінального кроку (`Bambergen Herren IPA`) | виправлено | §2 і §3 оновлено: обидва повернення `not_found` з `#271`/`#353` на зовнішньому виклику передають керування в `breweryNoiseTypoRescue`, а сам крок запускає `lookupBeer` із `cleanedBrewery` і `noiseTypoRetried: true`; додано тест `BRAURIE KEESMANN Brewery / Bambergen Herren IPA` |
| 2 | [3] Тест `Browaf Minister Brewery` нібито суперечить умові `t.length >= 6` | відхилено | `browaf` і `browar` мають по `6` символів (`b-r-o-w-a-f`, `b-r-o-w-a-r`), `t[0] === n[0]`, `osa("browaf", "browar") === 1`, тож правило `t.length >= 6` і П3 виконуються без змін |
| 3 | [4] Заявка «`stripBreweryNoiseTypos` не чіпає реальні бренди» надто широка проти `50` спрацювань у П3 | виправлено | Таблицю «Заявка → доказ» і «На чому стоїть рішення» звужено до перевірених контрольних брендів (`сильна` → `середня`) із явним розмежуванням від ризику для `50` багатотокенних рядків у П3 |

