# Нічия дублів одного пива в Untappd при `rating_count < 1000` (#1122)

Дата: 2027-01-02
Статус: чекає на затвердження
Spec-review: codex/gpt-6.1-sol @ 80a99dd (author: agy) — 2 findings: 2 fixed, 0 rejected

Автор: агент triage-fixer (`docs/agent/triage-fixer.md`).

## Для власника

**Мета.** Пиво, для якого Untappd містить два дубль-записи тієї самої броварні з однаковою
назвою, стилем і міцністю (як `Fresh Delivery No Boil NEIPA Cashmere` на 63 оцінки й
`FRESH DELIVERY | No Boil NEIPA Cashmere` на 6 оцінок), отримує рейтинг основного запису
замість того, щоб лишатися сиротою. Сьогодні такі рядки губляться лише через те, що в
основного запису менше 1000 оцінок.

**Що зміниться для тебе.** Нічого на хості й у `.env`: зміна лише в коді пошуку, мердж = деплой
без `[deploy:hold]`. Після деплою агент окремим прогоном закриє #1122 через
`adjudicate`/`closeout`. Одне незворотне за сенсом: у правилі #487 («кілька однакових за
балом кандидатів перемагають лише з `FLAGSHIP_MIN_RATINGS` = 1000 і `DOMINANCE_RATIO` = 5»)
з'являється вузький виняток після всіх наявних кроків — для дублів **одного й того самого**
пива (однакова нормалізована назва зі словами стилю та кваліфікаторами в дужках, однакова
броварня, однакова міцність і однаковий відомий стиль) достатньо `DOMINANCE_RATIO` (5×) за
`rating_count` ≥ 5.

**На чому стоїть рішення.**

- Пошук Untappd для обох рядків #1122 (`70623` і `71037`) уже повертає потрібний запис
  `Browar Stu Mostów — Fresh Delivery No Boil NEIPA Cashmere` (bid `7725669`, 5.5 %, 63
  оцінки) разом із його дублем `FRESH DELIVERY | No Boil NEIPA Cashmere` (bid `7725878`,
  5.5 %, 6 оцінок). `[проба]` (Тіло, П1)
- Код відмовляє не через префікс `Fresh Delivery` і не через брак `Cashmere` у назві `70623`:
  без дубля `7725878` обидва рядки `main` уже матчить у `bid 7725669`. Причина відмови
  обох — нічия в Stage 2a.5 між `7725669` і `7725878`, де `63 < FLAGSHIP_MIN_RATINGS`
  (1000). `[проба]` (Тіло, П2)
