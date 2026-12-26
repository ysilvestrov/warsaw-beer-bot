# Пріоритет рівня `same` над `year-fallback` однієї серії у `lookupBeer` (issue #985)

Дата: 2026-12-26
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 5511fe0 (author: agy) — 2 findings: 2 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`), автономний прогін Antigravity (`agy/issue-985-spec`).

## Для власника

**Мета.** Усунути відмови `not_found` у пошуковому матчерi Untappd, коли кандидат рівня `same` і кандидат рівня `year-fallback` однієї серії та однієї пивоварні мають однакову нормалізовану назву й сумісний ABV і розбиваються на нічиїй (зокрема для живого рядка #985 `68806` `Ziemia Obiecana Brewery / Biterek 13°` → `bid 6152766`, а також для збігів із явним роком на кшталт `#1156`).

**Що зміниться для тебе.**
- Після мерджу цієї спеки наступний прогін реалізує фікс (відкриє PR `Refs #985` із тестами, гейтом та доказом реплею), а після мерджу коду й деплою закриє `#985` через `adjudicate` / `apply` / `closeout`.
- Оскільки відсів `year-fallback` стоїть у `matchAgainst` перед усіма стадіями вибору, зміна зачіпає **не лише відмови `not_found`, а й частину вже успішних пошуків**:
  - на Stage 2a (`nameKeys`, `≥ 2` токенів), де `pickByAbv` раніше брав першого кандидата за порядком Algolia, тепер перемагатиме кандидат рівня `same` (наприклад, недатований `Foo Bar` замість `Foo Bar (2026)` при однаковому ABV);
  - на Stage 2a.5 / 2b датований кандидат `year-fallback` із великою кількістю оцінок (`dominantCandidate`) більше не виграє у валідного за ABV і стилем кандидата `same`.
- Сусідній випадок тієї ж причини (`#1156`, `38063` `Perennial / Colourant (2026) / Phase Three`) також почне знаходити `same`-кандидата `Colourant (2026)`, коли дійде черга до `#1156`.
- Схема БД, міграції, каталожний матчер (`matcher.ts`), ключі збережених рядків у `bot.db` і розширення не змінюються; деплой звичайний (без `[deploy:hold]`).

**На чому стоїть рішення.**
- На `origin/main` (`99b1a67f`) жива проба `#985` відхиляє єдиний живий рядок `68806` (`probed: 1, rescued: 0, unrescued: 1`) `[проба]` (П1).
- Запит `"Ziemia Obiecana Biterek"` уже будується зі зрізаним хвостом `13°` і повертає в Algolia двох кандидатів тієї самої пивоварні: `Biterek` (`bid 6152766`, `5.5%`, `Bitter - Extra Special / Strong (ESB)`, `265` оцінок, `digitIdentity = 'same'`) та `Biterek (2026)` (`bid 7664168`, `5.5%`, `Bitter - Session / Ordinary`, `71` оцінка, `digitIdentity = 'year-fallback'`) `[проба]` (П2).
- У зліпку `beers` рядок `68806` має `style = "Extra Special Bitter"` (що збігається з ESB у `6152766`, а не з Session Bitter у `7664168`), а на крані `Strefa Piwa` 2026-й випуск пишеться з явним роком `"Biterek 2026 13°"`; при подачі одного `6152766` `lookupBeer` приймає `68806` одразу, а з обома кандидатами `matchAgainst` дає їм однаковий бал `1.0` і `pickScoredCandidate` відмовляє на нічиїй (`265 < 1000`, `265 / 71 = 3.73 < 5`) `[проба]` (П2).
- У зліпку `bot.db` (`67 585` пив, `1 092` відкриті сироти) `22` відкриті сироти мають датованих і недатованих кандидатів поруч у `candidates_summary`; обмеження правилом ABV захищає випадки, де `same` суперечить ABV (`68459`: `6.4%` проти вхідних `5.7%` зберігає `MMXXV` `5.7%`) `[проба]` (П3).
- Для довільних недатованих входів, де пошук повертає і недатованого `same`, і датованого `year-fallback` з однаковим ABV, вибір `same` — це **свідома політика матчингу за невирішеної двозначності** (замість відмови або опори на порядок Algolia чи домінування оцінок), а не доведена властивість усіх назв Untappd `[виведення]` (вимагає явного схвалення власника в Питаннях до власника).

