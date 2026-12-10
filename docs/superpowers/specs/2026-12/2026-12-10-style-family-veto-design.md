# Вето суперечності стильових родин у матчері (issue #1064)

Дата: 2026-12-10
Статус: чекає на затвердження (поправка 2026-12-10 після реплею; первинна версія затверджена 2026-12-10)
Spec-review: codex/gpt-6.1-sol @ cc0d8e4 (author: claude) — 3 findings: 3 fixed, 0 rejected

## Для власника

**Мета.** Пиво, у назві якого стоїть один стиль, більше не дістає рейтинг і статус «пив / не пив» пива з назвою іншого стилю
тієї самої броварні: `WRCLW Pils` — не портер, `Uwaga APA` — не `Uwaga IPA`, `Katowickie Pils` — не `Katowickie Weizen`.
Зараз таких хибних лінків на кранах щонайменше 32 незапінених (і один запінений, #1067); після фіксу вони стають
сиротами й шукаються на Untappd заново за власним текстом.

**Що зміниться для тебе.**
- Після деплою ingest сам переобчислить незапінені лінки. На реплеї 1775 лінків із кранами в зліпку (П5): 9 хибних
  стають сиротами (без рейтингу до наступного проходу enrich-крона), 3 хибні переходять на правильне пиво, 1 колишня
  сирота знаходить своє, 1 хибний лишається в межах родини Lager (#1068). Втручання не потрібне.
- Запінений кран `WRCLW Pils 12,5°` (link 1572) фікс не чіпає: пін людини не переоцінюється. Його ремонт — окремо, #1067,
  **лише після** деплою цього фіксу.
- MCP / `/match` на `Stu Mostów / WRCLW Pils` відповідатиме `not_in_catalog` замість портера, доки не змерджено
  окремий PR з парою Stu Mostów ↔ WRCLW в `ALIAS_PAIRS` (твоє рішення, слідом за цим).
- Схема БД не міняється, міграцій немає; звичайний деплой без `[deploy:hold]`; відкат коду безпечний.

**На чому стоїть рішення.**
- `normalizeName` викидає стильові слова, тож `WRCLW Pils` і `WRCLW Lager` дають ключ `wrclw`; від назви лишається бренд,
  і fuzzy приймає `wrclw` ⊂ `wrclw baltic nitro` з confidence 1.0, бо захист від розбіжних назв бачить лише вже
  нормалізовані токени `[проба]` (П1).
- Те саме злиття є і в точній стадії: `WRCLW / WRCLW Stout` дає `exact` на `WRCLW Pils` (рядок з більшим id) `[проба]` (П1).
- Живий пошук Untappd (`lookupBeer`) приймає єдиного кандидата іншої родини (`Katowickie Pils` → `Katowickie Weizen`,
  `WRCLW Pils` → `WRCLW Baltic Porter Nitro` з рідним аліасом броварні), а злиття сироти з канонічним рядком робить такий
  лінк довготривалим (`merged_at`) `[проба]` (П3). Тому вето в одному каталожному матчері не досить.
- Вето лише за **назвами** обох боків відкидає 33 із 4077 наявних лінків прод-БД, і всі 33 переглянуто вручну як хибні;
  варіант, що підставляє стиль крана чи Untappd, коли назва стилю не має, відкидає 71, з них щонайменше 10 — справжні
  (`Kriek` → `Kriek`, `CALIFIA` → `Califia`, `Mc Farmer` → `MC Farmer`, `Staropramen Unfiltered`) `[проба]` (П2).
- Пиво однієї родини (IPA ↔ Double IPA, Pils ↔ Lager) це вето не розрізняє — це свідомо винесено в #1068 `[вимога власника]`.
- Злиття саме цього крана в минулому (пін 1572) пояснюється тим самим механізмом, але журналу подій немає `[виведення]` (П4).

**Ключові рішення.**
1. **Вето за суперечністю родин, не зміна ключа назви.** Стильові слова лишаються поза `normalizeName`; кандидат
   відкидається, лише коли обидві назви несуть стильову родину і множини родин не перетинаються. Відсутність стилю з
   одного боку — не доказ. Відкинуто: лишати стильові слова в ключі — зламає всі матчі, де крамниця дописує чи
   пропускає «IPA», і змінить ключі всього каталогу.
2. **Лише назви, без підстановки стилю.** Стиль крана й стиль Untappd не беруться навіть як запасний доказ. Відкинуто:
   підстановка ловить на ~40 лінків більше, але з ≥ 10 хибними відмовами (П2), бо стилі крамниць і Untappd
   плутають Pale Ale/IPA, Sour/IPA, пшеничний ležák/Lager.
3. **Вето стоїть усюди, де стоїть фільтр цифр `different` (#636):** три стадії каталожного матчера, фільтр кандидатів
   `lookupBeer` (за початковою назвою, не за скороченою ретраями), гейт веб-фолбеку, а також пошук наявної сироти
   (`ensureOrphan`), резолвлення сироти за bid і злиття сиріт з канонічним рядком (`dedupeBreweryAliases`).
   Відкинуто: лише каталожний матчер — хибний кран стає сиротою, а сирота з тим самим ключем (`Uwaga IPA` для
   `Uwaga APA`) або enrich зливає його з тим самим чужим пивом і закріплює штампом злиття.
4. **Родини — наявна таблиця `FAMILY_RULES` (`style-family.ts`), без змін, з її пріоритетом:** `pastry` (Sour) не додає
   родини, коли назва вже несе IPA, Stout чи Porter. Відкинуто: власна таблиця для вето — друге визначення «стилю»
   поряд із фільтрами `/filters`, що розійдеться з першим.
5. **Поправка після реплею: якщо вето когось відкинуло, переможець мусить мати спільну з входом родину.** Без цього
   матчер, прибравши `Bałtycki Basior Pils`, брав наступного кандидата без стильового слова — `Bezalkoholowe`;
   так само `Miłosław Pilsner` → `Białe`, `AMERICAN STOUT` → `Belgian Tripel` (П5). Це правило #665 для градусів:
   відмова одному сусідові не доводить іншого. Діє в exact, anchored, fuzzy, `lookupBeer`, сирітах і рядку пари `/enrich/*`. Відкинуто: лише вето —
   міняє одне чуже пиво на інше.
- **Розглянуто стандартне:** пара в `ALIAS_PAIRS` (легкий шлях) — відкинуто як фікс, бо без вето пара сама відкриває
  точне злиття `wrclw` на будь-яке пиво бренду з одним стилем у назві; лишається окремим PR після цього.

**Що стане гірше.**
- 32 крани до наступного проходу enrich-крона після деплою без рейтингу (відсутня відповідь замість хибної); кожен коштує до одного
  лукапу Untappd — у межах бюджету.
- Пиво, назва якого справді несе дві несумісні родини з різних мов чи жартома (`India Double Porter` проти
  `India Pale Ale Citra`), але є одним пивом, лишиться сиротою. У прод-даних такого не знайдено (П2).
- Злиття всередині родини (Pils ↔ Lager, IPA ↔ Double IPA) лишаються до #1068.
- MCP / `/match` для `Stu Mostów / WRCLW Pils` до PR з парою аліасів дає `not_in_catalog`.

**Оцінка.**
- Оцінка власника: M, на межі з L залежно від рішення.
- Оцінка автора: **M** — один PR, ядро й периферія окремими планами. Розклад: предикат родин з тестами ~20%; три стадії
  `matchPrepared` ~20%; `lookupBeer` і веб-фолбек ~20%; сироти (`ensureOrphan`, резолвлення за bid, `dedupeBreweryAliases`)
  ~20%; `spec.md` і доказ `replay:links` ~20%. Рев'ю спеки додало шар сиріт, тому M ближче до межі з L. Дешевший варіант — лише fuzzy-стадія
  каталожного матчера (S): лишає точні злиття (`Uwaga APA` → `Uwaga IPA`, 28 із 33) і повторне хибне злиття через enrich.

**Питання до власника.** Немає.

## Тіло

### Механізм

`normalizeName` (`src/domain/normalize.ts`) викидає `STYLE_WORDS` (`pils`, `lager`, `porter`, `stout`, `ipa`, …). Назва
«бренд + стиль» згортається до бренду, і різні пива однієї броварні з одним бренд-префіксом отримують той самий
`nameNorm`:

- **exact:** `c.nameNorm === nn` — `WRCLW Stout` = `WRCLW Pils` = `wrclw`; перемагає найновіший `id`;
- **fuzzy:** `nameTokensDiverge(nn, cand)` вимагає непокритого токена з **обох** боків; у `wrclw` проти
  `wrclw baltic nitro` вхід повністю покритий, тож розбіжності немає, а оцінка Searcher — 1.0;
- **lookupBeer:** стадії назви працюють на тій самій нормалізації; єдиний кандидат зі збігом броварні (зокрема через
  рідний аліас Untappd) приймається.

`#663` закрив випадок, коли назва згортається в `''`; тут лишається непорожній, але неінформативний залишок.

### Предикат

`styleFamiliesContradict(inputName, inputBrewery, candName, candBrewery): boolean` у новому модулі
`src/domain/style-veto.ts`:

1. для кожного боку: `baseNormalize(stripSearchNoise(name))`, далі `stripBreweryFromName(…, normalizeBrewery(brewery))`,
   щоб слово з назви броварні не стало родиною;
2. множина родин = кожне правило `FAMILY_RULES`, ключове слово якого є **цілим токеном** назви (Pale Ale — `apa` або
   пара `pale` + `ale`, як у `canonicalStyleFamily`; `india` + `pale` + `ale` — IPA, не Pale Ale, інакше
   `India Pale Ale` ↔ `IPA` дала б хибну суперечність — уточнення під час реалізації). На відміну від `canonicalStyleFamily`, береться **множина**, не перша
   родина: `Black IPA Stout` несе дві. Пріоритет таблиці зберігається: якщо Sour дає лише ключове слово `pastry`, а в
   назві є IPA, Stout чи Porter, Sour до множини не входить (`Pastry Stout` → `{Stout}`, тож `Pastry Stout` ↔
   `Pastry Sour` — суперечність);
3. суперечність = обидві множини непорожні **і** не перетинаються.

Стилі рядків (`style`) предикат не читає (рішення 2).

### Де застосовується

| Місце | Точка | Поведінка |
|---|---|---|
| `matchPrepared`, exact | фільтр `exacts` поряд з `keepGrade` | суперечливий кандидат вибуває з пулу; інший кандидат тієї самої назви може виграти |
| `matchPrepared`, anchored | фільтр `anchored` поряд з `keepGrade` | так само |
| `matchPrepared`, fuzzy | фільтр результатів Searcher поряд з `keepGrade` | суперечливий результат не може бути переможцем; без інших — `null` |
| `lookupBeer` | фільтр кандидатів поряд з `identity !== 'different'` (рядок ~809) | бік входу — **початкова** назва (`identityName`, як для інших гардів ідентичності), не скорочена ретраями `#271`/`#353`: інакше `Brand IPA` після ретраю `Brand` прийняв би єдиного `Brand Stout`; нефільтрований список лишається в `not_found.candidates` |
| веб-фолбек `evaluateCandidate` | після `reject:digits`, до гейту назви | нова стадія `reject:style-family` (`reject:style` уже зайнята гідрацією стилю для градусу) |
| `ensureOrphan` | поряд з `digitsCompatibleAsPeers` | сирота іншої родини з тим самим ключем (`Uwaga IPA` для `Uwaga APA`) не повертається; створюється своя сирота з текстом крана |
| резолвлення сироти за bid (`upsertBeerByBid`) | поряд з фільтром `same`/`year-fallback` | сирота іншої родини не бере bid картки |
| `dedupeBreweryAliases` | поряд з `digitIdentity` | сирота не зливається з канонічним рядком іншої родини |
| `/enrich/*`, `findBeerRow` (поправка після рев'ю PR) | вибір рядка пари поряд з `pickRowByDigits` | картка `Uwaga APA` не бере рядок `Uwaga IPA` ні як злінкований bid, ні як сироту для запису bid |

У місцях, що вибирають із пулу (сироти, резолвлення за bid, рядок пари `/enrich/*`), діє той самий гейт, що в матчері:
після вето лишаються лише рядки, які підтверджують родину входу (`styleCompatibleRows`). `dedupeBreweryAliases`
оцінює пари поодинці й бере лише вето.

Предикат симетричний, тож порівняння рівних (сирота ↔ кран) не потребує окремої версії.

Поза правилом свідомо: людські піни, пам'ять злиттів (`merged_at`), authoritative bid — їх вето не переоцінює;
групування неприв'язаних кранів у `/newbeers` (лише показ); `cleanup-polluted-ontap` бере результат матчера.

### Проби

**П1. Каталожний матчер, міні-каталог (`tmp/probe-1064.ts`, `main` @ ec621437).**

```
"WRCLW Pils" -> "wrclw"    "WRCLW Baltic Porter Nitro" -> "wrclw baltic nitro"
Stu Mostów Brewery / WRCLW Pils 12,5° -> {"id":27,"confidence":1,"source":"fuzzy"}
Stu Mostów / WRCLW Pils               -> {"id":27,"confidence":1,"source":"fuzzy"}
WRCLW / WRCLW Pils                    -> {"id":18042,"confidence":1,"source":"exact"}
Stu Mostów Brewery / WRCLW Schöps 14,5° -> null
Stu Mostów Brewery / WRCLW Stout      -> {"id":27,"confidence":1,"source":"fuzzy"}
WRCLW / WRCLW Stout                   -> {"id":18042,"confidence":1,"source":"exact"}
WRCLW / WRCLW Lager  (у каталозі є WRCLW Lager, id 500) -> {"id":18042,...,"source":"exact"}
```

Останній рядок — злиття всередині родини Lager; це вето його не ловить (#1068).

**П2. Наявні лінки прод-БД (`tmp/probe-1064-veto.ts`, знімок 2026-12-08, 4077 лінків).**

| Варіант | Відкинуто | Склад |
|---|---|---|
| назва ↔ назва (обраний) | 33 | c=1: 28, fuzzy: 4, pinned: 1 |
| назва входу ↔ назва або стиль Untappd кандидата | 46 | — |
| назва або стиль крана ↔ назва або стиль Untappd | 71 | c=1: 57, fuzzy: 7, merged: 5, pinned: 2 |

Обраний варіант, усі 33 переглянуто (вибірка): `Bałtycki Basior Weizen 12°` → `Bałtycki Basior Pils`;
`Uwaga APA` → `Uwaga IPA`; `Katowickie Pils 12°` → `Katowickie Weizen`; `Tennent’s Stout` → `Tennent's IPA`;
`Porter Otwocki 15,5°` → `Otwocki Pils`; `Keto Weizen 10°` → `Keto Sour`; `Klasycznie: Gose` → `Klasycznie Dry Stout`;
`IPA 15°` → `Weizen`; `Light Pils 9°` → `Slightly Perverted Juicy Sour`; запінений `WRCLW Pils 12,5°` → `WRCLW Pszeniczny`.
Злитих (`merged_at`) серед 33 немає.

Хибні відмови широкого варіанта (вибірка): `Kriek` [Lambic wiśniowy] → `Kriek` [Wheat Beer - Fruited];
`CALIFIA` [West Coast India Pale Ale] → `Califia` [IPA - American]; `Mc Farmer` → `MC Farmer`;
`Staropramen Unfiltered 11,9°` [Nefiltrovany Svetly Lezak] → [Wheat Beer - Other];
`Litovel Pšeničný Ležák 11°` → `Litovel Pšeničné pivo`; `5 Element 13°` [Rye APA] → [IPA - Rye].

Розмір класу (`tmp/probe-1064-class.ts`): 1395 ключів `(brewery, name)` з ≥ 2 bid і різними сирими назвами
(3864 рядки каталогу); 320 пив, у яких після нормалізації лишається лише бренд.

**П3. `lookupBeer` з одним кандидатом (`tmp/probe-1064-lookup.ts`, фейковий пошук).**

```
Uwaga APA          -> Uwaga IPA                 : not_found
WRCLW Pils 12,5°   -> WRCLW Pszeniczny          : matched   (рідний аліас Stu Mostów)
WRCLW Pils 12,5°   -> WRCLW Baltic Porter Nitro : matched
Katowickie Pils 12° -> Katowickie Weizen        : matched
Tennent’s Stout    -> Tennent's IPA             : matched
```

**П4. Походження піна 1572 (знімок 2026-12-08).** Link 1572 (`WRCLW Pils 12,5°` / `Stu Mostów Brewery` → 13614,
confidence 1.0, `reviewed_by_user = 1`, `merged_at = NULL`) має id із часів до перебудови v33. Злиття 05.12
(70264 → 13614) його не переносило: воно штампує `merged_at` на лінках з confidence 1.0, а в 1572 штампа немає. Рядок
13614 не позначений `curated`, тож пін не пройшов через `pinMatch` після #384 і не існував на 13614 під час бекфілу v22.
Найімовірніше: давній лінк confidence 1.0 на сироту-пшеничне від того самого згортання назви, перенесений злиттям
старішим за #366. Журналу немає — тому `[виведення]`.

**П5. `replay:links`, `main` (ec62143) проти гілки (e99b4dc), той самий зліпок (sha256 0d2dfb9f…), 1775 лінків.**
Перший прогін (лише вето) змінив 11, з них 6 — з одного чужого пива на інше без стильового слова:
`Bałtycki Basior Weizen 12°` → `Bezalkoholowe`, `Miłosław Pilsner 12,2°` → `Miłosław Białe`, `Katowickie Pils 12°` →
`Katowickie`, `Cieszyn Pilsner 11,8°` → `Ciemna Strona Cieszyna`, `AMERICAN STOUT` → `Zwycięski Belgian Tripel…`,
`Maryensztadt Klasycznie IPA 16°` → `Klasycznie - Rauchbock`. Звідси рішення 5. Другий прогін (вето + підтвердження),
`changed: 13`:

| link | кран | було | стало |
|---|---|---|---|
| 110 | Bałtycki Basior Weizen 12° | Bałtycki Basior Pils | сирота |
| 142 | Black IPA | Black Curris (RIS) | сирота |
| 399 | FRUIT SOUR | Fruit's Paradise Hazy IPA | сирота |
| 1005 | New Zealand Pils 13° | New Zealand NEIPA | New Zeland pils |
| 47439 | Miłosław Pilsner 12,2° | Miłosław IPA | Miłosław Czeski Lager (родина Lager, #1068) |
| 49894 | TEY! Session IPA 12° | Tey! Porter Bałtycki | сирота |
| 91866 | Marzen 13.2° | сирота | Aecht Schlenkerla Rauchbier – Märzen |
| 154787 | Maryensztadt Klasycznie APA 12° | Klasycznie Dry Stout | Maryensztadt Klasycznie APA |
| 206182 | Katowickie Pils 12° | Katowickie Weizen | сирота |
| 206918 | Cieszyn Pilsner 11,8° | Stout Cieszyński | сирота |
| 207389 | AMERICAN STOUT | American Barleywine Grand Prix | сирота |
| 208319 | Klasycznie: Gose | Klasycznie Dry Stout | Maryensztadt Klasycznie Gose |
| 224189 | Maryensztadt Klasycznie IPA 16° | Maryensztadt Klasycznie APA | сирота |

Решта 33 лінків П2 у реплей не потрапили: у зліпку немає рядка крана (`noTapRow`), тож реплей їх не переобчислює;
ingest переобчислить їх, коли кран з'явиться знову.

### Зміни в `spec.md`

Новий абзац після «Назви кранів лише зі стилю (#663)»: «**Суперечність стильових родин (#1064).**» — предикат, чотири
точки, поза правилом. Рядок у таблиці «заявка → доказ» нижче.

### Тести

- предикат: суперечність, перетин (`Black IPA Stout` ↔ `Stout`), порожня множина з одного боку, родина в назві броварні,
  `Pale Ale` через `pale` + `ale`, назва лише зі стилю;
- `matchPrepared`: П1 дослівно (fuzzy → `null`; exact обирає несуперечливого кандидата тієї самої назви, коли він є);
- `lookupBeer`: П3 → `not_found` з кандидатом у `candidates`; ретрай: `Brand IPA` без результатів → ретрай `Brand` →
  єдиний `Brand Stout` відкидається;
- `ensureOrphan`: наявна сирота `Uwaga IPA`, вхід `Uwaga APA` → новий рядок; наявна `Uwaga IPA`, вхід `UWAGA IPA` → той самий;
- резолвлення за bid і `dedupeBreweryAliases`: суперечлива пара не зливається;
- предикат: `Pastry Stout` ↔ `Pastry Sour` — суперечність; `Pastry Stout` ↔ `Imperial Stout` — ні;
- веб-фолбек: `reject:style-family`;
- регресія: `Uwaga Pils` ↔ `UWAGA PILS`, кандидат без стилю в назві приймається як раніше.

### Доказ у PR

`replay:links` на зліпку `main` проти гілки (`docs/data-agent.md` §6.1): очікувано змінюються рівно лінки з П2
(обраний варіант, без запінених), жоден інший.

## Заявка → доказ

| Заявка | Де записано | Що доводить | Сила |
|---|---|---|---|
| Лінк крана confidence 1.0 / `exact` — те саме пиво; відтепер також: назви не несуть різних стильових родин | `match_links.untappd_beer_id`, `confidence` | предикат у трьох стадіях `matchPrepared`; тести П1; `replay:links` | сильна (тест + реплей на прод-зліпку) |
| Сирота, злита з канонічним рядком, — те саме пиво (`merged_at`) | `match_links.merged_at`, `beer_aliases` | вето в `lookupBeer` і веб-фолбеку до злиття; тести П3 | сильна (тест), але лише для назв з родиною з обох боків |
| Вето не відкидає справжніх лінків | — (властивість правила) | ручний перегляд 33 відкинутих лінків П2 | середня: одноразовий перегляд одного зліпка; нові назви не перевірені |

## Рев'ю спеки

| # | Перевірка | Рішення | Причина / що змінено |
|---|---|---|---|
| 1 | [6] `ensureOrphan` поверне сироту іншої родини з тим самим ключем, і enrich шукатиме за її текстом | виправлено | підтверджено в `src/storage/beers.ts` (пошук за `normalized_name`, лише фільтр цифр); вето додано в `ensureOrphan`, резолвлення за bid і `dedupeBreweryAliases` — правило «де фільтр цифр #636, там і вето»; рішення 3, таблиця точок, тести |
| 2 | [6] множина родин без пріоритету: `pastry` робить `Pastry Stout` сумісним з `Pastry Sour` | виправлено | пріоритет таблиці збережено: `pastry` не додає Sour поряд з IPA/Stout/Porter; рішення 4, предикат, тест |
| 3 | [6] не сказано, яку назву бере `lookupBeer` після ретраїв | виправлено | бік входу — початкова назва `identityName`; таблиця точок, тест ретраю |