- У зліпку серед живих сиріт із `candidates_summary` (П3) трапляються як справжні дублі одного
  пива з різницею оцінок (напр. `6216704` / `7024505` у #961), так і дві рівні перевидані
  картки (`Phase Three Kawaii`: 2372 проти 2118, співвідношення 1.12×) чи різні стилі під
  одною назвою (`Starkraft Katowickie`: 4.5 % Pilsner проти 5.0 % Wheat Beer, #1073). Тому
  вимога однакового стилю, міцності й `DOMINANCE_RATIO` 5× відсіює хибні злиття. `[проба]`
  (Тіло, П3)
- Новий крок спрацьовує лише після остаточної відмови `matchAgainst` і після всіх чинних
  рятівних кроків, тож жоден збіг, який код приймає сьогодні, не зміниться. `[виведення]` з
  місця в коді (Тіло, «Дизайн»)
- Хибний лінк гірший за відсутній: розв'язувати нічию дозволено лише тоді, коли всі кандидати
  нічиєї позначають те саме пиво (та сама броварня, та сама повна назва з кваліфікаторами,
  та сама міцність і однаковий відомий стиль), а не два різні пива чи два рівні дублі.
  `[вимога власника]` (`CLAUDE.md`)

**Ключові рішення.**

1. Окремий термінальний крок `sameIdentityDuplicateTiebreak` на `lastTie` після
   `styleTranslationRescue`, замість зниження `FLAGSHIP_MIN_RATINGS` у
   `dominantCandidate`. Відкинуто: зміна `FLAGSHIP_MIN_RATINGS` глобально відкрила б
   популярність для різних пив із низьким рейтингом і зламала б захист #487.
2. Пороги входу для дублів: збіг `normalizeBrewery`, збіг `styleNameIdentity` і
   `qualifiedNameIdentity` (слова стилю такі як `neipa` та нечислові дужки/кваліфікатори не
   зрізаються), `digitIdentity === 'same'`, усі кандидати мають відомий ABV > 0 із розкидом
   ≤ `ABV_TOLERANCE` (0.3) і без суперечності з вхідним ABV, кожен має відомий непорожній
   `style` (не `'Other'`) і всі вони однакові, і кожен має `rating_count` із лідером ≥ 5 та
   перевагою ≥ `DOMINANCE_RATIO` (5×). Відкинуто: `candIdentValue` чи сама `styleNameIdentity`
   — перша зрізає слова стилю (`Foo IPA` vs `Foo`), друга зрізає дужкові кваліфікатори
   (`(Mango)` vs `(Peach)`).
3. Налаштування `normalize.ts`, `BREWERY_NOISE`, `STYLE_WORDS`, порогів score і `/match`
   не змінюємо. Розглянуто стандартне: курований пін у `decisions/` — це дешевший варіант
   нижче, а не системний захист від дублів Untappd.

**Що стане гірше.** Ще один вузький виняток у правилі #487. Ризик: якщо в Untappd під тією
самою броварнею є два дублі одного пива, але основний має лише 6 оцінок проти 0–1 у
застарілої картки-помилки з неправильним вмістом у межах того самого стилю/ABV, обереться
старший за рейтингом; якщо два дублі мають близькі рейтинги (< 5×) або невідомий стиль
(`null`/`Other`), рядок і далі чекатиме злиття на Untappd або ручного піна.

**Оцінка.** Оцінка власника: — (питання 1). Оцінка автора: **S** — один PR, план ≤ 3 задачі:
~40 % — `sameIdentityDuplicateTiebreak` у `src/domain/untappd-lookup.ts`, ~45 % — тести
(обидва рядки #1122, граничні й негативні випадки), ~15 % — оновлення `spec.md`. Дешевший
варіант — без коду: пін обох рядків #1122 на `bid 7725669` (`пін 70623 → 7725669` і
`пін 71037 → 7725669` у коментарі до #1122). Втрачається: автоматичне розв'язання
подальших дублів Untappd із `rating_count < 1000`.

**Питання до власника.**

1. Твоя оцінка розміру (XS–XL)?
2. Правило (ця спека) чи лише піни рядків (дешевший варіант)? Мердж цього PR — правило; якщо
   піни — закрий PR без мерджу й напиши в #1122 обидва рядки `пін <beer_id> → 7725669`.

## Тіло

### Рядки issue й проба `main`

Зліпок `fileSha256` `c4be17e3d802460d99af31dccb3c35c25dc8cc7ed4a44d09be59e17b2a225473`,
`builtAt` `2027-01-02T06:03:28.218Z`. Живі рядки #1122:

| beer_id | brewery | name | abv | style | review_class |
|---|---|---|---|---|---|
| 70623 | `Stu Mostów Brewery` | `No Boil NEIPA` | 5.5 | `NEIPA Cashmere` | matcher_bug |
| 71037 | `Browar Stu Mostów Brewery` | `FRESH DELIVERY CASHMERE` | 5.5 | `NO BOIL NEIPA` | matcher_bug |

`replay:issue` кодом `main` (`c5560fac`, ідентичний коду `origin/main` `089279cf`),
`--max-rows 11 --calls-per-row 8` (бюджет перед пробою: `search` 210, `K` = 8):
`{"issue":1122,"counts":{"rowsTotal":2,"probed":2,"rescued":0,"unrescued":2,"inconclusive":0,"unreached":0,"marked":0},"stoppedBy":null,"maxRows":11}`.

### П1. Що повертає пошук і гідратація

Разові виклики `search` і `hydrate` (2027-01-02) для запитів `searchQueryLadder`:

1. `Stu Mostów No Boil NEIPA` (для `70623`) → 4 кандидати `Browar Stu Mostów`:
   - `6800114`: `Fresh Delivery | No Boil Oatmeal NEIPA Riwaka |` (6.0 %, `IPA - New England / Hazy`, 165 оцінок)
   - `6828164`: `Fresh Delivery | No Boil Oatmeal NEIPA Eclipse|` (6.0 %, `IPA - New England / Hazy`, 122 оцінки)
   - `7725669`: `Fresh Delivery No Boil NEIPA Cashmere` (5.5 %, `IPA - New England / Hazy`, 63 оцінки, рейтинг 3.73)
   - `7725878`: `FRESH DELIVERY | No Boil NEIPA Cashmere` (5.5 %, `IPA - New England / Hazy`, 6 оцінок, рейтинг null)
2. `Stu Mostów FRESH DELIVERY CASHMERE` (для `71037`) → 2 кандидати: `7725669` і `7725878`.
3. `hydrate` для `[7725669, 7725878]`: обидва належать `Browar Stu Mostów`, однаковий стиль
   `IPA - New England / Hazy`, однаковий `abv` `5.5`, однаковий `beer_slug`-корінь, `rating_count` 63 проти 6.

### П2. Де код відмовляє

Разовий скрипт у `/tmp/wbb-agent/probe-1122.ts` (поза репо) викликав `lookupBeer` коду
`main` із заглушкою `search` поверх відповідей П1:

- Обидва рядки проходять strict brewery gate (`stu mostow`) і в Stage 2a.5 (`nearNameScore`)
  відкидають варіанти Riwaka/Eclipse (0.88 проти 0.94 на `70623`).
- Обидва рядки дають однаковий найвищий бал на `7725669` і `7725878` (0.94 для `70623`,
  0.97 для `71037`), тому `pickScoredCandidate` передає нічию в `dominantCandidate`.
- `dominantCandidate` повертає `null`, бо `63 < FLAGSHIP_MIN_RATINGS` (1000). Обидва
  виклики повертають `not_found`.
- При вилученні дубля `7725878` із відповіді той самий код `main` для **обох** рядків
  `70623` і `71037` повертає `{ kind: 'matched', result: { bid: 7725669 } }`.
- Для `7725669` і `7725878`: `normalizeBrewery` = `stu mostow`, `styleNameIdentity` =
  `fresh delivery no boil neipa cashmere`, `qualifiedNameIdentity` =
  `fresh delivery no boil neipa cashmere`, `candidateIdentity.value` =
  `fresh delivery no boil cashmere`.

### П3. Охоплення й межі в зліпку

Скан усіх живих сиріт зліпка (`retired_at IS NULL`, `untappd_id IS NULL`,
`candidates_count >= 2`), у яких `candidates_summary` містить двох кандидатів з однаковою
нормалізованою броварнею й назвою, дав 5 рядків, серед них три показові класи:

- `71037` (#1122, а також `70623` після 4-го кандидата): справжні дублі одного пива (63
  проти 6 оцінок, однаковий стиль і ABV 5.5) — правило врятує.
- `37611` (`Phase Three / Kawaii`): `hydrate` дав `5346145` (2372 оцінки) проти `4345709`
  (2118 оцінок), обидва `7.7%`, співвідношення 1.12× < `DOMINANCE_RATIO` (5) — правило
  відмовляє, як і треба.
- `70465` (#1073, `Starkraft / Katowickie Pils 12°`): `6092071` (4.5 %, `Pilsner - Other`)
  проти `6367117` (5.0 %, `Wheat Beer - Hefeweizen`) — різний ABV (> 0.3) і різний стиль,
  правило відмовляє.
- `68475` (#961, `SPO Brewery`): `6216704` (`Saison Marc De Pinot Noir 2024`, 245 оцінок)
  проти `7024505` (`Saison Marc De Pinot Noir (2024)`, 2 оцінки) — тут `styleNameIdentity`
  відрізняється через дужки `(2024)` проти `2024`, тому вузька вимога рівності
  `styleNameIdentity` свідомо не чіпає #961 (він лишається за власником у `agent:needs-human`).

### Дизайн

- Нова чиста допоміжна функція `sameIdentityDuplicateTiebreak` у `src/domain/untappd-lookup.ts`,
  яка викликається у `judge()` та в кінцевому уточненні `lookupBeer()` на `lastTie`
  **останньою** (після `styleTranslationRescue`, під охороною `rescueDecided` і
  `isNoiseTypoRescueSafe`).
- Умови спрацювання (усі обов'язкові; невиконання будь-якої → `null`, як сьогодні):
  1. `tie !== null && tie.tied.length >= 2` (усі кандидати в `tie.tied` уже дедупліковані за
     `bid` і мають однаковий максимальний бал у `strictPool`).
  2. Усі кандидати `tie.tied` мають однаковий непорожній `normalizeBrewery(r.brewery_name)`.
  3. Усі кандидати `tie.tied` мають однаковий непорожній
     `styleNameIdentity(r.beer_name, bNorm)` і однаковий непорожній
     `qualifiedNameIdentity(r.beer_name, bNorm)` (зберігає слова стилю й не зливає
     `Foo IPA` з `Foo`, а також зберігає нечислові дужки/кваліфікатори на кшталт `(Mango)`
     проти `(Peach)` і серійні префікси).
  4. Для кожного `r` у `tie.tied` `digitIdentity` між першим кандидатом і `r` дорівнює
     `'same'` (не зливає `#1`/`#2` чи різні роки).
  5. Усі кандидати `tie.tied` мають скінченний `abv > 0`, розкид `max(abv) - min(abv) <= ABV_TOLERANCE`
     (0.3), і якщо вхідний `abv` відомий — `!isDescriptorAbvMismatch(abv, r.abv)` для кожного
     кандидата (та `!isAlcoholClassMismatch(abv, identityName, leader)`).
  6. **Кожен** кандидат `tie.tied` має відомий непорожній `style` (`r.style?.trim()` не
     порожній і `!== 'other'` без урахування регістру), і всі вони зводяться до одного
     нормалізованого рядка стилю (`style.trim().toLowerCase()`).
  7. Кожен кандидат `tie.tied` має скінченне число `rating_count` (ніколи `undefined`). Після
     сортування за `rating_count` за спаданням: `leaderCount >= DOMINANCE_RATIO` (5) і
     (`runnerUpCount === 0 || leaderCount / runnerUpCount >= DOMINANCE_RATIO`). Повертається
     `leader`.
- Оновлення `spec.md`: (а) у абзаці правила #487 додати четвертий виняток (#1122) поряд із #613,
  #769, #964; (б) додати абзац про `sameIdentityDuplicateTiebreak` після `styleTranslationRescue`
  з умовами 1–7 і гарантією незмінності наявних збігів.
- Без змін: `rating-dominance.ts` (`FLAGSHIP_MIN_RATINGS` = 1000, `DOMINANCE_RATIO` = 5),
  `normalize.ts`, `BREWERY_NOISE`, `STYLE_WORDS`, `nearNameScore`, `searchQueryLadder`, `/match`.

### Тести (для плану)

- Обидва приклади #1122 (`70623` і `71037`) зі знімками відповідей П1 → `matched 7725669`
  (червоні на `main`), незалежно від порядку `7725669` і `7725878` у відповіді пошуку.
- Відмова за `rating_count`: співвідношення 4.9× (напр. 24 проти 5), `2372` проти `2118`
  (`Kawaii`), `4` проти `0` (< `DOMINANCE_RATIO`), або `undefined` на одному з кандидатів →
  `not_found`.
- Відмова за ідентичністю: різна `styleNameIdentity` (`Riwaka` проти `Eclipse`, `Foo IPA`
  проти `Foo`), різна `qualifiedNameIdentity` (`Fresh Delivery Cashmere (Mango)` проти
  `Fresh Delivery Cashmere (Peach)`), різна `normalizeBrewery`, різні `digitIdentity`
  (`#1` проти `#2`) → `not_found`.
- Відмова за ABV / стилем: розкид ABV кандидатів > 0.3 (`4.5` проти `5.0`), відсутній ABV у
  дубля, суперечність із вхідним ABV > 0.3, різні стилі (`Pilsner - Other` проти `Wheat Beer -
  Hefeweizen`), або `style` дорівнює `null` / `''` / `'Other'` хоча б в одного кандидата →
  `not_found`.
- Границя: вхід без `abv` (`null`), два дублі з однаковим ABV `5.5`, однаковим відомим стилем
  і оцінками `63` vs `6` → `matched 7725669`; Stage 2b fuzzy tie за тими самими умовами →
  `matched`.
- Пріоритет наявних кроків: коли `seriesVariantAbvRescue` або `dominantCandidate` уже
  визначають переможця — результат як на `main`.

## Заявка → доказ

| Заявка | Де записано | Що доводить | Сила |
|---|---|---|---|
| Пиво злінковане з основним Untappd bid на нічиї дублів | `beers.untappd_id` (`untappd_id_source = 'search'`) | strict brewery gate, однакова `normalizeBrewery`, однакові `styleNameIdentity` і `qualifiedNameIdentity`, `digitIdentity === 'same'`, сумісний `abv > 0` (≤ 0.3 між дублями й від входу), однаковий відомий непорожній `style` (не `'Other'`), усі `rating_count` відомі й лідер ≥ 5 та ≥ 5× над другим (П1, П2) | сильна в межах однакового відомого стилю, однакових кваліфікаторів й ABV; ризик для двох помилкових stub-записів описано в «Що стане гірше» |
| Наявні збіги й захист #487 не змінюються | `spec.md` (абзац правила #487 і крок #1122) | крок термінальний на `lastTie` після всіх рятівних кроків; `FLAGSHIP_MIN_RATINGS` = 1000 не змінено; негативні тести (1.12×, різні стилі, відсутній стиль, `(Mango)` vs `(Peach)`) | сильна після реалізації тестів у плані |

## Рев'ю спеки

| № | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | 6: `styleNameIdentity` зрізає нечислові дужкові кваліфікатори (`(Mango)` vs `(Peach)`) і серійні префікси, тож різні пива пройшли б як дублі | виправлено | Умова 3 тепер вимагає збігу як `styleNameIdentity`, так і `qualifiedNameIdentity` (яка зберігає дужки й префікси), та додано негативний тест `(Mango)` vs `(Peach)` |
| 2 | 3: умова 6 пропускала кандидатів із `style: null`/`'other'`, тоді як таблиця «Заявка → доказ» стверджувала «однаковий непорожній `style`» | виправлено | Умова 6, секція власника, таблиця доказів і план тестів узгоджені: кожен кандидат мусить мати відомий непорожній `style` (не `'other'`), і всі стилі мають збігатися |
