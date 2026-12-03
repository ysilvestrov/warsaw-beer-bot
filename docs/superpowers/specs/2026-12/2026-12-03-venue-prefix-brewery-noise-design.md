# Зняття префікса «Restauracja» у назві пивоварні (#919)

Дата: 2026-12-03
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 750fd76 (author: agy) — 3 findings: 3 fixed, 0 rejected

Автор: Antigravity (Gemini)

## Для власника

**Мета.** Пиво, яке крамниця записує з префіксом закладу `Restauracja` (наприклад, `Restauracja Tabun — Angielski Sad`), знаходиться в Untappd за голим брендом (`Tabun`) і отримує рейтинг, а не лишається сиротою.

**Що зміниться для тебе.** На хості та в `.env` нічого не міняється; мердж фіксу = автодеплой без `[deploy:hold]`. Після деплою прогін закриє #919 через `adjudicate`/`closeout` (на стадії 2 вердикт застосовуєш ти). При першому старті після деплою наявна джоба запуску (`backfillNormalizedBrewery`) перерахує й оновить у БД колонку `beers.normalized_brewery` для пив із `restauracja` (`68166` → `tabun`, `41147` → `salio`). Слово `restauracja` прибиратиметься з назви будь-якої пивоварні (і з токенів назви пива в пошуку/ідентичності, як і `browar`/`pivovar`).

**На чому стоїть рішення.**
- Запит `"Restauracja Tabun Angielski Sad"` повертає 0 результатів в Untappd, а `"Tabun Angielski Sad"` повертає точний збіг `bid 5780748` (`Tabun — Angielski Sad`, `Cider - Dry`) `[проба]` (П2).
- У #919 єдиний активний рядок — `beer_id 68166` (`Restauracja Tabun / Angielski Sad`, 7.0%, `Dry cider`); у `taps` його зараз немає `[проба]` (П1).
- У всій БД лише два пива мають `restauracja` у полі пивоварні (`68166` і вже злінковане `41147` `Salio Browar & Restauracja`, `untappd_id 6198661`, де після зняття `browar` і `restauracja` лишається бренд `salio`), і жодне пиво не має `restauracja` у назві (`name`) `[проба]` (П1).
- `Salio Browar & Restauracja` не має запису в `match_links`, тож `replay:links` його не покриває `[проба]` (П1); пошуковий запит для нього перевіряється юніт-тестом `[виведення]`.
- Розширювати список іншими словами (`karczma`, `pub`, `bistro`) без підтвердженого рядка не можна `[вимога власника]` (`CLAUDE.md`).

