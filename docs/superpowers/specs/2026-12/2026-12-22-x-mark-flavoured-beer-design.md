# Провідний дескриптор «Flavoured Beer» і пара броварень `x mark ↔ united dutch breweries` у `lookupBeer` (issue #731)

Дата: 2026-12-22
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 84c76f3 (author: agy) — 3 findings: 3 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-731-spec`).

## Для власника

**Мета.** Усунути промах пошуку Untappd і гейту броварні для пив бренду `X-mark` із провідним категорійним дескриптором у назві (`Flavoured Beer Cannabis`, `Flavoured Beer Mojito CAN`), які на Untappd зареєстровані під материнською броварнею `United Dutch Breweries` як `X-Mark <смак> Beer`. Після впровадження, деплою та застосування вердиктів живий рядок #731 (`25923`) автоматично зіллється з канонічним записом `United Dutch Breweries — X-Mark Cannabis Beer` (`bid 3397548`).

**Що зміниться для тебе.**
- Після мерджу цієї спеки наступний прогін реалізує фікс (відкриє PR `Refs #731`), а після мерджу й деплою коду запустить `adjudicate` / `apply` і закриє `#731` за `closeout`.
- Нерозподілений сусідній рядок `25922` (`X-mark` / `Flavoured Beer Mojito CAN`, зараз `review_class: not_on_untappd`, `untappd_lookup_count: 5`, `untappd_lookup_at: 2026-12-08`) також почне знаходитися цим механізмом і зіллється з `64665` (`bid 3397424`), коли настане його чергове вікно повторного пошуку за чинним backoff-розкладом (728 год від останньої спроби для `not_on_untappd`) або після ручного ре-арму; нові картки крамниць у форматі `X-mark / Flavoured Beer <смак>` рятуватимуться одразу.
- Схема БД, міграції, ключі збережених рядків у `bot.db` і розширення не змінюються; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На `origin/main` (`142105c4`) жива проба `#731` відхиляє єдиний рядок `25923` (`probed: 1, rescued: 0, unrescued: 1`) із порожнім списком кандидатів `[проба]` (П1).
- Запит `"X-mark Flavoured Beer Cannabis"` повертає `0` результатів Algolia, тоді як `"X-mark Cannabis"` знаходить єдиного кандидата `United Dutch Breweries — X-Mark Cannabis Beer` (`bid 3397548`, `5.0%`, `9 786` оцінок), а `"X-mark Mojito"` — `United Dutch Breweries — X-Mark Mojito Beer` (`bid 3397424`, `5.9%`, `2 086` оцінок) `[проба]` (П2).
- Навіть із кандидатом у пулі чинний матчер `lookupBeer` відхиляє `25923` (`not_found`), бо `x mark` у `ALIAS_PAIRS` спарений лише з `x marks the hops` (`#679`), а `#138B` вимагає точного залишку після `x mark` (`cannabis beer !== cannabis`) або `≥ 2` токенів у `nameKeys` `[проба]` (П2).
- У зліпку з `67 522` пив провідний префікс `flavoured beer` / `flavored beer` / `piwo aromatyzowane` мають рівно `3` рядки (`25922`, `25923`, `25924`), із яких `25924` (`Flavoured Beer Agave CAN` → `bid 6786704`) уже матчиться на існуючому хвостовому ретраї `#353` після зрізання `CAN` ще до запуску нового кроку `[проба]` (П3).
- Оскільки `25923` і `25922` не мають `abv` у БД, на шляху з курованою парою броварень (`strictPool`) їхнє зіставлення покладається на стандартну оцінку `nearNameScore` (Stage 2a.5) за однотокенним ядром (`cannabis`, `mojito`) за наявності охорони класу алкоголю та ABV із `#353` `[виведення]`.