**Ключові рішення.**
1. **Застосувати політику `same > year-fallback` усередині однієї серії в `lookupBeer` (`matchAgainst`) перед стадіями відбору, поруч із наявним відсівом `number-fallback`.** Відкинуто: порівнювати `input.style` проти `cand.style` (`spec.md` забороняє читати `style` рядків через розходження стилів крамниць та Untappd, і це не допомагає вінтажним нічиїм одного стилю як `#1156`). Відкинуто також обмежувати правило лише тай-брейком після `dominantCandidate`: на Stage 2a (`pickByAbv`) порядок Algolia так само довільно обирає `year-fallback` замість `same`.
2. **Обмежити пригнічення `year-fallback` умовою сумісності ABV і проходженням фільтрів стилю.** Кандидат `same` прибирає `year-fallback` тієї самої серії (`seriesKey` + `breweryAliasesMatch`) лише після `styleOk`, `styleGate.confirms` і `!alcoholMismatch`, і лише коли `same`-кандидат не суперечить `abv` та (`abv` відсутній, або `same` підтверджує `abv`, або `year-fallback` також не підтверджує `abv`). Відкинуто: безумовне прибирання `year-fallback` за наявності `same` (зламало б `68459` `5.7%` → `MMXXV` `5.7%` при недатованому `6.4%` або випадок із `same.abv = null` проти точного ABV у `year-fallback`).
3. **Не змінювати `matcher.ts` (`exacts`).** Каталожний матчер має окреме задокументоване правило `#636` (для кранів без року пул `[...same, ...yearFallback]` за `id DESC`), яке не заважає `#985`.
4. **Розглянуто стандартне:** розв'язати `#985` курованим піном `68806 → 6152766` через PR з рішенням — відкинуто, бо промах спричинений відсутністю пріоритету `same > year-fallback` у `lookupBeer` (що зачіпає й `#1156`).

**Що стане гірше.**
- Можливе хибне злиття: якщо крамниця або кран фактично наливали вінтажну версію `(2026)`, опустивши рік у назві, а на Untappd існує і недатований запис із тим самим ABV (або обидва без ABV), `lookupBeer` обере недатований `same` замість відмови на нічиїй (і на відміну від `matcher.ts`, який для кранів без року бере новіший `id`).
- Зміна впливає на вже успішні результати `lookupBeer`: у Stage 2a втрачається залежність від порядку Algolia (там, де раніше першим випадково приходив `year-fallback`), а на Stage 2a.5 / 2b датований запис `year-fallback` більше не перемагатиме за `dominantCandidate`, якщо поруч є валідний `same`.
- Серії лише з датованими вінтажами без базового запису `same` (наприклад, `#971` `January DIPA` проти `(2024)`/`(2025)`/`(2026)`) змін не дістають і далі залишаються `not_found`.

**Оцінка.** Власник: очікує на відповідь. Автор: **S** (1 PR, до 4 задач: оновлення `spec.md`, зміна в `src/domain/untappd-lookup.ts`, модульні тести в `src/domain/untappd-lookup.test.ts`). Розклад: ~45% код і `spec.md`, ~55% тести й реплей. Дешевший варіант (**XS**): разовий PR з рішенням про пін `68806 → 6152766` — втрачає виправлення загального механізму в `lookupBeer` для пар `same` + `year-fallback` (зокрема `#1156`).

**Питання до власника.**
1. Яка твоя оцінка розміру (`XS`–`XL`) для цієї зміни (авторська оцінка — `S`)?
2. Чи приймаєш політику `same > year-fallback` однієї серії перед усіма стадіями `lookupBeer` як для датованих, так і для недатованих входів (розуміючи, що це змінить і випадки, де раніше `year-fallback` перемагав через порядок Algolia на Stage 2a або через `dominantCandidate`)?

