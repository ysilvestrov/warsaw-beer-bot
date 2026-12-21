# Термінальний порятунок перекладу суто стильових назв пива у `lookupBeer` (issue #843)

Дата: 2026-12-21
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ dc0dd69 (author: agy) — 2 findings: 2 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-843-spec`).

## Для власника

**Мета.** Усунути промах матчингу в збагаченні, коли магазин називає пиво одним чеським/польським або англійським стильовим словом (`Psenicne 12°`, `HOEGAARDEN WHITE 11,7°`), а на Untappd те саме пиво тієї самої броварні зареєстроване під іншомовним еквівалентом цього стилю (`Weizen`, `Hoegaarden Wit / Blanche`) із тим самим ABV. Після реалізації, деплою та застосування вердиктів обидва живі рядки #843 (`39299` і `68654`) зв'яжуться зі своїми канонічними записами Untappd без додаткових запитів до пошуку.

**Що зміниться для тебе.**
- Мердж цього PR є затвердженням спеки; закриття без мерджу — «ні». Після мерджу наступний прогін реалізує фікс (відкриє PR `Refs #843`), а після мерджу й деплою коду запустить `adjudicate` / `apply` і закриє `#843` за `closeout`.
- Обидва рядки `#843` (`39299` `Primator Brewery / Psenicne 12°` → `bid 30947` `Primátor — Weizen`, `68654` `BROUWERIJ HOEGAARDEN Brewery / HOEGAARDEN WHITE 11,7°` → `bid 6422` `Brouwerij Hoegaarden — Hoegaarden Wit / Blanche`) рятуватимуться в `lookupBeer` після промаху основних стадій — без змін у `/match` і без втручання в `#1142` (рядки `White` / `White beer` без ABV лишаються в `#1142`).
- Схема БД, міграції, ключі `bot.db` і розширення не змінюються; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На поточному `origin/main` (`142105c4`) жива проба `#843` (`replay:issue --max-rows 9 --calls-per-row 8`) пробує обидва живі рядки й не рятує жодного (`rescued: 0, unrescued: 2`) `[проба]` (П1).
- Вже перший запит `searchQueryLadder` (`"Primator Psenicne"` та `"HOEGAARDEN WHITE"`) повертає з Untappd рівно потрібного єдиного кандидата (`bid 30947` `Primátor — Weizen` з `4.8%` та `bid 6422` `Brouwerij Hoegaarden — Hoegaarden Wit / Blanche` з `4.9%`), і обидва проходять строгий гейт броварні (`strictPool`) `[проба]` (П2).
- Рядки провалюються лише на стадіях назви, бо `normalizeName` викидає `weizen`, але лишає `psenicne`, `white`, `wit`, `blanche`, тому `styleNameIdentity` і `nameIdentity` обох боків не збігаються (`psenicne` ≠ `weizen`, `white` ≠ `wit blanche`) `[проба]` (П2).
- У наявному локальному каталозі (`148` зматчених пив із `143` пар «броварня × чиста стильова група`) не виявлено колізій різних пив однієї броварні з тієї самої групи в межах `ABV_TOLERANCE` (`0` відомих колізій у `bot.db`, хоча це не виключає незареєстрованих у локальній БД сортів на Untappd), тоді як дві групи обов'язково мають бути розділеними: одна броварня (`d achouffe`, `богданівська броварня`, `пивна ресторація кант`) справді тримає одночасно і `Weizen`/`Weissbier`, і `Blanche`/`Witbier` (навіть на однакових `5.0%` ABV) `[проба]` (П3).
- Усі контрольні не-стильові або кваліфіковані сусіди (`White IPA`, `Hoegaarden Blanc`, `Chonk: White Chocolate`, `Friedenfelser Hefeweizen Leicht`, `Weizen (2024)`, `White+`, `Wit+`) відсіюються вимогою, щоб усі токени `styleNameIdentity` збігалися з `qualifiedNameIdentity`, сирі залишкові токени містили лише літери (`/^\p{L}+$/u`), і всі токени належали до однієї групи `[виведення]`.

**Ключові рішення.**
1. **Термінальний крок `styleTranslationRescue` лише в `lookupBeer` (`src/domain/untappd-lookup.ts`), який читає тільки `refusedStrictPools` (без нових мережевих пошуків) і не змінює `normalizeName`, `STYLE_WORDS`, `FAMILY_RULES` та `/match`.** Відкинуто: додавати синоніми в `STYLE_WORDS` або змінювати `styleNameIdentity` для `/match` — це б згорнуло різні сусідні стилі в `/match` і в `nameKeys` для всіх пив без перевірки ABV та повної чистоти назви.
2. **Дві окремі, неперетинні скінченні групи стильових синонімів у `src/domain/style-identity.ts`: `hefeweizen` (`weizen`, `hefeweizen`, `weissbier`, `weissen`, `weizenbier`, `psenicne`, `pszeniczne`, `pszenica`, `pszeniczny`, `psenicny`) і `witbier` (`white`, `wit`, `witbier`, `blanche`, `biale`, `bila`, `bile`), без змішування пшеничного гефевайцена з вітбіром і без додавання `wheat`/`pale`/`dark`.** Відкинуто: одна спільна група «Wheat» (зливає `Weissbier` 5.0% і `Witbier` 5.0% в одній броварні, П3); ширші групи `pale`/`dark` («Pale» означає також Pale Ale, «Dark» — Dark Mild, а в активних сиротах немає жодного рядка для такого перекладу, П3).
3. **Суворі запобіжники термінального кроку: відомий скінченний ABV > 0 на обох боках (усі кандидати групи в пулі мають відомий ABV > 0), рівно `1` distinct `bid` у межах `ABV_TOLERANCE` (із запасом `1e-9` для конкурентів), усі токени `styleNameIdentity` == `qualifiedNameIdentity`, сирі залишкові токени без символічних маркерів (`/^\p{L}+$/u`) і належать до однієї групи, вхідна назва не вкорочена ретраями `#271`/`#353`, у пулі немає прямого тотожного кандидата, сторінка не обрізана (`!refusedTruncatedPage`), `!isAlcoholClassMismatch` і `!styleFamiliesContradict`.** Відкинуто: дозволяти порятунок при `abv = null` (змінює поведінку `#1142` без захисту від кількох сортів однієї броварні на кшталт `Brater Blanche 5.5%` / `Witbier 4.0%`, П3).
- **Розглянуто стандартне:** курований пін у `decisions/` для `39299 → 30947` і `68654 → 6422` — відкинуто, бо це систематичний дефект матчера на стильових перекладах (клас `matcher_bug` у `#843`), а не одноразова назва, яку неможливо вивести з тексту.

**Що стане гірше.**
- Якщо на крані з'явиться незареєстроване на Untappd чисте стильове пиво (наприклад, сезонне `Pszeniczne 5.0%`) броварні, яка вже має на Untappd інше чисте пиво тієї самої стильової групи й у межах `0.3%` ABV (`Weizen 4.8%`), термінальний крок прив'яже кран до наявного `bid`.
- Додається ще один термінальний крок до `lookupBeer`, що потребує окремого абзацу в `spec.md`.
- Додаткових запитів до Untappd чи Algolia цей крок не робить (`0` нових викликів пошуку).

**Оцінка.**
- Оцінка власника: не запитувалась в автономному прогоні (мітка issue `#843`: `effort/S`).
- Оцінка автора: **S** (1 PR, до 3 задач у плані: хелпер `styleTranslationGroup` + спільний `qualifiedNameIdentity` у `src/domain/style-identity.ts`, інтеграція `styleTranslationRescue` у `src/domain/untappd-lookup.ts`, юніт-тести на `#843` і негативні охоронці + оновлення `spec.md` + `replay:links` / `replay:issue-diff`). Розклад: код і тести ~65%, `spec.md` і реплей ~35%. Дешевший варіант: куровані піни в `decisions/` для `39299` і `68654` (`XS`, без коду) — лишає невирішеним сам механізм `#843` для майбутніх кранів.

**Питання до власника.**
Немає.

---

## 1. Рядки issue і проби

### Проба П1 — живий стан `#843` на `origin/main` (`142105c4`)

Зліпок: `fileSha256` `166bc8f18a73e98b81b17e40a52c14f81b0ad7dbdb73331233c0609481d2c398`, `builtAt` `2026-12-21T14:02:50.756Z`, `schemaVersion: 53`.

Живі рядки `#843` у зліпку:
- `39299`: `Primator Brewery` / `Psenicne 12°` (`abv: 4.8`, `style: "Weizen"`, `candidates_count: 1`, `review_class: "matcher_bug"`, `unrescued_at: null`, `pubs_now = 0`).
- `68654`: `BROUWERIJ HOEGAARDEN Brewery` / `HOEGAARDEN WHITE 11,7°` (`abv: 4.9`, `style: "WITBIER"`, `candidates_count: 1`, `review_class: "matcher_bug"`, `unrescued_at: null`, `pubs_now = 0`).

`replay:issue --issue 843 --max-rows 9 --calls-per-row 8` на `142105c4706770673a1322e57f5792a6917a2811`:
`{"issue":843,"counts":{"rowsTotal":2,"probed":2,"rescued":0,"unrescued":2,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":9,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`.

### Проба П2 — живий пошук `data_agent_search` і трасування `lookupBeer`

1. `data_agent_search("Primator Psenicne")` → 1 результат:
   - `bid 30947`: `Primátor — Weizen`, `abv: 4.8`, `style: "Wheat Beer - Hefeweizen"`, `rating_count: 37037`, `alias_alt`: `["banane weizen", ..., "weizen psenicne", ...]`.
2. `data_agent_search("Hoegaarden White")` → 1 результат:
   - `bid 6422`: `Brouwerij Hoegaarden — Hoegaarden Wit / Blanche`, `abv: 4.9`, `style: "Wheat Beer - Witbier / Blanche"`, `rating_count: 497310`, `alias_alt`: `[..., "belgian white", ..., "white ale", "wit blanche", "witbier", ...]`.
3. Трасування нормалізації на `142105c4` (`trace843.ts`):
   - `39299`: `strict: true` (`primator` = `primator`), `searchQueryLadder = ['Primator Psenicne']`, `input styleNameIdentity = 'psenicne'`, `cand styleNameIdentity = 'weizen'`, `nameKeys = []`, `lookupBeer: not_found`.
   - `68654`: `strict: true` (`hoegaarden` = `hoegaarden`), `searchQueryLadder = ['HOEGAARDEN WHITE']`, `input styleNameIdentity = 'white'`, `cand styleNameIdentity = 'wit blanche'`, `nameKeys = []`, `lookupBeer: not_found`.

### Проба П3 — скан `994` активних сиріт і всього каталогу `beers` у `snapshot.db`

1. Каталог `beers WHERE untappd_id IS NOT NULL` (`probe843.ts` / `probe843_sim.ts`):
   - Із ширшою перевіркою разом по групі `Wheat`: окремі броварні тримають одночасно і `Weizen`/`Weissbier`, і `Blanche`/`Witbier` (`d achouffe`: `Chouffe Blanche` 6.5% і `Chouffe Weizen` 7.0%; `богданівська броварня`: `Blanche` 4.8% і `Weizen` 5.4%; `пивна ресторація кант`: `Weissbier` 5.0% і `Witbier` 5.0% на однаковому ABV). Отже, `hefeweizen` і `witbier` мусять бути різними групами.
   - Із розділеними чистими групами `hefeweizen` та `witbier` (`styleTranslationGroup`): у всьому каталозі `148` зматчених записів у `143` бакетах `(normalized_brewery, group)` дають рівно `0` пар різних `untappd_id` в межах `ABV_TOLERANCE` (`0.3%` + `1e-9`). (В `hoegaarden||witbier` є `Hoegaarden Wit / Blanche` @4.9% і `0,0%` @0% — розділені ABV та класом алкоголю; `HOEGAARDEN BLANC` @4.9% має токен `blanc`, що не входить у групу.)
2. Активні сироти (`994` рядків у `enrich_failures WHERE retired_at IS NULL AND untappd_id IS NULL`):
   - З непорожньою `styleTranslationGroup` і `abv > 0` знайдено `14` рядків: `39299` (`#843`), `68654` (`#843`), `12066` (`Friedenfelser Hefeweizen` 5.2% vs `Leicht` 2.7% — відкидається кваліфікатором `leicht` та ABV), `38481` (`Sady Pszeniczne 12°` vs `Tey! Pszeniczne` — не чистий стиль), `31816` (`#320`, блоковано гейтом броварні), `68931` (`#989`, блоковано гейтом броварні), `70269` (`#1033`, блоковано гейтом броварні), `405`/`68656` (кандидати мають інші/фруктові слова, не чистий стиль), `31355`/`32648`/`37340`/`68033`/`68866` (0 кандидатів).
   - У групах `marzen`, `dark_lager`, `pale_lager` не знайдено жодного активного сироти, якого врятував би переклад стилю (а слова `pale`/`dark` несуть ризик змішування з `Pale Ale`/`Dark Mild`).
   - Рядки `#1142` (`25964` `White`, `25965` `White beer`) мають `abv = null` і не зачіпаються.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/style-identity.ts`, `src/domain/untappd-lookup.ts` і `spec.md` (без змін у `normalizeName`, `normalizeBrewery`, `STYLE_WORDS`, `FAMILY_RULES`, `matcher.ts`, БД чи розширенні):

1. У `src/domain/style-identity.ts`:
   - винести спільні чисті функції `qualifiedNameIdentity(rawName: string, breweryNorm: string): string` та `survivingRawNameTokens(rawName: string, breweryNorm: string): string[]` (щоб `untappd-lookup.ts` не дублював їх для `#511` і нового кроку): `qualifiedNameIdentity` знімає градуси Плато (`°`), `%`, `alc`/`abv`/`ibu`, лапки й кінцеву пунктуацію, виконує `baseNormalize` і `stripBreweryFromName`, але зберігає нечислові дужкові/кваліфікаторні токени й числа; `survivingRawNameTokens` виділяє сирі токени після зняття `stripSearchNoise` і відлуння броварні (ріжучи лише на пробілах і `/`, відкидаючи лише автономні розділювачі `-`/`|`/тощо, щоб символи на кшталт `+` у `White+` або `White +` лишалися в сирому токені);
   - визначити скінченний список неперетинних груп:
     - `hefeweizen`: `weizen`, `hefeweizen`, `weissbier`, `weissen`, `weizenbier`, `psenicne`, `pszeniczne`, `pszenica`, `pszeniczny`, `psenicny`;
     - `witbier`: `white`, `wit`, `witbier`, `blanche`, `biale`, `bila`, `bile`;
   - додати експортовану чисту функцію `styleTranslationGroup(rawName: string, breweryNorm: string): string | null`:
     - обчислює `clean = styleNameIdentity(rawName, breweryNorm)`;
     - вимагає `clean !== ''` і `qualifiedNameIdentity(rawName, breweryNorm) === clean` (кваліфікатори на кшталт `(Light)`, `(2024)`, `Leicht`, `Dunkel`, серійні префікси або числа блокують);
     - вимагає, щоб `rawTokens = survivingRawNameTokens(rawName, breweryNorm)` збігалися за кількістю токенів із `clean`, кожен сирий токен складався лише з літер (`/^\p{L}+$/u`) і його `baseNormalize(tok)` дорівнював відповідному токену `clean` (так символічні маркери видання на кшталт `White+`, `White +`, `Wit+` або `White#2` гарантовано відхиляються);
     - повертає назву групи, якщо всі токени `clean` непорожні й кожен входить в одну й ту саму групу (що дозволяє як однотокенні `Psenicne` / `White` / `Weizen`, так і двомовні скінченні назви на кшталт `Hoegaarden Wit / Blanche` → `wit blanche`); інакше `null`.

2. У `src/domain/untappd-lookup.ts`:
   - замінити локальні `qualifiedNameIdentity` і `survivingRawNameTokens` на імпорт із `./style-identity`;
   - винести спільний детермінований компаратор спостережень `isBetterObservation` (або перевикористати з `initialismRescue`) для вибору найкращого спостереження в межах одного `bid`;
   - додати термінальний крок `styleTranslationRescue(pool: SearchResult[], tie: ScoredTie | null): SearchResult | null` у `judge()` (після `initialismRescue`) і у фінальний fallback `lookupBeer` перед `breweryNoiseTypoRescue`, який вимагає одночасно:
     1. відомий скінченний вхідний `abv != null && Number.isFinite(abv) && abv > 0` і `!refusedTruncatedPage`;
     2. `inputGroup = styleTranslationGroup(name, breweryNorm)` непорожній і дорівнює `styleTranslationGroup(identityName, breweryNorm)`, і `styleNameIdentity(identityName, breweryNorm) === inputClean` (ретраї `#271`/`#353`, що обрізали смак або стиль, не рятуються);
     3. у `pool` немає кандидата з прямим збігом назви (`styleNameIdentity(result.beer_name, candBreweryNorm) === inputClean || candIdent(result).value === inputClean`), і явні збіги `alias_alt` у `refusedIdentityBids` разом з `pool` не містять більше `1` distinct `bid` (а якщо містять рівно `1` distinct `bid`, це може бути лише сам переможець);
     4. кандидати-відповідники з `pool`: `!isAlcoholClassMismatch(abv, identityName, result)`, `!styleFamiliesContradict(identityName, brewery, result.beer_name, result.brewery_name)`, `candClean !== inputClean`, і `styleTranslationGroup(result.beer_name, candBreweryNorm) === inputGroup`;
     5. кожен кандидат із групи відповідників має відомий скінченний `result.abv > 0` (інакше утримання); рівно `1` distinct `bid` входить у `ABV_TOLERANCE + 1e-9` і має спостереження в межах `ABV_TOLERANCE` (детермінований вибір через `isBetterObservation`); якщо `tie !== null`, переможець також належить `tie.tied`;
     6. `rescueDecided = true` ухвалюється не більше одного разу на `lookupBeer`.
   - Завершити перевіркою `!noiseTypoRetried || isNoiseTypoRescueSafe(...)`, як і в інших термінальних кроках.

3. Оновити `spec.md` (окремий абзац про термінальний крок `styleTranslationRescue` у `lookupBeer` із застереженням, що `normalizeName`, `STYLE_WORDS` і `/match` не змінюються).

## 3. Тести й доказ

- Юніт-тести в `src/domain/style-identity.test.ts`:
  - `styleTranslationGroup` класифікує `Psenicne 12°` і `Weizen` як `hefeweizen`, `HOEGAARDEN WHITE 11,7°` і `Hoegaarden Wit / Blanche` як `witbier`;
  - повертає `null` для `Hoegaarden White IPA`, `CHONK: White Chocolate`, `Friedenfelser Hefeweizen Leicht`, `Weizen (2024)`, `Classic: Weizen`, `White beer`, `Wheat Wine`, `Marcowe`, а також для символічних маркерів видання (`White+`, `White +`, `Wit+`).
- Юніт-тести в `src/domain/untappd-lookup.test.ts`:
  - рятує `Primator Brewery` / `Psenicne 12°` (`4.8%`) → `Primátor — Weizen` (`bid 30947`, `4.8%`);
  - рятує `BROUWERIJ HOEGAARDEN Brewery` / `HOEGAARDEN WHITE 11,7°` (`4.9%`) → `Brouwerij Hoegaarden — Hoegaarden Wit / Blanche` (`bid 6422`, `4.9%`);
  - не змішує групи: `Weissbier` (`5.0%`) не рятується на `Witbier` (`5.0%`), `Blanche` (`5.0%`) не рятується на `Weizen` (`5.0%`), `HOEGAARDEN WHITE` (`4.9%`) не чіпає `HOEGAARDEN BLANC` (`4.9%`);
  - відмовляє без `abv` (`abv: null`, кейси `#1142`), при `abv <= 0`, при різниці ABV > `0.3%`, при відсутності ABV у конкурента групи, при наявності `2` різних `bid` у групі з тим самим ABV, на обрізаній сторінці `ALGOLIA_HITS_PER_PAGE`, при прямому збігу `Weizen` у пулі, при символічному маркері видання (`White+` / `White +` / `Wit+`), та після ретраю `#353` (`Psenicne IPA 12°`).
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff` та `replay:issue-diff` для `#843`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| `styleTranslationRescue` рятує `39299` і `68654` на живих результатах Untappd без додаткових пошуків | `data_agent_search` (П2) + майбутні модульні тести та `replay:issue-diff` PR-у фіксу | Обидва рядки вже отримують правильних єдиних кандидатів у `strictPool` на першому запиті, а їхні групи й ABV тотожні | сильна |
| У локальному каталозі немає відомих колізій усередині `hefeweizen` чи `witbier` у межах `ABV_TOLERANCE` | Скан `148` уже злінкованих записів / `143` бакетів у `snapshot.db` (П3) + юніт-тести | Серед відомих записів локальної БД зафіксовано `0` колізій різних `bid` у межах `ABV_TOLERANCE`, а розділення груп прибирає колізію `Weissbier` vs `Witbier` на `5.0%`; це обмежене свідчення, яке не доводить повноти локальної БД щодо незареєстрованих або сезонних сортів на Untappd | середня |
| Основні стадії `lookupBeer` і глобальний матчер `/match` не змінюються | Термінальна позиція кроку в `lookupBeer` + `normalizeName`/`STYLE_WORDS` без змін + майбутній `replay:diff` | Регресій для наявних матчів і `#1142` (`abv = null`) немає | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] Символічні маркери видання (`White+`, `Wit+`) проходять перевірку `qualifiedNameIdentity === clean`, бо `baseNormalize` знімає `+` | виправлено | §2 і §3 оновлено: `styleTranslationGroup` додатково перевіряє сирі залишкові токени через спільний `survivingRawNameTokens` (кожний токен лише `/^\p{L}+$/u` і збігається з `clean`); додано тести на `White+`, `White +`, `Wit+` |
| 2 | [4] Оцінка сили доказу з каталогу (`сильна`) завищена: скан П3 перевіряє лише вже злінковані записи в `bot.db`, а не повноту Untappd | виправлено | Таблицю «Заявка → доказ» і «На чому стоїть рішення» уточнено: звужено формулювання до відомих записів локального каталогу й знижено силу до `середня` з явним застереженням про межі П3 |