**Ключові рішення.**
1. Додати `'restauracja'` до `BREWERY_NOISE` (замість окремого ретраю пошуку на нулі + запису в `ALIAS_PAIRS`). Причина: `'restauracja'` — такий самий польський дескриптор типу закладу, як `'browar'` чи `'pivovar'`, і він має діяти одночасно і на побудову запиту (`buildSearchQuery`), і на браму пивоварні (`normalizeBrewery`), і на `beers.normalized_brewery` при старті. Відкинуто: лише `ALIAS_PAIRS` — він не впливає на `buildSearchQuery`, тож запит усе одно давав би нуль і не доходив до брами пивоварні.
2. Додаємо лише `'restauracja'`, без гіпотетичних синонімів. Відкинуто: превентивно додавати `'karczma'`/`'pub'`/`'bar'` — немає підтверджених рядків у #919, а `'bar'`/`'pub'` можуть бути частиною назви бренду.
- Розглянуто стандартне: курований список «банер/префікс → бренд» лише для пошукового запиту (як у #732) — відкинуто, бо там знімався унікальний рекламний банер серії з місяцем/роком, а тут `Restauracja` є загальним польським типом закладу, для якого `BREWERY_NOISE` і призначений.

**Що стане гірше.**
- Слово `restauracja` ігноруватиметься в усіх пивоварнях: якщо колись з'явиться броварня, де `Restauracja` є єдиним розрізнювачем від іншої броварні з тим самим брендом, брама пивоварні вважатиме їх однаковими.
- Оскільки `BREWERY_NOISE` також відкидає токени в `buildSearchQuery` (для назви) та в `stripBreweryFromName`, пива на кшталт `Restauracja Sad` і `Sad` від однієї пивоварні матимуть однакову нормалізовану назву `sad` (свідомо прийнято, як і для `browar`/`pivovar`; у поточному зліпку пив із `restauracja` у `name` немає, П1).

**Оцінка.** Власник: S. Автор: S (1 PR, до 2 завдань: 50% — нормалізатор і юніт-тести в `normalize.ts`/`normalize.test.ts`; 50% — реплей `replay:links` і `replay:issue` на зліпку та гейт). Дешевшого варіанта немає (додавання до `ALIAS_PAIRS` — XS, але не працює без зміни запиту).

**Питання до власника.** Немає.

## Тіло

### Проби

**П1 (зліпок БД `d661f77d7238cc1c1ea6fff12475bf3abfe3469e6566f24d9056324ed389f54c`, 2026-12-03):**
- Активні рядки `#919` (`enrich_failures WHERE issue_number = 919 AND retired_at IS NULL`):
  - `beer_id = 68166`, `brewery = "Restauracja Tabun"`, `name = "Angielski Sad"`, `abv = 7.0`, `style = "Dry cider"`, `unrescued_at = null`.
- Усі записи в `beers` із `lower(brewery) LIKE '%restauracja%' OR lower(brewery) LIKE '%tabun%'`:
  - `32112`: `Tabun` / `Chmielony Cydr` (`untappd_id = null`)
  - `41147`: `Salio Browar & Restauracja` / `Wild Horses: Malina` (`untappd_id = 6198661`)
  - `61866`: `Tabun` / `Macerat` (`untappd_id = 5772723`)
  - `68166`: `Restauracja Tabun` / `Angielski Sad` (`untappd_id = null`)
- `beers` із `lower(name) LIKE '%restauracja%'`: `[]` (0 рядків).
- `match_links` для `Salio` / `6198661`: `[]` (0 рядків).
- У `taps` за `Angielski Sad` або `Tabun` рядків зараз немає (`taps: []`).
- У `beers` запису з `untappd_id = 5780748` ще немає.

**П2 (живий пошук через `wbb-data-agent` `search` / `hydrate`, 2026-12-03):**
- `data_agent_search("Restauracja Tabun Angielski Sad")` → `results: []`.
- `data_agent_search("Tabun Angielski Sad")` → `bid: 5780748`, `beer_name: "Angielski Sad"`, `brewery_name: "Tabun"`, `style: "Cider - Dry"`, `abv: null`, `rating_count: 11`.
- `data_agent_hydrate([5780748])` → підтверджує `beer_slug: "tabun-angielski-sad"`, `rating_count: 11`.

### Механізм у коді

- У `src/domain/normalize.ts` (`BREWERY_NOISE`) додати `'restauracja'`.
- Це автоматично:
  1. Прибирає `'Restauracja'` із `buildSearchQuery` (`"Restauracja Tabun Angielski Sad"` → `"Tabun Angielski Sad"`).
  2. Прибирає `'restauracja'` у `normalizeBrewery` (`"Restauracja Tabun"` → `"tabun"`), щоб брама пивоварні прийняла `"Tabun"`.
  3. При старті бота `src/index.ts` викликає `backfillNormalizedBrewery` (`src/jobs/backfill-normalized-brewery.ts`), яка перераховує `beers.normalized_brewery` для наявних рядків (`68166` → `tabun`, `41147` → `salio`).
- У `src/domain/normalize.test.ts` додати юніт-тести на `cleanSearchQuery` і `normalizeBrewery` для `"Restauracja Tabun"` та `"Salio Browar & Restauracja"`, а також тест на поведінку, якщо `'restauracja'` трапляється в `name`.
- У коді PR-плану прогнати `replay:links` (переконатися, що для не закріплених `match_links` із живими рядками кранів нічого не зламалося) і `replay:issue` для `#919` (`68166 → 5780748`).

## Заявка → доказ

| Заявка | Де записується | Що це доводить | Сила |
|---|---|---|---|
| Пошук і матчинг `Restauracja Tabun` знаходять `bid 5780748` | Блок «Доказ реплею» (частина 2, `replay:issue-diff`) | Жива проба кодом гілки проти `main` на зліпку через `wbb-data-agent` | сильна на дату проби |
| Матчер каталогу не змінив жодного відтворюваного лінка крана | Блок «Доказ реплею» (частина 1, `replay:diff`) | Детерміноване порівняння `main` і гілки лише для не закріплених `match_links` із рядком крана (не покриває `lookupBeer` і `Salio`, якого немає в `match_links`) | сильна в межах названого покриття |
| `beers.normalized_brewery` узгоджено з новим нормалізатором | Колонка `beers.normalized_brewery` у БД (оновлює `backfillNormalizedBrewery` при старті) | Ідемпотентний перерахунок за `normalizeBrewery` (`src/jobs/backfill-normalized-brewery.ts`) | сильна |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: `BREWERY_NOISE` також знімає `'restauracja'` із назви пива в `buildSearchQuery` і `stripBreweryFromName` | виправлено | Перевірено зліпок: у `beers` немає жодного пива з `restauracja` у `name` (П1). Додано явне розкриття ризику колізії назв у «Що стане гірше» та вимогу юніт-тесту в Тілі |
| 2 | 4: `replay:links` не тестує `lookupBeer` і не покриває `Salio` (не доведено, що є в `match_links`) | виправлено | Перевірено `match_links` у зліпку: `Salio` там відсутній (`[]`). Звужено заявку в «На чому стоїть рішення» і «Заявка → доказ» до точного покриття `replay:links`; пошук `Salio` винесено в юніт-тест |
| 3 | 6: твердження «нічого в БД» ігнорує `backfillNormalizedBrewery` при старті | виправлено | Перевірено `src/index.ts` і `src/jobs/backfill-normalized-brewery.ts`. Додано опис автооновлення `beers.normalized_brewery` у «Що зміниться для тебе», Тілі та «Заявка → доказ» |