---

## 1. Проби

### П1 — Жива проба `#985` на `origin/main`
Зліпок `/home/yuriy/tmp-wbb/agy-run/snapshot-985.db` (`fileSha256`: `fea71ccc5d8a89b505d8faea6a2351a8b28a665e81a8c5c94d1da5e5fc635afd`, `builtAt`: `2026-12-26T07:03:15.649Z`, `schemaVersion`: `53`), коміт `origin/main`: `99b1a67fc1a49c582f4c8b5c526d0874e4b0ace5`.

Живий рядок `enrich_failures` (`issue_number = 985`, `retired_at IS NULL`, `beers.untappd_id IS NULL`):
- `beer_id`: `68806`, `brewery`: `"Ziemia Obiecana Brewery"`, `name`: `"Biterek 13°"`, `abv`: `5.5`, `style`: `"Extra Special Bitter"`, `candidates_count`: `2`, `review_class`: `"matcher_bug"`.
- У таблиці `taps` для `match_links` цього рядка (`Biterek 2026 13°` / `Browar Ziemia Obiecana Brewery`, паб `Strefa Piwa`, `2026-12-26T00:02:41.004Z`) зафіксовано `abv = 5.0`, `style = "Bitter"` — тобто кран 2026-го випуску явно вказує рік `2026`.

Запуск `wbb_replay_issue` (`--issue 985 --max-rows 10 --calls-per-row 8`):
```json
{"issue":985,"counts":{"rowsTotal":1,"probed":1,"rescued":0,"unrescued":1,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":10,"snapshotSchemaVersion":53,"codeSchemaHead":53,"schemaMismatch":false}
```

### П2 — Відповідь Algolia і трасування `lookupBeer` для `68806`
`data_agent_search` із запитом `"Ziemia Obiecana Biterek"`:
```json
[
  {"bid":6152766,"beer_name":"Biterek","brewery_name":"Ziemia Obiecana","style":"Bitter - Extra Special / Strong (ESB)","abv":5.5,"rating_count":265},
  {"bid":7664168,"beer_name":"Biterek (2026)","brewery_name":"Ziemia Obiecana","style":"Bitter - Session / Ordinary","abv":5.5,"rating_count":71}
]
```
Локальне трасування `lookupBeer` на `origin/main` (`probe-985.ts`):
- `cleanSearchQuery('Ziemia Obiecana Brewery', 'Biterek 13°')` = `"Ziemia Obiecana Biterek"` (градус `13°` уже зрізано).
- `normalizeName('Biterek 13°')` = `"biterek"`, `normalizeName('Biterek')` = `"biterek"`, `normalizeName('Biterek (2026)')` = `"biterek"`.
- `digitIdentity(input, cand)`:
  - для `6152766` (`Biterek`): `'same'`;
  - для `7664168` (`Biterek (2026)`): `'year-fallback'`.
- `Stage 2a` (`nameKeys`) порожній через 1 токен `"biterek"`; на `Stage 2a.5` (`nearMatches`) обидва кандидати отримують оцінку `1.0`. `dominantCandidate` вимагає `rating_count >= 1000` і переваги `>= 5x` (`265` проти `71` — не виконується), тому `lookupBeer` повертає `not_found`.
- При подачі одного `6152766` у заглушку `search` функція `lookupBeer` повертає `matched 6152766`.