**Ключові рішення.**
1. **Додати пару `['x mark', 'united dutch breweries']` до курованого `ALIAS_PAIRS` (`src/domain/brewery-aliases.ts`).** Відкинуто: розслабляти `#138B` (`brandPool`), щоб він автоматично відкидав слово `beer` або приймав однотокенні назви без `nameKeys` — це загальне правило на всі бренди на полицях із вищим ризиком хибних збігів. Через наявні пари `x mark ↔ x marks the hops` та `trio stout ↔ united dutch breweries` обидві форми стають хабами в `KNOWN_HUBS`, а не-транзитивність таблиці гарантує, що `trio stout` і `x marks the hops` не зливаються між собою і не стають еквівалентами.
2. **Винести зрізання провідного категорійного префікса (`flavoured beer` / `flavored beer` / `piwo aromatyzowane`) в окремий zero-hit fallback після `#353` (`stripLeadingCategoryDescriptor`), а не в `STYLE_WORDS` чи в основну хвостову функцію `stripDescriptorAndPackaging`.** Відкинуто: додавати `flavoured` / `beer` у `STYLE_WORDS` (руйнує нормалізацію назв пив на кшталт `Root Beer`, `Ginger Beer`, `Beer Geek`) або знімати префікс одночасно з `CAN` у `stripDescriptorAndPackaging` (для `25924` `Flavoured Beer Agave CAN` це перестрибнуло б `"X-mark Flavoured Beer Agave"`, що вже знаходить `bid 6786704`, на неоднозначний запит `"X-mark Agave"` із `bid 3383574`).
3. **Запускати новий крок лише на зовнішньому рівні (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`), коли `#271` і `#353` усе ще залишають `0` кандидатів (`candidates.length === 0`), і лише коли після зняття префікса лишається непорожній `normalizeName(rest) !== ''` (не голе стильове слово чи число).** Відкинуто: запускати ретрай на внутрішніх рекурсивних кадрах `#353` (повторний запуск одного й того самого пошуку при розмотуванні), переобробляти відхилених кандидатів або дозволяти скорочення до голого `IPA`/`Pils`.
- **Розглянуто стандартне:** закрити `25923` ручним курованим піном (`25923 → 3397548` / злиття в `64663`) без змін у коді — відкинуто, бо це залишає нерозв'язаним `25922` (`Flavoured Beer Mojito CAN`) і кожен майбутній смак лінійки `X-mark / Flavoured Beer <смак>`.

**Що стане гірше.**
- Обидві сторони пари (`x mark` та `united dutch breweries`) стають хабами в `ALIAS_PAIRS`; якщо з'явиться вхід `X-mark / <назва іншого пива United Dutch Breweries, напр. Oranjeboom>`, броварний гейт його допустить.
- У рідкісному випадку, коли невідома броварня подасть рядок `Flavoured Beer <слово>` без `ABV`, а основний пошук і `#353` повернуть `0` результатів, повторний запит без `Flavoured Beer` може прийняти єдиного кандидата тієї ж броварні за однотокенним ядром через Stage 2a.5, якщо він не заблокований `isAlcoholClassMismatch` чи `isDescriptorAbvMismatch`.
- У `lookupBeer` та `spec.md` додається ще один вузький крок zero-hit ретраю (+1 виклик `search` лише для рядків із таким префіксом, які інакше занулюють пошук).

**Оцінка.**
- Оцінка власника: не запитувалась в автономному прогоні (мітка issue: `effort/M`).
- Оцінка автора: **S** (1 PR, до 3 задач у плані: пара в `brewery-aliases.ts` + оновлення `KNOWN_HUBS`, `stripLeadingCategoryDescriptor` у `normalize.ts` і zero-hit ретрай у `untappd-lookup.ts` з юніт-тестами, оновлення `spec.md` + доказ `replay:links` і `replay:issue`). Розклад: код і тести ~65%, `spec.md` і реплей ~35%. Дешевший варіант: курований пін `25923 → 64663` (`XS`, без коду) — втрачає порятунок `25922` та інших смаків лінійки `X-mark`.

**Питання до власника.**
Немає.

---

## 1. Рядки issue і проби

### Проба П1 — живий стан `#731` на `origin/main` (`142105c4`)

Зліпок: `fileSha256` `97c16490f80a757bcda2f3192c0da4176c913290a0a443c03fac3c7ae8d1ccf0`, `builtAt` `2026-12-22T07:03:07.941Z`, `schemaVersion: 53`.

Живий рядок `#731` у зліпку:
- `25923`: `X-mark` / `Flavoured Beer Cannabis` (`abv: null`, `outcome: "not_found"`, `candidates_count: 0`, `review_class: "matcher_bug"`, `last_at: "2026-09-28T21:30:05.168Z"`).

`replay:issue --issue 731 --max-rows 9 --calls-per-row 8` (`budgetRemaining.search: 193`, `K: 8`):
`{"issue":731,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":9,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}`.

### Проба П2 — живі пошуки `data_agent_search` і трасування `lookupBeer`

1. Живі запити через `data_agent_search` на `142105c4`:
   - `"X-mark Flavoured Beer Cannabis"` (рівно запит `searchQueryLadder("X-mark", "Flavoured Beer Cannabis")`) → `[]` (`0` результатів).
   - `"X-mark Cannabis"` → `1` кандидат: `bid 3397548`, `United Dutch Breweries — X-Mark Cannabis Beer`, `style: "Spiced / Herbed Beer"`, `abv: 5`, `brewery_alias: ["udb", "united dutch brewery"]`, `rating_count: 9786`.
   - `"X-mark Mojito"` → `1` кандидат: `bid 3397424`, `United Dutch Breweries — X-Mark Mojito Beer`, `style: "Spiced / Herbed Beer"`, `abv: 5.9`, `brewery_alias: ["udb", "united dutch brewery"]`, `rating_count: 2086`.
   - `"X-mark Flavoured Beer Agave"` → `1` кандидат: `bid 6786704`, `X Marks The Hops — X-mark Agave Flavoured Beer`, `style: "Flavored Malt Beverage"`, `abv: null`, `rating_count: 29`.
   - `"X-mark Agave"` → `2` кандидати: `bid 3383574` (`United Dutch Breweries — X-Mark Tequila Beer`, `alias_alt: ["xmark agave spirit"]`, `abv: 5.9`, `rating_count: 1909`) і `bid 6786704` (`X Marks The Hops — X-mark Agave Flavoured Beer`).
2. Трасування `lookupBeer` на `142105c4`:
   - `lookupBeer({ brewery: "X-mark", name: "Flavoured Beer Cannabis", abv: null })` робить `1` запит `"X-mark Flavoured Beer Cannabis"` → `0` результатів; `stripDescriptorAndPackaging("Flavoured Beer Cannabis")` повертає `null` (бо `flavoured beer` у `STYLE_DESCRIPTOR_PATTERN` прив'язано до кінця `$`), результат `not_found` із `candidates: []`.
   - Якщо `lookupBeer` передати `[candCannabis]` на `"X-mark Cannabis"`, `strictPool` порожній (`breweryAliases("X-mark")` = `["x mark", "x marks the hops"]`), спрацьовує лише `brandName` (`"x mark"` є підсписком `"x mark cannabis beer"`), але `hasExactBrandRemainder` вимагає `"cannabis beer" === "cannabis"`, а `nameKeys("Cannabis", "")` порожній (`< 2` токенів) → `not_found`.
   - Коли броварня збігається за `strict` (перевірено підстановкою `brewery: "United Dutch Breweries"` з `name: "Cannabis"` та `[candCannabis]`): Stage 2a.5 `nearNameScore("cannabis", candCannabis)` дає `1.0 - 2 * 0.03 = 0.94` → `matched (bid 3397548)`. Аналогічно `("United Dutch Breweries", "X-Mark Mojito")` із `[candMojito]` → `matched (bid 3397424)`.
   - Для `25924` (`"X-mark"`, `"Flavoured Beer Agave CAN"`, `abv: 0.0`): `#353` знімає `CAN`, запит `"X-mark Flavoured Beer Agave"` знаходить `[6786704]` → `matched (bid 6786704)` без виклику провідного ретраю.

### Проба П3 — охоплення каталогу, сиріт і кранів (`snapshot.db`)

Скан усіх `67 522` записів `beers` (`66 400` злінкованих, `1 092` активних сиріт):
- Провідний префікс `flavoured beer` / `flavored beer` / `piwo aromatyzowane` у `beers.name` зустрічається рівно `3` рази:
  - `25922`: `X-mark` / `Flavoured Beer Mojito CAN` (`abv: null`, `untappd_id: null`, `review_class: "not_on_untappd"`, `untappd_lookup_count: 5`, `untappd_lookup_at: "2026-12-08T21:30:04.027Z"` — повторюваний backoff `728` год);
  - `25923`: `X-mark` / `Flavoured Beer Cannabis` (`abv: null`, `untappd_id: null`, `issue_number: 731`, `untappd_lookup_count: 1`, `untappd_lookup_at: "2026-09-28T21:30:05.168Z"`);
  - `25924`: `X-mark` / `Flavoured Beer Agave CAN` (`abv: 0.0`, `untappd_id: 6786704`, уже закрито попереднім `#353`).
- `0` живих `taps` і `0` `match_links` мають `x-mark` чи `flavoured beer`; серед `22` записів `beers` із нормалізованою броварнею з множини `{x mark, united dutch breweries, x marks the hops, trio stout}` `19` уже злінковано (зокрема `64663` для `bid 3397548`, `64664` для `bid 3383574`, `64665` для `bid 3397424`, `25924` для `bid 6786704`, `25908` для `bid 79060`), і лише `25922` та `25923` не мають `untappd_id`. При порятунку `25923` (`bid 3397548`) та `25922` (`bid 3397424`) наявний шлях `applyLookupOutcome` (`mergeIntoCanonical`) зіллє їх у `64663` і `64665`.

## 2. Зміни в коді та межі

Зміни поведінки — лише в `src/domain/brewery-aliases.ts`, `src/domain/normalize.ts`, `src/domain/untappd-lookup.ts` та `spec.md` (без змін БД, адаптерів розширення чи деплою):

1. **`src/domain/brewery-aliases.ts`:**
   - Додати `['x mark', 'united dutch breweries']` до `ALIAS_PAIRS`.
   - У `src/domain/brewery-aliases.test.ts` додати `'x mark'` і `'united dutch breweries'` до `KNOWN_HUBS` та тести симетричності й не-транзитивності (зокрема `trio stout` не спарено з `x mark`, `x marks the hops` не спарено з `united dutch breweries`).
2. **`src/domain/normalize.ts`:**
   - Додати і експортувати `stripLeadingCategoryDescriptor(rawName: string): string | null`:
     - очищає `rawName` через `stripSearchNoise(rawName)`;
     - перевіряє провідний префікс з уже курованих категорійних фраз: `^(?:flavoured\s+beer|flavored\s+beer|piwo\s+aromatyzowane)(?:\s*[:\-–—]\s*|\s+)(.+)$/iu`;
     - зрізає префікс і перевіряє, що залишок `rest` непорожній, відрізняється від очищеного входу й має ненульовий `normalizeName(rest) !== ''` (запобігає зрізанню до голого стильового слова на кшталт `"Flavoured Beer IPA"` або чистого числа).
3. **`src/domain/untappd-lookup.ts`:**
   - Додати **останній (восьмий)** опційний параметр `leadingDescriptorRetried = false` до сигнатури `lookupBeer(..., noiseTypoRetried = false, sharedQueryCache?: Map<string, SearchResult[]>, leadingDescriptorRetried = false)`, щоб не змінювати позиційні виклики існуючих рекурсивних гілок (`#271`, `#353`, `#483`).
   - У гілці `#353` (`!hasExplicitSeriesMarker && !descriptorRetried && nothingFound()`):
     - якщо `stripDescriptorAndPackaging(name)` повернув `stripped`, а рекурсивний виклик повернув `not_found` із **непорожнім** `retry.candidates` (`retry.candidates.length > 0`), завершувати через `breweryNoiseTypoRescue(retry.searchUrls, retry.candidates)`, як раніше;
     - якщо ж `retry.candidates.length === 0` (кандидатів досі нуль, як у `25922` після зняття `CAN`), додати `retry.searchUrls` до `triedUrls` і продовжити виконання далі; якщо після цього наступний крок не дасть результату, ці URL лишаються у `triedUrls` на виході в `breweryNoiseTypoRescue()`.
   - Одразу після `#353`, лише на не-ретрайних за назвою/опискою кадрах (`!hasExplicitSeriesMarker && !headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried && nothingFound()`), викликати `stripLeadingCategoryDescriptor(stripped ?? name)` (де `stripped` — рядок із `#353`, якщо він виконувався й повернув `0` кандидатів, інакше `null`):
     - якщо результат не `null`, виконати одноразовий рекурсивний виклик `lookupBeer({ ...args, name: leadingStripped }, headRetried, true, inputDigits, identityName, noiseTypoRetried, queryCache, true)`;
     - застосувати ті самі охорони безпеки, що й у `#353`: `isAlcoholClassMismatch(abv, name, retry.result)` та `isDescriptorAbvMismatch(abv, retry.result.abv)` (при порушенні — `not_found` зі збереженим кандидатом у `candidates`, а `searchUrls` з `triedUrls`);
     - якщо `retry.kind === 'not_found'`, передати керування в `breweryNoiseTypoRescue(retry.searchUrls, retry.candidates)` (тобто при порожньому пошуку ще може спрацювати зовнішній `#483`, а сам провідний ретрай ніколи не викликається вдруге при розмотуванні).
4. **`spec.md`:**
   - Задокументувати `stripLeadingCategoryDescriptor` поруч із `#353` (`stripDescriptorAndPackaging`) та нову пару в курованих прикладах `ALIAS_PAIRS`.

## 3. Тести й доказ

- `src/domain/brewery-aliases.test.ts`: симетричність `'x mark' <-> 'united dutch breweries'`, обидві форми як хаби в `KNOWN_HUBS`, ізольованість рукавів (`trio stout` ≠ `x mark`, `x marks the hops` ≠ `united dutch breweries`).
- `src/domain/normalize.test.ts`: `stripLeadingCategoryDescriptor` для `'Flavoured Beer Cannabis'`, `'Flavoured Beer Mojito'`, `'Flavoured Beer: Cannabis'`, `'Piwo Aromatyzowane Wiśnia'`, а також повернення `null` для `'Flavoured Beer'`, `'Flavoured Beer IPA'`, `'Flavoured Beer 12°'`, `'Cannabis Flavoured Beer'` (не провідний).
- `src/domain/untappd-lookup.test.ts`:
  - порятунок `X-mark` / `Flavoured Beer Cannabis` (`abv: null`) через `0` результатів на `"X-mark Flavoured Beer Cannabis"` і знахідку `United Dutch Breweries — X-Mark Cannabis Beer` (`bid 3397548`) на `"X-mark Cannabis"`;
  - порятунок `X-mark` / `Flavoured Beer Mojito CAN` (`abv: null`) послідовно через зняття `CAN` (`0` результатів), зняття `Flavoured Beer` і рівно один пошуковий виклик `"X-mark Mojito"` → `United Dutch Breweries — X-Mark Mojito Beer` (`bid 3397424`);
  - одноразовість запиту при порожньому результаті: для `X-mark` / `Flavoured Beer Nonexistent CAN` на всіх порожніх відповідях запит `"X-mark Nonexistent"` виконується рівно `1` раз (не дублюється при розмотуванні `#353`);
  - збереження поведінки `X-mark` / `Flavoured Beer Agave CAN` (`abv: 0.0`) → `X Marks The Hops — X-mark Agave Flavoured Beer` (`bid 6786704`) на першому кроці `#353` без виклику `"X-mark Agave"`;
  - сумісність з `abv` (не зламано `noiseTypoRetried`): при відомому вхідному `abv: 5.0` і кандидаті з `abv: null` провідний ретрай не відхиляється правилом `isNoiseTypoRescueSafe`;
  - відмова, якщо `#353` уже повернув кандидатів (відхилених матчером — провідний ретрай не запускається), а також відмова за `isAlcoholClassMismatch` і `isDescriptorAbvMismatch` (напр. `abv: 5.0` vs `0.0` або `abv: 8.0` vs `5.0`);
  - збереження відмови для `"Flavoured Beer IPA"` (голий стиль після префікса не запускає пошук).
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff` та `replay:issue-diff` для `#731`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Пошук `"X-mark Flavoured Beer Cannabis"` дає `0` хітів, тоді як `"X-mark Cannabis"` повертає `bid 3397548` і після пари `x mark ↔ united dutch breweries` матчер його приймає | `replay:issue` та `data_agent_search` (П1, П2), плюс майбутній `replay:issue-diff` PR-у фіксу | Живий пошук уже знаходить точне пиво без `Flavoured Beer`, і чинний Stage 2a.5 приймає його при проходженні гейту броварні | сильна |
| Провідне зрізання `Flavoured Beer` зачіпає лише `25922` і `25923`, не змінюючи `25924` (`bid 6786704`) та жодного злінкованого пива каталогу | Скан усіх `67 522` пив у `snapshot.db` (П3) + послідовний порядок `#353` → провідний fallback і юніт-тест на `25924` | Жодне існуюче пиво з префіксом у каталозі не змінює маршруту до вичерпання основного пошуку й `#353` | сильна |
| Додавання `['x mark', 'united dutch breweries']` до `ALIAS_PAIRS` не зливає `trio stout` із `x mark` та `x marks the hops` із `united dutch breweries` | Не-транзитивність `breweryAliases()` і майбутній `replay:diff` / юніт-тести `brewery-aliases.test.ts` | Гарантується існуючою архітектурою `breweryAliases` (один крок лише з хабу, без транзитивності між рукавами) | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] Прапор `leadingDescriptorRetried` не переживає розмотування `#353` при порожніх результатах і дублює пошук | виправлено | §2 і §3 оновлено: провідний ретрай запускається лише на зовнішньому рівні (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`), рекурсивний виклик `#353` має `descriptorRetried = true` і не запускає його; додано тест на одноразовість пошуку при порожніх відповідях |
| 2 | [6] Позиційний 6-й аргумент у рекурсивному виклику стикається з `noiseTypoRetried` та `sharedQueryCache` | виправлено | §2 і §3 оновлено: `leadingDescriptorRetried = false` винесено в 8-й (останній) параметр `lookupBeer` після `noiseTypoRetried` і `sharedQueryCache`, усі існуючі рекурсивні виклики збережено без змін, додано тест на збереження ABV-правил |
| 3 | [6] Обіцянка порятунку `25922` «на наступному тіку крона» не враховує backoff `not_on_untappd` (до 728 год) | виправлено | «Для власника» та П3 оновлено з точними даними зліпка (`untappd_lookup_count: 5`, `untappd_lookup_at: 2026-12-08`): `25922` зіллється при настанні чергового вікна backoff-розкладу (728 год) або після ручного ре-арму |