### П3 — Перевірка зліпка `bot.db` по сусідніх рядках
У зліпку `67 585` записів `beers` і `1 092` відкриті `enrich_failures`:
- `22` відкриті сироти мають у `candidates_summary` одночасно датовані й недатовані назви.
- `#985` (`68806`, `Biterek 13°`, `5.5%`): `6152766` (`same`, `5.5%`, ESB) vs `7664168` (`year-fallback`, `5.5%`, Session) — однакова `seriesKey = "biterek"`, збіг `abv`, `same` перемагає.
- `#1156` (`38063`, `Perennial / Colourant (2026) / Phase Three`, `abv: null`): `Colourant (2026)` (`same`, `12.9%`) vs `Colourant` (`year-fallback`, `14.0%`) — однакова `seriesKey = "colourant"`, `abv` відсутній, `same` перемагає.
- `#961` (`68459`, `SPO Brewery / Petits Fruits Rogues Du Jardin`, `5.7%`): недатований `same`-кандидат має `6.4%` (`|6.4 - 5.7| = 0.7 > 0.3` — суперечність ABV), тоді як `MMXXV` (`year-fallback`) має `5.7%` — умова ABV зберігає `year-fallback`.
- `#1097` (`70541`, `Kapittel / 15° Herfstbock`): `Kapittel Herfstbock` і `Kapittel Watou Herfstbock (2025)` мають різні `seriesKey`, отже залишаються незачепленими.

## 2. Механізм зміни

### `src/domain/untappd-lookup.ts` (`matchAgainst`)
Поруч із наявним відсівом `number-fallback` у `matchAgainst` (`src/domain/untappd-lookup.ts`), після обчислення `judged` (тобто уже без `alcoholMismatch`) і перевірки `styleOk` та `styleGate.confirms`:

1. Допоміжні предикати (на базі наявного `ABV_TOLERANCE`):
   - `abvFits(r)` — `abv != null && r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) <= ABV_TOLERANCE`;
   - `abvContradicts(r)` — `abv != null && r.abv != null && r.abv > 0 && Math.abs(r.abv - abv) > ABV_TOLERANCE`.
2. Побудова пулу кандидатів рівня `same`, які пройшли фільтри стилю і алкогольного класу (`!alcoholMismatch`, `styleOk`, `!styleGate.vetoed || styleGate.confirms(...)`):
   ```ts
   const sameSeriesSameTier = judged.filter(
     (j) =>
       j.identity === 'same' &&
       j.styleOk &&
       (!styleGate.vetoed || styleGate.confirms(j.result.beer_name, j.result.brewery_name)),
   );
   ```
3. Предикат пригнічення `year-fallback` (`hasSameOfSameSeries(r)`):
   Кандидат `r` із `j.identity === 'year-fallback'` відсівається, якщо в `sameSeriesSameTier` існує кандидат `b`, для якого:
   - `seriesKey(b.result) === seriesKey(r)` (та сама безцифрова серія);
   - `breweryAliasesMatch(breweryAliases(b.result.brewery_name), breweryAliases(r.brewery_name))` (та сама пивоварня);
   - `!abvContradicts(b.result) && (!abvFits(r) || abvFits(b.result))` (`same` не суперечить ABV, і якщо `year-fallback` точно підтверджує ABV входу, то `same` також підтверджує ABV входу).
4. Нерозфільтрований список `unfiltered` у `seenCandidates` (`not_found.candidates`) залишається незмінним, як вимагає `spec.md`.

### `spec.md`
Оновити абзац про `lookupBeer` у розділі цифрової ідентичності (`#636`): зафіксувати, що `lookupBeer` також прибирає кандидатів `year-fallback`, коли в тому самому ряді (`seriesKey` і збіг пивоварні) є валідний за стилем та алкогольним класом кандидат рівня `same`, який не суперечить вхідному `abv` і не поступається цьому `year-fallback` за підтвердженням `abv`.

## 3. Тести та перевірка

Модульні тести в `src/domain/untappd-lookup.test.ts`:
- Приклад `#985`: `Ziemia Obiecana Brewery` / `Biterek 13°` (`abv: 5.5`, `style: 'Extra Special Bitter'`) із заглушкою `[6152766 (Biterek, 5.5%), 7664168 (Biterek (2026), 5.5%)]` в обох порядках повернення дає `matched` `6152766`.
- Приклад `#1156`: `Perennial` / `Colourant (2026) / Phase Three` (`abv: null`) із `[5452613 (Colourant), 6710482 (Colourant (2026)), 6043482 (Colourant (2024))]` в обох порядках дає `matched` `6710482`.
- Охорона ABV (негативні межі):
  - коли `same`-кандидат суперечить вхідному ABV (`6.4%` проти `5.7%`), а `year-fallback` (`5.7%`) збігається — `year-fallback` не пригнічується й перемагає;
  - коли `same`-кандидат має `abv: null`, а `year-fallback` підтверджує вхідний `abv: 5.5` — `year-fallback` не пригнічується і залишається в пулі;
  - коли `same`-кандидат відкинутий через `styleGate` (суперечність стильової родини `#1064`) або має інший `seriesKey` — `year-fallback` не пригнічується.
- Перевірка зміни поведінки для вже успішних пошуків:
  - Stage 2a (`≥ 2` токенів) із `[Foo Bar (2026) 5.5%, Foo Bar 5.5%]` тепер стабільно бере `Foo Bar` незалежно від порядку результатів;
  - Stage 2a.5 із `Foo (2026)` (5000 оцінок, `5.5%`) та `Foo` (200 оцінок, `5.5%`) тепер бере `Foo` (`same`) замість домінування за оцінками `year-fallback`.
- Повний гейт (`npm run typecheck && npm test`), `replay:links` / `replay:diff`, `replay:issue` / `replay:issue-diff` для `#985` і `npm run cross-review -- --author agy`.

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Пошук `"Ziemia Obiecana Biterek"` уже знаходить `Biterek` (`6152766`) і `Biterek (2026)` (`7664168`), і без `7664168` `lookupBeer` приймає `68806` | `data_agent_search` + `probe-985.ts` (П1, П2), майбутній `replay:issue-diff` PR-у фіксу | Корінь відмови `68806` — рівність `same` і `year-fallback` у `matchAgainst` | сильна |
| Для `68806` стиль у БД (`Extra Special Bitter`) відповідає `6152766` (ESB), а кран 2026-го випуску (`Strefa Piwa`) пише рік явно (`Biterek 2026 13°`); для довільного входу без року правило є політикою матчингу за рішенням власника | Зліпок `beers` + `taps` (П1) і затвердження «Для власника» / Питання 2 | Не обґрунтовує загальне правило недоведеною моделлю Untappd — фіксує явне політичне рішення власника | сильна |
| Збереження `year-fallback` за суперечливого або непідтвердженого `same.abv` не ламає добору за ABV (`68459`, `Buzdygan Rozkoszy`) | Скан зліпка `bot.db` (П3) + наявні тести `untappd-lookup.test.ts` | Перевірка `!abvContradicts(b) && (!abvFits(r) || abvFits(b))` захищає ABV-докази | сильна |
| Зміна не зачіпає матчер каталогу (`matcher.ts`) й збережені лінки кранів | Ізоляція правки в `untappd-lookup.ts` + майбутній `replay:diff` | `replay:links` викликає лише `matcher.ts` і покаже `0` змін | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [1] Секція «Для власника» применшує вплив на вже успішні пошуки (Stage 2a `pickByAbv` за порядком Algolia та `dominantCandidate` для `year-fallback`) | виправлено | Оновлено «Що зміниться для тебе», «Що стане гірше», «Ключові рішення» п. 1, «Питання до власника» п. 2 та §3: явно описано, що попередній відсів `year-fallback` перед усіма стадіями змінює й частину наявних збігів Stage 2a та `dominantCandidate`, і додано відповідні тест-кейси до §3 |
| 2 | [2] Центральне припущення про зв'язок недатованої назви крамниці з недатованим записом Untappd подано як «модель даних Untappd» без загального доказу | виправлено | Оновлено «На чому стоїть рішення», «Що стане гірше», «Питання до власника» п. 2 і таблицю «Заявка → доказ»: для `#985` наведено прямий доказ зі зліпка (`Extra Special Bitter` у `68806` + явний `Biterek 2026 13°` у `taps`), а загальне правило для довільних недатованих входів прямо позначено як політику матчингу за невирішеної двозначності на рішення власника |
