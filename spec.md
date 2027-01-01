# Warsaw Beer Crawler Bot — spec.md

> **Стандарт:** OpenSpec (spec-driven development).
> **Статус:** `LIVE` — реверс-інжиніринг з прод-кодової бази (v1.0, на Hetzner CX33 під systemd).
> **Призначення:** єдине джерело істини для фреймворку Superpowers. Усі майбутні
> зміни проходять цикл brainstorming → spec → plan → worktree і звіряються з цим документом.
> **Дата зведення:** 2026-06-02.
> **Похідні джерела:** `ARCHITECTURE.md`, `docs/USER-GUIDE.md`,
> `docs/superpowers/specs/2026-04-22-warsaw-beer-bot-design.md`, `src/**`.

> ⚠️ **Корекція стеку.** Постановка задачі згадувала Python — це неточність.
> Фактична реалізація — **Node.js + TypeScript**. Нижче описано реальний код.

---

## 1. Core Concept

### Що робить бот
Telegram-бот для пивних краулів у Варшаві. Він допомагає користувачу знайти
**цікаве непите пиво**, яке *прямо зараз* налите на кранах у місцевих пабах,
і побудувати **оптимальний пішохідний маршрут** через паби, де це пиво є.

### Яку проблему вирішує
Любитель крафту хоче пити **нове для себе** пиво, а не повторювати вже спробуване.
Інформація розкидана між двома непоєднаними джерелами:

- **ontap.pl/warszawa** — що зараз на крані (живий стан міста);
- **Untappd-профіль користувача** — що він уже пив (особиста історія).

Бот автоматично перетинає ці джерела, ранжує результат за рейтингом Untappd
і приземляє його в конкретний маршрут пішки.

### Ключове визначення
> **«Цікаве непите пиво»** = пиво, яке (а) є на крані прямо зараз
> (останній snapshot ontap.pl), (б) **відсутнє** в історії користувача
> (об'єднання `checkins` ∪ `untappd_had`), і (в) проходить активні фільтри
> стилю / мінімального рейтингу / ABV.

### Межі MVP (свідомо поза скоупом)
- Години роботи пабів (ontap.pl їх не віддає).
- Ціна / об'єм порції / прямий untappd-id з крана (відсутні в HTML).
- Жорсткі ліміти маршруту (макс. дистанція / макс. кількість пабів).

---

## 2. System Architecture

### 2.1 Технологічний стек

| Шар | Технологія | Призначення |
|-----|-----------|-------------|
| Runtime | **Node.js 24** (`engines >=24`; зміна major — окреме рішення, бо від неї залежить нативний runtime artifact, §5.9) | базова платформа |
| Мова | **TypeScript** (strict) | уся кодова база |
| Telegram | **Telegraf 4.x** | бот-фреймворк, long polling |
| База даних | **better-sqlite3** (SQLite, WAL) | увесь персистентний стан |
| Парсинг HTML | **cheerio** | ontap.pl + сторінки пива Untappd. `domutils` ставиться з архіву `deploy/vendor/` (версія 4 з шістьма функціями, яких бракує `cheerio`), доки `cheerio` не перейде на виправлений `domutils` сам (#1168) |
| Імпорт історії | **csv-parse**, **stream-json**, **yauzl** | streaming-парсинг CSV / JSON / ZIP |
| Fuzzy-матчинг | **fast-fuzzy** | зіставлення назв пива (token-set) |
| Планувальник | **node-cron** | періодичні джоби в процесі |
| HTTP-throttling | **p-queue** | єдина черга до зовнішніх джерел |
| Валідація конфігу | **zod** | парсинг і типізація `.env` |
| Логування | **pino** | структуровані JSON-логи |
| Тести | **Vitest** | unit + контрактні тести |

**Зовнішні API / джерела:**
- `ontap.pl/warszawa` та сабдомени `<slug>.ontap.pl` — HTML-скрейп (без API).
- `untappd.com/user/<username>/beers` — HTML-скрейп публічного профілю
  (опційно з session-cookie для більшого охоплення).
- Untappd file export (CSV / JSON / ZIP) — завантажується користувачем у `/import`.
- **OSRM** (`router.project-osrm.org` або self-host) — пішохідні дистанції.
- **Nominatim** (OSM) — геокодинг-fallback, коли ontap.pl не дав координат.

### 2.2 Структура директорій

```
src/
├── index.ts                # composition root: env → db → migrate → bot → cron → http → shutdown
├── shutdown.ts             # graceful teardown (cron → bot → http → db → exit)
│
├── config/
│   └── env.ts              # zod-валідація .env, читається ОДИН раз
│
├── release/
│   └── identity.ts         # release.json → releaseSha, читається ОДИН раз на старті (/health)
│
├── sources/                # збір даних (pure I/O, без бізнес-логіки)
│   ├── http.ts             # фабрика fetch-клієнта (UA, cookie, throttle)
│   ├── geocoder.ts         # адреса → координати (Nominatim fallback)
│   ├── ontap/
│   │   ├── index.ts        # парсер індексу /warszawa (список пабів)
│   │   ├── identity.ts     # очистка tap-ідентичності (spec/градус/броварня) — #306
│   │   └── pub.ts          # парсер сторінки паба (лише DOM)
│   └── untappd/
│       ├── export.ts       # streaming-парсер експорту (CSV/JSON/ZIP)
│       ├── scraper.ts      # свіжі чекіни з /user/<u>/beers
│       ├── search.ts       # BeerSearch інтерфейс + htmlSearch (relay-адаптер); раніше — єдиний скрейпер
│       ├── algolia.ts      # createAlgoliaSearch — пошук через Algolia JSON API (індекс beer)
│       ├── rating.ts       # untappdRating — межа глобального рейтингу Untappd: 0/N/A → NULL, 2 знаки (#616)
│       └── beer-page.ts    # URL сторінки пива (buildBeerPageUrl)
│
├── domain/                 # бізнес-логіка (чисті функції, без I/O)
│   ├── normalize.ts        # нормалізація назв (діакритика, стоп-слова, цифри; BREWERY_NOISE — мультимовні дескриптори пивоварень)
│   ├── matcher.ts          # ontap-пиво ↔ untappd-пиво (+ brewery aliases)
│   ├── filters.ts          # «нове для мене», ранжування, стиль/ABV
│   ├── router.ts           # set-cover ≥ N → локальна оптимізація → open-TSP
│   ├── lookup-backoff.ts   # експоненційний backoff для Untappd-lookup
│   ├── drink-boundary.ts   # спільна межа «напій, який шукаємо на Untappd» — не приватний ontap-гейт: ontap tap-exclusion + пост-пошуковий enrich-enforcer (#430)
│   └── untappd-lookup.ts   # координація enrich-lookup проти каталогу
│
├── storage/                # репозиторії SQLite (один модуль на таблицю)
│   ├── db.ts               # відкриття БД (WAL, FK on)
│   ├── schema.ts           # DDL + версіоновані міграції (v1..v8)
│   ├── beers.ts            # каталог пива (upsert, lookup-state)
│   ├── checkins.ts         # чекіни користувача (batched insert)
│   ├── pubs.ts             # паби (upsert, setPubCoords)
│   ├── snapshots.ts        # tap_snapshots + taps; tapsForSnapshotWithBeer
│   ├── match_links.ts      # ontap_ref → beers.id, confidence
│   ├── pub_distances.ts    # кеш OSRM-дистанцій (pub_id_a < pub_id_b)
│   ├── untappd_had.ts      # per-user trailing-25 «вже пив»; triedBeerIds
│   ├── user_profiles.ts    # telegram_id, untappd_username, language
│   └── user_filters.ts     # стилі, min_rating, ABV, default_route_n
│
├── bot/                    # Telegram-шар (Telegraf)
│   ├── index.ts            # createBot: deps middleware + i18n + bot.catch
│   ├── keyboards.ts        # інлайн-клавіатури (/filters, /lang)
│   ├── middleware/
│   │   └── i18n.ts         # ставить ctx.locale + ctx.t на кожен апдейт
│   └── commands/           # один файл на команду + чисті *-build/*-format
│       ├── start.ts  link.ts  import.ts
│       ├── newbeers.ts  newbeers-build.ts  newbeers-format.ts
│       ├── beers.ts  beers-build.ts
│       ├── pubs.ts  pubs-build.ts
│       ├── route.ts  route-format.ts
│       ├── filters.ts  lang.ts  refresh.ts  extension.ts
│
├── api/                    # вбудований read-only HTTP API (Hono)
│   ├── index.ts            # createApiApp (cors/health/auth/onError) + createApiServer
│   ├── types.ts            # ApiDeps, ApiEnv (Hono Variables)
│   ├── middleware/auth.ts  # Bearer → sha256 → api_tokens → c.set('telegramId')
│   └── routes/match.ts     # POST /match (скоуп по власнику токена)
│
├── data-agent/             # ОКРЕМИЙ процес і юніт wbb-data-agent: A2A-сервіс лише на читання, без LLM (розділ «Data-agent»)
│   ├── index.ts  start.ts  # вхід (dist/data-agent/index.js); збирає єдиний список skills, завершення з grace 5 с
│   ├── env.ts              # власна вузька схема оточення (не loadEnv бота)
│   ├── server.ts  auth.ts  # A2A (JSON-RPC + HTTP+JSON), Bearer за сталий час, файли зліпків
│   ├── skills/             # snapshot, search, adjudicate, closeout; закритий список причин відмови
│   ├── untappd-gate.ts     # єдиний вихід до пошуку Untappd: запобіжники, черга, пауза
│   ├── search-budget.ts    # денний бюджет gate-викликів за класами з резервом adjudicate
│   ├── snapshot*.ts        # зліпок конструктивно з allowlist таблиць і колонок
│   └── verdict-store.ts  task-store.ts  # файли вердиктів (0600, 7 днів); обмежене сховище задач
│
├── jobs/                   # фонові джоби (node-cron + startup)
│   ├── progress.ts         # спільний ProgressFn (throttled editMessageText)
│   ├── refresh-ontap.ts    # обхід ontap.pl → snapshots → match
│   ├── refresh-untappd.ts  # скрейп профілів → checkins/untappd_had
│   ├── hydrate-ratings.ts  # звірка рейтингів злінкованого пива через Algolia за bid (#616)
│   ├── enrich-orphans.ts   # lookup незматчених beers у Untappd
│   ├── untappd-enrich.ts   # ядро enrich-логіки
│   ├── dedupe-brewery-aliases.ts  # startup: злиття дублів каталогу
│   └── cleanup-polluted-ontap.ts  # startup: чистка «брудних» назв
│
└── i18n/                   # локалізація (uk / pl / en)
    ├── index.ts  types.ts  translator.ts
    ├── detect-locale.ts    # from.language_code → Locale (ru/be → en)
    ├── format.ts           # locale-aware fmtAbv / fmtKm
    └── locales/{uk,pl,en}.ts
```

### 2.3 Архітектурні принципи (інваріанти)
1. **I/O відокремлено від чистої логіки.** `sources/`, `storage/`, `bot/`
   роблять I/O; `domain/` — лише чисті функції, повністю unit-тестовані.
2. **Увесь стан — у SQLite.** In-memory кеш живе лише в межах одного запиту.
3. **`.env` читається один раз** у `config/env.ts` і передається як залежність
   (`AppDeps = { db, env, log }`). Жодних `process.env` глибше composition root.
4. **Composition root — `src/index.ts`.** Усі залежності збираються там і
   ін'єктуються вниз; модулі не створюють власних з'єднань.
5. **Handler — тонка обгортка.** Уся форматувальна / групувальна логіка винесена
   в чисті `*-build.ts` / `*-format.ts`, покриті тестами; команда лише склеює.
6. **Дані з джерел версіонуються snapshot'ами**, а не перезаписуються —
   `tap_snapshots` дають історію «що коли лилось».

---

## 3. Data Models

> SQLite, режим WAL, `FOREIGN KEYS = ON`. DDL і міграції — `src/storage/schema.ts`.
> Схема версіонується таблицею `schema_version`; міграції застосовуються
> по зростанню версії в одній транзакції кожна. Нижче — **фінальний стан**
> після міграцій **v1–v8**.

### 3.1 `beers` — каталог пива (Untappd-канон + ontap-сторона)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | локальний ідентифікатор |
| `untappd_id` | INTEGER | UNIQUE, nullable | реальний Untappd-id; `NULL` = orphan (ще не зматчено) |
| `name` | TEXT | NOT NULL | канонічна назва пива |
| `brewery` | TEXT | NOT NULL | пивоварня |
| `style` | TEXT | nullable | стиль |
| `abv` | REAL | nullable | міцність, %; заповнюється з Untappd (`refreshAllUntappd` парсить `.abv`, backfill через `COALESCE`; orphan-lookup — теж). Гідратор (#616) лише заповнює порожнє. Синк чекінів і `/import` на рядку, знайденому за bid, **лише заповнюють порожнє** й нічого не стирають; на резолвленій сироті Untappd-значення переважає (#617) |
| `rating_global` | REAL | nullable | публічний рейтинг Untappd. **Нуль не пишеться** (#616): Untappd не показує рейтинг пива з менш ніж 10 оцінками (Algolia `rating_score: 0`, сторінка «Global Rating (N/A)»), тож усі входи рейтингу **Untappd** (Algolia-пошук і `getObjects`, relay HTML-пошук, експорт `/import`, сторінка `/beers`) проходять через `untappdRating`, яка дає `NULL` і округлює до 2 знаків; наявні нулі перевела в `NULL` міграція 31. Виняток — `u_rating` з ontap: сирота отримує його з крана (`ensureOrphan`), лінкування зберігає його через `COALESCE`, доки гідратор не звірить рядок (нулів ontap не віддає — виміряно). Значення, записані до #616, можуть мати більше знаків, доки їх не переписав перший прохід гідратора. Синк чекінів і `/import` на рядку, знайденому за bid, лише заповнюють порожнє (#617). Гідратор `hydrateRatings` перезаписує рейтинг значенням Algolia (зокрема `NULL`); `refreshAllUntappd` на рядку, знайденому за bid, перезаписує його лише коли блок «Global Rating» на картці знайдено (число або «N/A») |
| `normalized_name` | TEXT | NOT NULL | для матчингу |
| `normalized_brewery` | TEXT | NOT NULL | для матчингу |
| `untappd_lookup_at` | TEXT | nullable (v5) | час останньої спроби lookup |
| `untappd_lookup_count` | INTEGER | NOT NULL DEFAULT 0 (v5) | лічильник спроб (backoff) |
| `rearm_count` | INTEGER | NOT NULL DEFAULT 0 (міграція 28) | скільки разів рядок явно ре-армили. **Монотонний і ніколи не обнуляється** — на відміну від двох полів вище, які `rearmLookup` якраз і скидає в нулі. Потрібен саме тому: рядок, щойно ре-армлений і ще не перепробуваний, уже має нулі, тож наступний ре-арм не змінює в БД нічого, і адюдикація (#576) не побачила б, що між пробою і застосуванням рядку дали новий шанс. Лічильник, а не таймстамп: два ре-арми в ту саму мілісекунду таймстамп не розрізнив би |
| `rating_refresh_at` | TEXT | nullable (v6) | бекоф гідратора (#616): час останньої відповіді Algolia, у якій цього bid не було (`null` на його позиції). Старі значення HTML-джоби скинуто міграцією 31 |
| `rating_refresh_count` | INTEGER | NOT NULL DEFAULT 0 (v6) | скільки разів поспіль Algolia не знала bid; розклад `lookup-backoff` (0/72/168/728 год), після вичерпання рядок не звіряється. Успішна звірка гідратором і штамп `refreshAllUntappd` скидають обидва поля |
| `rating_checked_at` | TEXT | nullable (міграція 31) | «рейтинг звірено з Untappd у момент T» (#616): ставить гідратор за записом Algolia і `refreshAllUntappd`, коли блок «Global Rating» знайдено. Без бекфілу |
| `web_tried_at` | TEXT | nullable (v19, перейменована у v20) | час останньої спроби web-фолбеку (#139); per-beer кулдаун 30 днів захищає квоту від дормантних orphan'ів |

Індекс: `idx_beers_norm (normalized_brewery, normalized_name)`.
**Інваріант:** реальний статус матчингу визначає `untappd_id IS NOT NULL`,
а **не** наявність match-link (див. §3.6).

### 3.2 `pubs` — паби з ontap.pl
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `slug` | TEXT | NOT NULL UNIQUE | сабдомен на ontap.pl (=`id_ontap`) |
| `name` | TEXT | NOT NULL | назва паба |
| `address` | TEXT | nullable | адреса |
| `lat` | REAL | nullable | широта |
| `lon` | REAL | nullable | довгота |
| `city` | TEXT | NOT NULL DEFAULT 'warszawa' (v14) | slug міста з `CITIES` (`src/domain/cities.ts`) |

Зміна `lat`/`lon` інвалідує кеш у `pub_distances`.

### 3.3 `tap_snapshots` — знімок стану кранів паба
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `pub_id` | INTEGER | NOT NULL → `pubs(id)` | |
| `snapshot_at` | TEXT | NOT NULL | час зняття (ISO) |

Індекс: `idx_snapshot_pub_time (pub_id, snapshot_at DESC)`.
«Поточні крани» = крани з останнього snapshot кожного паба.

**Retention:** `cleanupOldSnapshots` (startup + щодня 05:00) видаляє snapshot'и
старші за `SNAPSHOT_RETENTION_DAYS` (default 14), **окрім** останнього snapshot
кожного паба (`MAX(id)` по `pub_id`). `taps` чистяться каскадом
(§3.4 `ON DELETE CASCADE`). Лише `DELETE`, без `VACUUM` — файл БД виходить на
плато, а не зростає нескінченно (Litestream-friendly).

### 3.4 `taps` — окремий кран у межах snapshot
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `snapshot_id` | INTEGER | NOT NULL → `tap_snapshots(id)` **ON DELETE CASCADE** | |
| `tap_number` | INTEGER | nullable | номер крана (вкл. «N Pompa») |
| `beer_ref` | TEXT | NOT NULL | сира назва пива з ontap.pl |
| `brewery_ref` | TEXT | nullable | сира пивоварня |
| `abv` | REAL | nullable | |
| `ibu` | REAL | nullable | |
| `style` | TEXT | nullable | |
| `u_rating` | REAL | nullable | рейтинг на момент скрейпу (часто NULL) |

Індекс: `idx_taps_snapshot (snapshot_id)`.

### 3.5 `checkins` — історія користувача (масовий канал)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `checkin_id` | TEXT | NOT NULL | merge-ключ з Untappd |
| `telegram_id` | INTEGER | NOT NULL | власник |
| `account_key` | TEXT | NOT NULL DEFAULT '' (v41) | username у нижньому регістрі або порожній ключ імпорту |
| `beer_id` | INTEGER | → `beers(id)`, nullable | |
| `user_rating` | REAL | nullable | особиста оцінка |
| `checkin_at` | TEXT | NOT NULL | |
| `venue` | TEXT | nullable | |
| | | **UNIQUE(telegram_id, account_key, checkin_id)** | ідемпотентність імпорту |

Індекс: `idx_checkins_user_beer (telegram_id, account_key, beer_id)`.

З #611 історія ключована парою `(telegram_id, account_key)`. `account_key` —
username у нижньому регістрі; порожній ключ зберігає імпорти до першого `/link`.
Читається лише активний акаунт. Міграція 41 переносить старі рядки на поточні
username за явним підтвердженням оператора, що ці користувачі не міняли акаунти.
Запізнілі імпортні батчі та сторінки extension-синхронізації перевіряють
захоплену прив’язку в тій самій транзакції, що й запис. Складені персональні
відповіді `/beers`, `/status`, `/match` і MCP читаються з одного знімка БД.

### 3.6 `match_links` — ontap-пиво ↔ каталог
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `ontap_ref` | TEXT | NOT NULL | точний текст назви крана |
| `brewery_ref` | TEXT | NOT NULL DEFAULT `''` | точний текст броварні крана; `''`, коли в крана її немає. **Ключ лінку — `UNIQUE (ontap_ref, brewery_ref)`** (#632) |
| `untappd_beer_id` | INTEGER | → `beers(id)`, nullable | **локальний `beers.id`** (історична назва) |
| `confidence` | REAL | NOT NULL | 1.0 = exact/parser-choice, <1 = fuzzy score |
| `reviewed_by_user` | INTEGER | NOT NULL DEFAULT 0 | `1` = **курований пін** (ручний матч, який ingest ніколи не переобраховує) |
| `merged_at` | TEXT | nullable | штамп `mergeIntoCanonical`: посилання встановив **merge**, а не матчер (#366) |

**Ключ — пара броварні й назви крана (#632).** До v33 лінк ключувався самою назвою, і крани різних броварень з
однаковою назвою («Hefeweizen» Friedenfelser і Rittmayer) ділили один рядок: паб, де матчер влучав, переписував лінк
і стирав штамп злиття, паб, де промахувався, щоцикла створював і зливав сироту, а показ пабу брав пиво останнього паба
циклу. Ключ — точний текст без канонізації: з'єднання `taps` ↔ `match_links` іде в SQL (показ, #486), а `ontap_ref` і
до того розрізняв регістр. Та сама броварня з іншим написанням (`PINTA` / `PINTA Brewery`) — окремі пари; матчер
зводить їх до того самого пива.

> ⚠️ **Gotcha:** `untappd_beer_id` — це **локальний `beers.id`**, а не Untappd-id;
> він заповнений навіть для orphan-рядків. Реальний статус матчингу читати з
> `beers.untappd_id`, не з наявності match-link.

**Куровані піни (`reviewed_by_user = 1`).** Для пива, чия назва в магазині розходиться
з Untappd так, що жоден алгоритм не наведе місток (напр. магазинне `Urodzinowe`, яке в
Untappd — `Banany Na Rauszu 2026`), людина фіксує матч вручну. Ingest (`refresh-ontap`)
**ніколи не переобраховує** кран із пінованим лінком, а enrich-крон його не чіпає (пінований
рядок уже не orphan). Піни створюються/знімаються/переглядаються тулою `npm run pin-match`
(`--beer/--untappd` для піна, `--unpin --ref [--brewery]/--beer`, `--list`); ставить пін і skill
`decide` сервісу data-agent — за змердженим файлом рішення (розділ «Data-agent», «Рішення за мерджем»),
тим самим `pinMatch`. Два випадки на рівні даних:
якщо цільовий Untappd-bid уже належить канонічному рядку — лінк(и) orphan'а
**перенаправляються** на канонічний рядок і orphan видаляється (merge); якщо bid новий —
`untappd_id` виставляється на власному рядку orphan'а. Пін ключується на парі точного тексту броварні й
назви крана (`brewery_ref`, `ontap_ref`): якщо магазин згодом перевикористає **той самий** рядок для **іншого**
пива, пін треба зняти вручну — він не самокоригується.

**Пам'ять про merge (`merged_at`).** Коли enrich знаходить bid, який уже належить іншому
рядку, `mergeIntoCanonical` переспрямовує посилання на канонічний рядок і **штампує
`merged_at`**. Порядок пріоритетів в ingest (`refresh-ontap`), від найсильнішого:

1. пін (`reviewed_by_user = 1`) — кран не переобраховується взагалі;
2. влучання матчера — посилання перезаписується, `merged_at` скидається в NULL
   (це робить сам `upsertMatch`, тож матчер завжди головний);
3. промах матчера + `merged_at IS NOT NULL` + жива ціль із `beers.untappd_id` — посилання
   перевикористовується: ні нової сироти, ні inline-enrich (лічильник
   `ontap merged links reused`);
4. інакше — нова сирота + посилання + inline-enrich.

Штампуються **лише посилання з `confidence >= 1.0`** (exact/parser-choice): саме їхній текст крана
енрич і шукав. Fuzzy-сателіти (`<1.0`) merge переспрямовує, як і раніше, але **не** робить
довговічними — вони й далі стають сиротами і шукаються за власним текстом.

Без п.3 кожен інжест створював сироту заново, знову її збагачував і знову зливав: ~65 зайвих
запитів до Untappd на добу і повторні платні виклики web-fallback на той самий кран (#366).
Скасувати хибну пам'ять = `UPDATE match_links SET merged_at = NULL WHERE ontap_ref = … AND brewery_ref = …`;
інвентар і черга підтвердження — у #361.

### 3.6.1 `beer_aliases` — пам'ять злиття для карток крамниць (v32, #614)

| Колонка | Тип | Обмеження | Опис |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | |
| `beer_id` | INTEGER | NOT NULL → `beers(id)` ON DELETE CASCADE | рядок, який довів найновіший доказ для цієї картки (злиття чи лінк) |
| `brewery`, `name` | TEXT | NOT NULL | сирий текст картки крамниці (аудит) |
| `brewery_text`, `name_text` | TEXT | NOT NULL | `cardText(…)` (`src/domain/card-text.ts`): NFC, пробіли, регістр — і нічого більше |
| `abv_key` | TEXT | NOT NULL | `cardAbv(abv)`: ABV картки до сотих; `''`, коли ABV немає |
| `created_at` | TEXT | NOT NULL | час злиття |

`UNIQUE (brewery_text, name_text, abv_key)`, індекс `idx_beer_aliases_beer`.

**Навіщо.** Картка крамниці, чия назва не збігається з рядком каталогу, на кожному завантаженні сторінки
проходила петлю: `/match` null → `/enrich/candidates` створює сироту → пошук → bid уже має власника →
`mergeIntoCanonical` видаляє сироту — і нічого не пам'ятала (`merged_at` живе лише на `match_links`, #366).
Аліас запам'ятовує **усю картку**, яку перевірив пошук.

**Запис** — новий аліас створює `mergeIntoCanonical` (або доказовий ручний ремонт §3.6.2), у транзакції до `DELETE`; наявний переносять `ON CONFLICT`
злиття і `recordLookupSuccess`. Картка — вхід `applyLookupOutcome`: шлях bid —
картка з тіла запиту; шлях пошуку — текст картки й ABV, з яким ішов пошук (`row.abv`); крон — сама сирота.
Аліас пишеться, **лише коли злита сирота і є цією карткою** (той самий `cardText` броварні й назви), — крім
доказу опублікованим bid: він узятий лише з полів картки, тож написання сироти не важить; для порожнього тексту не
пишеться. `ON CONFLICT` переводить ключ на новий рядок. Зміна `untappd_id` рядка
(`recordLookupSuccess`, `pinMatch`, `upsertBeerByBid` для рядка без bid) видаляє його аліаси: вони доводили старий
bid. Лінк рядка самої картки новішим доказом (`recordLookupSuccess` з карткою: `/enrich/result`, крон) переносить
наявний аліас її ключа на цей рядок (на шляху bid — на будь-який рядок, на який ліг bid картки); синк чекінів, `/import` і пін аліас не переносять.

**Читання.** `/match` і MCP перевіряють аліас **перед** матчером (див. `POST /match`). Аліас відповідає
за свій точний ключ завжди: конфлікт доказів для тієї самої картки розв'язує запис, а не читання.
`/enrich/*` — див. `POST /enrich/candidates` / `POST /enrich/result`.

**Межа.** Аліас точний настільки, наскільки точна картка від адаптера: те, що адаптер обрізав до надсилання
(вінтаж після ABV, самотнє `IS` у Flasker), на сервері нерозрізненне — #637.

**Скасування хибного аліасу:**
`DELETE FROM beer_aliases WHERE brewery_text = '<…>' AND name_text = '<…>' AND abv_key = '<…>'` — картка один раз
знову пройде петлю; повторний той самий аліас означає дефект доказу (bid крамниці чи пошук).

### 3.6.2 `legacy_card_repairs` — аудит доказового ремонту старої картки (v34, #696)

Після виправлення адаптера стара версія розширення може й далі надсилати помилкову картку. Якщо оператор
довів, який саме Untappd-bid ця картка означала, він може злити її сироту з канонічним пивом і зберегти
точний старий ключ у `beer_aliases`. Кандидат пошуку сам по собі не доказ: потрібен зв'язок старої картки
з товаром, доказ ABV, яке надсилав старий клієнт, і пряме посилання товару на bid або документований
незалежний ланцюг доказів. Без цього рядок лишається невирішеним.

Ремонт — одна операторська дія над одним `beer_id` і його `issue_number`, із dry-run за замовчуванням.
Перед записом він знову перевіряє стан сироти, issue, поля картки, лукап-стан і точний ключ аліаса.
Чужий bid на тому самому ключі — конфлікт, а не привід перевести аліас через `ON CONFLICT`.
Новий канонічний рядок для відсутнього bid створюється без евристики всиновлення сироти за назвою.
Злиття посилань, перенесення `untappd_had`, старий аліас, видалення сироти та журнал рішення — одна
транзакція; помилка не залишає часткового ремонту. Повтор тієї самої вже завершеної дії — no-op лише
коли журнал і чинний аліас підтверджують той самий bid.

Ключ аліаса містить **ABV старої картки**, навіть якщо магазин помилився. Якщо це значення або вже записане
ABV канонічного пива відрізняється від гідрованого Untappd-ABV, запис вимагає явного
`--overwrite-abv`: канонічне `beers.abv` стає значенням Untappd, а старе лишається в ключі та аудиті.
За відсутності гідрованого ABV конфлікт не переписується. Без різниці флаг відхиляється як зайвий.

`legacy_card_repairs` — незмінний знімок рішення, не зовнішній ключ до рядка, який видаляється:
`orphan_beer_id` (UNIQUE), `issue_number`, сирі `card_brewery`/`card_name`/`card_abv`,
`failure_source_url`, `target_bid`, `canonical_beer_id`, `evidence_url`, `operator`, `reason`,
`overwrite_abv`, `prior_canonical_abv`, `final_canonical_abv`, `applied_at`. Обидва локальні ID —
історичні знімки: подальше видалення чи заміна канонічного рядка не стирає причину ремонту.
Звичайне автоматичне перенесення аліаса не змінює цей журнал. `enrich_failures.review_note` для цього
не годиться, бо його рядок видаляється після успішного злиття.

### 3.6.3 Неактивна стара сирота (#695)

Коли адаптер уже виправлено, але конкретну стару картку неможливо доказово пов'язати з
Untappd-bid, оператор може вивести **одну сироту й один точний ключ старої картки** з
автоматичної роботи. Це окремий стан, а не `retired_at` («фікс розв'язав») і не
`unrescued_at` («цей реплей не врятував»). `review_class` та `unrescued_at` не змінюються.
Порожній результат пошуку сам по собі не доводить, що ідентичність товару невідома.

`legacy_orphan_dispositions` зберігає історичний `beer_id`, `issue_number`, сирі
brewery/name/ABV старої картки, точний ключ `cardText`/`cardAbv`, `source_url`,
причину, URL доказів, оператора й час рішення. ABV картки (або його доведену
відсутність) оператор встановлює з історичного джерела; поточне `beers.abv` не є
доказом того, що надіслав старий клієнт. Активний запис унікальний для `beer_id` і
точного ключа картки. Рішення лишається в аудиті після видалення сироти; активний
запис може закрити **лише явна операторська дія** з новою причиною, доказом,
оператором і часом. Повторна неактивація створює новий історичний епізод.
Автоматичний lookup, скидання review, закриття issue, оновлення ABV чи поява bid
ніколи не відкривають його. Операторська команда працює по одному `beer_id`, має
dry-run за замовчуванням, перед записом транзакційно перевіряє живу сироту,
issue/картку, відсутність конфліктного аліаса та іншого активного рішення; stale
або суперечливий стан відхиляє без часткового запису.

Поки рішення активне, `beer_id` відсутній в обох фонових enrich-пулах, relay-черзі,
лічильниках активних черг, web fallback, щоденному тріажі та issue-close rearm.
`/match` (і MCP) не дають матчу для його **точного** ключа й не повертають
неактивний рядок навіть зі старого знімка каталогу. `/enrich/candidates` відповідає `eligible: false`,
а прямий `/enrich/result` — наявним `not_found`, навіть із bid від старого клієнта;
обидва перевіряють ключ до створення/оновлення сироти. Автоматичне повторне
використання за нормалізованою назвою та всиновлення сироти за bid оминають
неактивний рядок. Lookup, який почався до операторського рішення, повторно
перевіряє стан під блокуванням запису й не змінює рядок; ручні pin/repair
вимагають попереднього явного reopen. Інший, правильно розпарсений ключ іде звичайним шляхом;
відмінний ABV — відмінний ключ, а глобальної заборони назви немає. Якщо новий
клієнт надсилає той самий точний ключ, сервер не може розрізнити версії й
блокує його до ручного відкриття. Ручне відкриття саме по собі не скидає backoff
і не стверджує bid.

### 3.7 `untappd_had` — per-user trailing-25 «вже пив» (v4)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `telegram_id` | INTEGER | NOT NULL | |
| `account_key` | TEXT | NOT NULL DEFAULT '' (v41) | акаунт власника |
| `beer_id` | INTEGER | NOT NULL → `beers(id)` **ON DELETE CASCADE** | |
| `last_seen_at` | TEXT | NOT NULL | |
| `user_rating` | REAL | nullable; 0–5 (v40) | особиста оцінка зі сторінки пив профілю; не оцінка конкретного чекіну |
| | | **PK (telegram_id, account_key, beer_id)** | |

Індекс: `idx_untappd_had_telegram (telegram_id, account_key)`.
Заповнюється скрейпером (`markHad`); рядок пива шукається за bid зі сторінки `/beers`, а не за нормалізованою назвою — інакше позначка «пив» лягала б на вінтаж-близнюка (#617). Об'єднання з `checkins` дає повний
«drunk-set» — див. §5.2.

**Особисті оцінки (#612).** Скрейп зберігає `Their Rating` для власника профілю
та точного bid у `untappd_had.user_rating`. Приймається лише повне десяткове число
в діапазоні 0–5; особистий **0 валідний**, на відміну від глобального рейтингу.
Відсутній, N/A чи некоректний рейтинг не стирає вже збережене значення. Нові
значення не створюють чекінів, не змінюють лічильники чи покриття синхронізації.
`last_seen_at` — час спостереження скрейпера, не час випивання чи зміни оцінки.

Спільний читач `latestRatingsByBeer` (Telegram `/beers`, API `/match`, MCP)
спочатку бере останню наявну (`IS NOT NULL`, включно з 0) оцінку з `checkins`;
лише за її відсутності — оцінку з `untappd_had`. Особистий 0 не пропускається.
Час скрейпу не використовується, щоб перекрити оцінку чекіну. Exact-гейти
API/MCP не змінюються. При зміні прив'язаного username (без урахування регістру)
оцінки попереднього акаунта зберігаються окремо й не беруть участі в активних відповідях (#611); відповідь скрейпу для вже
зміненого профілю ігнорується, навіть після зміни туди й назад: setter атомарно
збільшує `untappd_link_revision`, яку скрейпер порівнює перед записом. Перевірка
і записи йдуть в одній immediate-транзакції, захищеній від іншого DB-з'єднання.
Зміна лише регістру не змінює revision. Повернення до попереднього username відновлює його історію; зміна username не видаляє її.
Ручний ремонт старої картки (§3.6.2) переносить оцінку разом із had-рядком;
при конфлікті канонічна оцінка має пріоритет, NULL доповнюється перенесеною.

### 3.8 `user_profiles` — профіль користувача
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `telegram_id` | INTEGER | PK | ключ ідентичності |
| `untappd_username` | TEXT | nullable | прив'язаний профіль |
| `legacy_sync_revision` | INTEGER | nullable (v41) | ревізія початкової прив'язки для сумісності старого sync-клієнта; без revision допускається лише початкова прив’язка |
| `created_at` | TEXT | NOT NULL DEFAULT CURRENT_TIMESTAMP | |
| `language` | TEXT | nullable (v3) | `uk`/`pl`/`en`; авто-детект, override через `/lang` |
| `city` | TEXT | nullable (v14) | обране місто; `NULL` або невідомий slug → `OUTSIDE_CITY` (`'outside-pl'`, #399) |
| `announce_opt_out` | INTEGER | NOT NULL DEFAULT 0 (v26) | `1` — користувач відмовився від анонсів нових версій розширення (#379); шле лише власникам токена |

### 3.9 `user_filters` — фільтри користувача
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `telegram_id` | INTEGER | PK → `user_profiles(telegram_id)` **ON DELETE CASCADE** | |
| `styles` | TEXT | nullable | список стилів (серіалізований) |
| `min_rating` | REAL | nullable | мінімальний Untappd-рейтинг |
| `abv_min` | REAL | nullable | мінімальний ABV (відкриті ABV-пороги в /filters) |
| `abv_max` | REAL | nullable | максимальний ABV (відкриті ABV-пороги в /filters) |
| `default_route_n` | INTEGER | nullable | дефолт для `/route` |

### 3.10 `pub_distances` — кеш пішохідних дистанцій (v2)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `pub_id_a` | INTEGER | NOT NULL → `pubs(id)` CASCADE | |
| `pub_id_b` | INTEGER | NOT NULL → `pubs(id)` CASCADE | |
| `meters` | REAL | NOT NULL | дистанція |
| `source` | TEXT | NOT NULL CHECK IN (`osrm`,`haversine`) | джерело значення |
| `updated_at` | TEXT | NOT NULL DEFAULT CURRENT_TIMESTAMP | |
| | | **PK (pub_id_a, pub_id_b)**, **CHECK (pub_id_a < pub_id_b)** | канонічний порядок пари |

### 3.11 `api_tokens` — токени браузерного розширення (v8)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `token_hash` | TEXT | NOT NULL PRIMARY KEY | sha256-хеш сирого токена (hex) |
| `telegram_id` | INTEGER | NOT NULL → `user_profiles(telegram_id)` **ON DELETE CASCADE** | власник токена |
| `created_at` | TEXT | NOT NULL DEFAULT CURRENT_TIMESTAMP | час видачі |

Індекс: `idx_api_tokens_telegram (telegram_id)`.
**1:1 ротація:** при виклику `/extension` старий токен видаляється (`DELETE WHERE telegram_id`),
вставляється новий — усе в одній транзакції (`rotateToken`). Сирий токен ніколи не
зберігається — лише sha256-хеш.
Для `/match` авторизація **опційна** — див. §4 (анонімний global-only match без токена).

### 3.12 `extension_releases` — релізи браузерного розширення (v9)
> ⚠️ **RETIRED (#267, 2026-08-08).** Канал off-store дистрибуції прибрано; таблиця
> лишається в схемі разом з історичними рядками, але код у неї більше не пише й не читає.

| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `version` | TEXT | NOT NULL PRIMARY KEY | semver релізу (напр. `0.2.0`) |
| `sha256` | TEXT | NOT NULL | hex-дайджест zip (пишеться збіркою) |
| `notes` | TEXT | NOT NULL | тіло секції CHANGELOG (пишеться збіркою) |
| `file_id` | TEXT | nullable | Telegram `file_id` для перешилання; NULL поки адмін не завантажить |
| `published_at` | TEXT | NOT NULL DEFAULT CURRENT_TIMESTAMP | час запису рядка |
| `attached_by` | INTEGER | nullable | telegram_id адміна, що прикріпив `file_id` |

**Хто що писав (історично, до #267):** `version`/`sha256`/`notes` — релізна збірка;
`file_id`/`attached_by` — бот, коли адмін надсилав zip і його sha256 збігався з
останнім рядком. «Остання» версія — за semver (числове порівняння, не лексичне).

### 3.13 `enrich_failures` — лог провалів енричу (v10)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `beer_id` | INTEGER | PK → `beers(id)` **ON DELETE CASCADE** | один рядок на пиво |
| `brewery` | TEXT | NOT NULL | сирий вхід (як прийшов) |
| `name` | TEXT | NOT NULL | сирий вхід |
| `search_url` | TEXT | NOT NULL | людиночитний debug-URL, побудований `buildSearchUrl` (перша brewery-частина) — зручно відкрити для ручної перевірки; **реальний запит йде через Algolia API**, а не цю HTML-сторінку |
| `outcome` | TEXT | NOT NULL CHECK IN (`not_found`,`blocked`) | результат провалу. `blocked` — окреме правило (#425, див. нижче): він ніколи не перезаписує вже наявний рядок |
| `candidates_count` | INTEGER | NOT NULL | скільки кандидатів повернув пошук (0 = зашумлений запит) |
| `candidates_summary` | TEXT | NOT NULL | топ-3 `"<brewery> — <name>"`, `;`-joined (порожньо для blocked) |
| `fail_count` | INTEGER | NOT NULL DEFAULT 1 | скільки разів провалився (++ на upsert) |
| `last_at` | TEXT | NOT NULL | час останнього провалу (ISO) |
| `source_url` | TEXT | NOT NULL DEFAULT '' | URL сторінки магазину, з якої прийшла ця пара brewery/name; заповнюється лише client-relay (`/enrich/result` з `pageUrl`); серверний крон пише `''` (URL невідомий) |
| `review_class` | TEXT | nullable, два CHECK (міграція 24): `IN (parser_bug, matcher_bug, not_on_untappd, unidentifiable, not_a_beer)` **і** `review_class IS NULL OR outcome = 'not_found'` | клас тріажу; `NULL` = ще не розмічено. Значення — гілки «ні» одного дерева рішень (див. нижче) |
| `review_note` | TEXT | nullable | довільна нотатка тріажу (агент або адмін) |
| `reviewed_at` | TEXT | nullable | час розмітки (ISO); виставляється ендпоінтом `POST /admin/enrich-failures/review` |
| `issue_number` | INTEGER | nullable (міграція 23) | GitHub-issue, до якої тріаж прив'язав цей рядок. **Авторитетне** джерело зв'язку: суфікс `→ #N` у `review_note` пишеться далі, але лише для людського ока. Читає звіт про насичення (#431) через `countRowsForIssue(db, issue, sinceIso)`, який рахує рядки, дописані **після** створення issue |
| `unlocked_at` | TEXT | nullable (міграція 25) | час, коли рядок отримав **безкоштовний ретрай** за власним чинним позитивним proof, незалежно від стану issue. Не «розблоковано назавжди», а «ставка в польоті»: вердикт при цьому **зберігається**, бо ми його не спростували, а перевіряємо. Скидається в `NULL`, щойно ставка закривається — успіхом (рядок зникає) або новим провалом (вердикт знімається) |
| `retired_at` | TEXT | nullable (міграція 18) | термінальний стан для класифікованого провалу, чия причина вже усунена (відповідний фікс задеплоєно). Виставляється ops-тулою `retire-resolved-orphans`. Рядок **зберігає** початковий `review_class` (для аудиту); `review_note` доповнюється причиною |
| `unrescued_at` | TEXT | nullable (міграція 27) | негативний реплей (#558): цей фікс не рятує рядок. Пулів не змінює; не дозволяє закрити issue і не дає `unlock-fixed-orphans` ані зняти замок, ані зробити rearm (#697). Останній негативний вимір: пробу не зупиняє (#1087). Знімається разом із `unrescued_issue` явним `rearmLookup`, застосованим позитивним вердиктом і зміною `issue_number` (`setEnrichFailureReview`, `decide`) |
| `unrescued_issue` | INTEGER | nullable (міграція 27) | issue, чий реплей довів `unrescued_at` — машиночитана причина окремо від `review_note`, щоб її можна було запитати, а не парсити текст |
| `decision_id` | TEXT | nullable (міграція 54) | id змердженого рішення `release` (§ про `decide`), яким власник відпустив рядок: «ні» чи «відкласти». Пише лише `decide`. Поки не порожня, `recordEnrichFailure` не чіпає `review_class`/`review_note`/`reviewed_at`, тож рядок не вертається в тріаж. Очищають її новий вердикт (`setEnrichFailureReview`), перемап і `release` з `to: "retry"` |
| `rescued_issue`/`rescued_at`/`rescued_bid` | INTEGER/TEXT/INTEGER | nullable (міграція 36) | застосований позитивний реплей для конкретного issue, час застосування і знайдений bid. Без бекфілу; сам факт закриття issue чи старий `retired_at` не створює доказу |
| `rescued_brewery`/`rescued_name`/`rescued_abv` | TEXT/TEXT/REAL | nullable (міграція 36) | точний вхід пошуку на момент позитивного реплею; `rescued_abv = NULL` є доказовою відсутністю ABV, не пропущеним полем |
| `rescued_lookup_count`/`rescued_lookup_at`/`rescued_rearm_count`/`rescued_probed_at` | INTEGER/TEXT/INTEGER/TEXT | nullable (міграція 36) | знімок lookup/rearm і час проби. Closeout і unlock приймають його тільки при збігу з поточними полями |
| `real_failure_count`/`rescued_real_failure_count` | INTEGER/INTEGER | 0 за замовчуванням / nullable (міграція 37) | покоління лише реальних результатів `not_found` і його знімок при позитивному реплеї. Мережеве `blocked` не збільшує покоління. Apply звіряє ці поля, щоб старий файл не поставив доказ після нового реального провалу; після застосування новий реальний провал окремо очищує маркер |

**Словник тріажу (#377, міграція 24).** Класи — це гілки «ні» одного впорядкованого дерева, тож набір повний і взаємовиключний за побудовою. Тріаж іде по ньому згори й зупиняється на першому «ні»:

| # | питання | «ні» ⇒ клас | доказ | чий фікс | виключає з пулів | зворотний |
|---|---|---|---|---|---|---|
| 1 | Це взагалі позиція пива? | `not_a_beer` | сам товар (мерч, скло, вино/коктейль/їжа, бандли/мультипаки/подарункові набори — набір не є пивом, навіть якщо кожна пляшка в ньому пиво) | фільтр інжесту | **так — єдиний клас, що виключає** | ні, і це правильно |
| 2 | Наш рядок вірний сторінці крамниці? | `parser_bug` | сторінка крамниці проти наших полів | наш адаптер | ні | так |
| 3 | Чи можна сказати, ЯКЕ це пиво? | `unidentifiable` | кілька кандидатів без підстави обрати; або жодного, і лістинг вказує на вигадане пиво / неіснуючу броварню / гарбл | ніхто сьогодні | ні | так, за побудовою |
| 4 | Воно є на Untappd? | `not_on_untappd` | проба, що **відпрацювала** й повернула порожньо | ніхто | ні | так — Untappd росте |
| 5 | усе вище «так», а ми не знайшли | `matcher_bug` | кандидати поруч, alias-геп | матчер/аліаси/нормалізація | ні | так |

Рядок 1 навмисно **не** перелічує cider/kvass/mead/kombucha як не-пиво: це eligible-родини, які Untappd каталогізує і які наш матчер резолвить щодня. Єдине джерело цього переліку — `ELIGIBLE_TOKENS` у `src/domain/drink-boundary.ts` (`cydr`, `cider`, `kwas chlebowy`, `kvass`, `квас`, `mead`, `melomel`, `kombucha`); тріаж-промт не тримає власної копії, а читає той самий масив через `eligibleFamiliesForPrompt()`. Доказ, що це не косметика: власний каталог тримає **1339** зматчених рядків зі стилем Cider/Mead/Kvass і **10** — зі стилем Kombucha (`Hard Kombucha / Jun`, `Non-Alcoholic - Kombucha`).

Поза деревом: рядок, на якому дерево **не можна запустити** (`outcome != 'not_found'` — Untappd не відповів, доказів не існує), не отримує класу взагалі. Це тримається табличним `CHECK`, тобто діє й на сирий SQL, а не лише на застосунок.

Два правила, які випливають із таблиці і які легко порушити:
- **`unidentifiable` — твердження про нашу здатність розрізняти СЬОГОДНІ**, а не про світ: «кілька кандидатів, не вибрати» усувається тай-брейком (#409), «вигадана броварня» — новим аліасом (#347/#327). Тому сам клас **не** виключає рядок із пулів: інакше наявний авто-розпечатувач (`recordEnrichFailure` скидає клас, коли `candidates_count` перетинає межу `0 ↔ >0`) не може спрацювати ніколи — печатка тримає рядок подалі від лукапу, який її ж і зняв би. Окреме доказове операторське рішення #695 (§3.6.3) є винятком, не новим значенням класу. Складність фіксу ніколи не є входом класифікації: «я знаю, що це Guinness, але наші правила його не дістають» — це `matcher_bug`.
- **`not_a_beer` — actionable**: іде в GitHub, бо має власника фіксу (футболка не мала потрапити в `beers`). Він звільнений від гейту фальсифікованої причини (#358) — його твердження про товар, а не про запит, тож вимагати `proposed_query` означало б змушувати модель вигадати його. Від scope-гейту (#408) він **не** звільнений.

Єдиний write-site вердикту — `setEnrichFailureReview`; через нього йдуть і LLM-джоба, і `POST /admin/enrich-failures/review`. Він повертає `written | no_row | refused_unaskable | refused_unproved_absence`, і `not_on_untappd` вимагає явного доказу відсутності (`absenceProvedBy(probe)`), що за замовчуванням хибний — тож адмінський роут відсутність ствердити не може взагалі (`422`).

**Замок за фіксом (`#421`).** Розклад backoff — це ставка на те, що відповідь змінює **час**. Для `not_on_untappd` вона істинна (каталог Untappd росте), для дієвих класів — хибна: поки баг не пофікшено, відповідь завтра така сама, як сьогодні. Тому:

- рядок із класом `matcher_bug`/`parser_bug`, ненульовим `issue_number` і порожнім `unlocked_at` **не потрапляє в жоден enrich-пул** (клауза `lockedRowPredicate` у `listLookupCandidates` і `listRelayLookupCandidates`). Усі три умови обов'язкові: вердикт без issue не може бути розімкнений нічим, тож замок на ньому був би вічною печаткою;
- джоба `unlock-fixed-orphans` (щогодинний тік) має дві незалежні частини; збій однієї не зупиняє другої. **Розмикання — щотіку й лише з БД** (**такт 1**, `rearmLookup` + `unlocked_at`): кожен замкнений рядок із чинним позитивним `rescued_*` доказом для свого issue та незмінними входом/lookup/rearm-станом. Чи відкрите issue, не важить: доведений рядок не чекає сусідів. `unrescued_at`, відсутній або застарілий proof залишають рядок під замком без зміни backoff; активне рішення #695 теж ніколи не розмикається. **Звіт `withheld` — раз на варшавську добу** (`job_state`): замкнені рядки, чиє issue вийшло з набору відкритих за лейблом `orphan-triage`; він нічого не розмикає, збій GitHub лишає добу відкритою. Утримані ID/issue зберігаються в `job_state` і показуються в щоденному статусі;
- **такт 2** настає в `recordEnrichFailure`: провал ретраю на рядку з `unlocked_at` знімає `review_class`/`review_note`/`reviewed_at` і сам `unlocked_at`, повертаючи рядок у чергу тріажу. `issue_number` **зберігається** — це слід того, який саме фікс перевірили й не покрив. Через порядок із гейтом `blocked` (див. вище) збій Untappd ставку не закриває: він до цього стейтмента не доходить;
- GitHub сам не доводить, що фікс приїхав (`closedByPullRequestsReferences` порожній, `stateReason` відображає натиснуту кнопку). Тому закриття або ручне зняття мітки не є доказом і без чинного позитивного реплею не купує жодного лукапу;
- замок **не діє** на `/enrich/candidates`: той пошук іде сесією користувача, а не нашою квотою. Рекурентний хвіст backoff діє там і там;
- `not_on_untappd` не має термінального стану: після вичерпання розкладу останній крок (728 год) **повторюється**, бо клас за побудовою зворотний. `unidentifiable` і legacy-рядки без issue лишаються з термінальним розкладом — у них нема ні власника фікса, ні зовнішнього каталогу, на який чекати.

**Адюдикація (#558, #576, #697).** Дозвіл на повторну спробу дає лише застосований позитивний реплей конкретного рядка; закриття issue нічого не розмикає. Проба й застосування розведені, щоб жоден маркер не з'явився, поки канарка не пройшла **до і після всього прогону**. Проба не пише БД; apply звіряє живий стан транзакційно й не торкається мережі:

- **Проба** — `npm run adjudicate -- --issue <n>` перевіряє канарку до й після, читає нематчені/неретайрені рядки issue та пише файл вердиктів у `/tmp`. Кожен має brewery/name і lookup count/time/rearm count; `rescued` додатково має matched bid, ABV входу (`null` допустимий) та `real_failure_count`. Провал канарки або відкритий circuit breaker не дає застосовного файлу. Проба пробує кожен рядок issue незалежно від маркера `unrescued` і записує у вердикт побачений маркер (`unrescued_at`, `unrescued_issue`); `already_marked` вона більше не видає (#1087). У файл пишеться `code_revision` — ревізія деплою, але лише з розгорнутої копії (дерево без `.git`); з git-чекауту — `null`, бо `dist/REVISION` там називає останню збірку, а не вихідний код.
- **Застосування** — `npm run adjudicate -- --apply <файл>` суворо розбирає файл (старий `rescued` без bid/ABV/`real_failure_count` відхиляється), звіряє кожен позитивний і негативний вердикт із поточними issue, brewery/name, ABV для позитивного, lookup count/time і `rearm_count`, а позитивний — також із поточним `real_failure_count`, і обидва — з маркером `unrescued`, який бачила проба (відсутні в старому файлі поля означають `null`); потім в одній транзакції пише `rescued_*` або `unrescued_*`. Маркер замінюється лише тоді, коли поточний дорівнює побаченому (інакше `lookup_moved`): `rescued` знімає його й пише доказ; `unrescued` ставить маркер, замінює чужий і оновлює час свого, але лише коли його проба строго новіша за пробу позитивного доказу, який несе рядок (інакше `lookup_moved`: старіший файл не анулює новіший доказ); `rescued` зі старішою пробою, ніж у наявного доказу, теж дає `lookup_moved` (#1087). Зрушений рядок отримує явну причину `skipped`; Файл, у якому є хоч один `rescued`, відхиляється цілком (код 1, без запису), якщо його `code_revision` порожній або не дорівнює ревізії розгорнутої копії, з якої запущено `--apply`. `--force` обходить лише чотиригодинне вікове вікно файлу, не перевірки стану, ревізії чи заборону часу проби в майбутньому. Позитивний proof інвалідується новим реальним провалом, зміною issue/класу або розбіжністю поточного знімка; активне рішення #695 також забороняє unlock.

Рядок за рядком — інструмент свідомо не має гуртового шляху `WHERE issue_number = …`. `unrescued_at`/`unrescued_issue` знімаються (`clearUnrescued`) будь-яким явним `rearmLookup`, застосованим позитивним вердиктом і перетріажем в інше issue: маркер не печатка, а твердження «на сьогодні задарма не купиш», яке нова проба спростовує. Свідомо без наслідків для каталогу — не пише лінк на матч, не рухає бекоф на `not_found` — щоб одна помилка в інструменті адюдикації не псувала БД так, як зробила б помилка в кроні.

**Закриття issue (#697).** `npm run close-orphan-issue -- --issue <n>` читає GitHub issue та всі живі рядки, що її називають, без ліміту; показує `rescued` з чинним proof або з безкоштовним ретраєм у польоті (розімкнений за proof цього issue, ще не шуканий, без новішого `unrescued` і зміненого входу), `inactive` з активним рішенням #695 для тієї самої issue й точного ключа або `blocked`. Історичні ремонти #696 показуються з `legacy_card_repairs`, але не виправдовують живого рядка. `retired_at`, `unrescued_at`, inconclusive, неузгоджений matched-рядок і відсутність proof — блокери. Лише явний `--close` повторює перевірку перед GitHub PATCH і звіряє стан після нього. GitHub UI може обійти команду, але закриття нічого не розмикає. Не існує спільної транзакції SQLite/GitHub, тому нові рядки між preflight і PATCH можуть лишити issue закритою; постперевірка повідомляє про це, а unlock утримує їх під замком.

«Сироти» також 🟡 `фабрика за 7 днів без результату: …`, коли проти знімка рівно 7 днів тому не поменшало ні відкритих сирітських issue, ні сиріт на кранах; менше сиріт за меншої кількості пабів зі свіжими знімками зменшенням не вважається. Бракує знімка чи числа або обидва нинішні числа — 0: правило мовчить.

Аудит у щоденному звіті: лічильники замка зберігаються в щоденному знімку, а у звіт потрапляють як причини 🟡 підсистеми «Сироти» — розімкнені без негативного маркера, ріст спростованих retire, утримані після закриття (ID рядків і issues, які втратили відкритий issue, але не мають чинного proof — сигнал оператору, що ручне закриття не завершило closeout); `під замком` — у трендах.

Поля щоденного знімка без власного правила (етап 1: лише в `status_snapshots`, у звіт не друкуються; правило `M = 0` заплановане на етап 2). Колишній рядок «Печатки» (#377): `N unidentifiable (M переспостережено)` — `M` рахує рядки, у яких `beers.untappd_lookup_at > enrich_failures.reviewed_at`, тобто чи крон реально до них доходить; **`M = 0` означає, що механізм досяжності мертвий**, а високе `M` при незмінному `N` — що він крутиться намарно (порахувати *зняті* печатки неможливо: авто-розпечатувач занулює і `review_class`, і `reviewed_at`). Далі `P not_a_beer (+Q/7д)` — борг фільтра інжесту, і `R спростованих retire` — рядки з `retired_at`, чиє пиво досі orphan, тобто твердження «фікс це вирішив», спростоване самим існуванням рядка.

**Retirement (`retired_at`).** Класифіковані рядки провалів залишаються в БД назавжди (видаляються лише на `matched` або при резолвленні сироти за bid, #617), тож уже вирішені кластери (вино/спирт тепер фільтруються, brewery=name #238 тощо) продовжують виглядати «активними» й роздувати лічильник orphan'ів. `retire-resolved-orphans` (npm-скрипт, dry-run за замовчуванням, `--apply`) переводить **доказово вирішені** рядки в `retired_at`. Вибір — лише верифікований, ніколи за віком чи класом: **авто-шлях** бере класифікованих orphan'ів, яких поточний `isOntapNonBeerTap` тепер відкидає (доказ вирішення); **escape-hatch `--ids <csv> --reason "<text>"`** — явно задані оператором `beer_id` (для фіксів, яких предикат не ловить — напр. `VINO KARPATIA` italian-`vino`, або parse-split кластери після шипу фіксу). Retired-рядки виключені з обох enrich-пулів (`listLookupCandidates` і `listRelayLookupCandidates`, поряд із `not_a_beer`) та з лічильника `orphansPending` у щоденному знімку звіту.

**Хто що пише:** `applyLookupOutcome` (спільний для серверного крона і client-relay)
upsert'ить рядок на `not_found`/`blocked` і **видаляє** його на `matched`; резолвлення сироти
за bid (`upsertBeerByBid` — синк чекінів, `/import`, `refreshAllUntappd`, #617) теж видаляє її рядок,
бо `listUntriagedFailures`/`listLockedRows` не фільтрують `untappd_id IS NULL`. Один рядок на
пиво (upsert по `beer_id`), розмір обмежений поточним набором orphan'ів. Untappd-пошук
відтворюваний без кукі; `search_url` — людиночитний debug-URL (HTML-сторінка Untappd-пошуку), реальний запит — Algolia API, але обидва дають ті ж кандидати. `source_url` (URL
сторінки магазину) дозволяє відкрити першоджерело і перевірити, чи parser-баг
(адаптер прочитав назву/пивоварню криво) чи matcher-баг; заповнюється лише
client-relay (`/enrich/result`), серверний крон пише `''`. Запит:
`SELECT … FROM enrich_failures WHERE review_class IS NULL ORDER BY last_at DESC` — «0 кандидатів» = зашумлений запит;
«N, але not_found» = brewery-gate / name-fuzzy відсік (видно по `candidates_summary`).
**Важливо:** повторний провал того самого пива (`recordEnrichFailure`) скидає
`review_class`/`review_note`/`reviewed_at` до `NULL` **лише коли `candidates_count`
перетинає межу `0 ↔ >0`** (результат пошуку суттєво змінився — варто перетріажити); за
незмінного боку класифікація зберігається і рядок НЕ повертається в тріаж (щоб прибрати
щоденний шум повторних однакових провалів). Виняток — рядок із `decision_id`: відповідь власника лукап не
скидає ніколи.

**Пост-пошуковий enforcer (`classifyOrphanAsNonBeer`, #430).** Крім ingest-фільтра (таблиця вище) межа «напій, який шукаємо на Untappd» перевіряється й ДРУГИЙ раз — уже після невдалого пошуку. `classifyOrphanAsNonBeer` (`src/domain/drink-boundary.ts`) викликається з гілки `not_found` у `applyLookupOutcome` (`src/domain/lookup-outcome.ts`), тобто ПІСЛЯ провального Untappd-пошуку, і тому діє однаково і на серверний enrich-крон, і на client-relay `/enrich/result` — обидва йдуть через `applyLookupOutcome`. Три необхідні умови, усі разом: (1) `candidates_count = 0`; (2) жодна eligible-родина (`ELIGIBLE_TOKENS`, див. вище) не згадана ніде в brewery/name/style — підрядком; (3) не-пивний токен (`NON_BEER_NAME_TOKENS`) знайдений на межі слова, а не підрядком. Наразі модуль живе в **shadow-режимі** (`SHADOW_ONLY = true`): при спрацюванні він лише пише в лог `drink-boundary: would classify as not_a_beer` і нічого не записує в `enrich_failures`. Увімкнення (`SHADOW_ONLY = false`) — окрема свідома зміна, після тижня звірки shadow-логу з власними вердиктами LLM-тріажу. Список `NON_BEER_NAME_TOKENS` навмисно короткий: кожен токен, що лишився, перевірений на межі слова проти всіх 31224 зматчених пив каталогу і не влучає в жодне з них як ціле слово (детальніше — коментар над константою в `drink-boundary.ts`, і design-документ #430).

**`blocked` ніколи не понижує вже наявний рядок (#425).** Спроба, що закінчилась
`outcome='blocked'`, нічого не дізналась про саме пиво — це факт про нас (кинутий IP,
відкритий circuit breaker), а не про Untappd-присутність цього пива. Тому `recordEnrichFailure`
дозволяє їй **створити** рядок для пива, в якого його ще немає (щоб провал не загубився
безслідно), але для пива, яке вже має рядок, лише інкрементує `fail_count`/`last_at` — `outcome`,
діагностика (`candidates_count`/`candidates_summary`) і тріажний вердикт останньої реальної
спроби лишаються недоторканими. Це тримає вікно блокування від двох речей одразу: (1) від
витіснення нетріажених рядків із черги тріажу — `listUntriagedFailures` виключає `blocked`, тож
якби блок перезаписував `outcome`, рядок на мить зникав би з черги без жодної нової інформації;
і (2) від порушення `CHECK` міграції 24 (`review_class IS NULL OR outcome = 'not_found'`) —
понижуючий `UPDATE` міг би лишити ненульовий `review_class` на рядку з `outcome='blocked'`.

**Провал одного пива не зупиняє прогін (#425).** `enrichOrphans` обгортає виклик
`enrichOneOrphan` для кожного кандидата в `try/catch`: виняток зі сховища чи з web-fallback
логується, рахується в `errors` результату джоби, і цикл переходить до наступного кандидата
замість того, щоб обірвати весь прогін (~20 мережевих і БД-операцій) на першому-ліпшому. Такий
виняток **свідомо не** репортується в Untappd circuit breaker: `breaker.onResult(true, …)`
означає «Untappd нас заблокував», а локальний збій сховища чи fallback — це не доказ про
Untappd; пропустити його туди означало б дозволити локальному багу відкрити circuit і спинити
весь енрич на вікно backoff.

Покроковий дебаг-ранбук: `docs/debug-orphan-matching.md`.

### 3.14 `checkin_sync_state` — прогрес-лічильник extension-синхронізації чекінів (v13)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `telegram_id` | INTEGER | частина PK → `user_profiles(telegram_id)` **ON DELETE CASCADE** | власник |
| `account_key` | TEXT | NOT NULL DEFAULT '', частина PK (v41) | акаунт власника |
| `deepest_max_id` | TEXT | nullable | **з #587 більше не колонка-джерело курсора** — API-поле того самого імені тепер похідне, `MIN(from_id)` з `checkin_coverage` (§3.15); колонка лишається в схемі не record-of-truth |
| `complete` | INTEGER | NOT NULL DEFAULT 0 | **застаріле з #587: більше не пишеться.** Дно стрічки недоказове (порожня сторінка й мертва сесія за вмістом нерозрізненні — див. §3.15), тому жодне місце більше не стверджує факт про нього. Колонка лишається (дропати нема сенсу — нею ніхто не користується, `/status` перестав її показувати ще в #190), завжди `0` для рядків, створених після #587 |
| `updated_at` | TEXT | NOT NULL DEFAULT CURRENT_TIMESTAMP | час останньої активності extension-синхронізації, UTC; не доказ завершення |
| `profile_total` | INTEGER | nullable | останній відомий загальний лік чекінів у профілі Untappd (парситься з кожної сторінки extension-синхронізації; *latest non-null wins*). `/status` показує його як історичне спостереження, а stop-логіка `POST /checkins/sync` (§4) порівнює із `serverCount` разом із покриттям. NULL для користувачів, що не користуються розширенням (import-only / link-only). |

Per-user стан для **extension check-in sync** (див. §4, `POST /checkins/sync`): браузерне
розширення гортає стрічку чекінів користувача newest→older і релеїть сторінки на сервер.
До #587 ця таблиця сама була джерелом курсора (`deepest_max_id` як мінімум із двох
не-суцільних обходів) — це стверджувало покриття, якого ніхто не встановлював, і саме так
41 чекін користувача лишився недосяжним в дірі всередині історії, яку жоден з обходів більше
не бачив. Тепер єдине, що тут насправді пишеться — `profile_total`; курсор і факт покриття
живуть у `checkin_coverage` (§3.15).

### 3.15 `checkin_coverage` — доведені діапазони чекінів (v29, #587)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `telegram_id` | INTEGER | NOT NULL → `user_profiles(telegram_id)` **ON DELETE CASCADE** | власник |
| `account_key` | TEXT | NOT NULL DEFAULT '', частина PK (v41) | акаунт власника |
| `from_id` | INTEGER | NOT NULL, разом з `telegram_id` та `account_key` — PK | найстаріший доведено покритий `checkin_id` діапазону (включно) |
| `to_id` | INTEGER | NOT NULL | найновіший доведено покритий `checkin_id` діапазону (включно) |

Інваріант: діапазони однієї пари користувач/акаунт **не перетинаються і не дотикаються** (усе, що
дотикається — зокрема впритул, `to_id + 1 = from_id` сусіднього — зливається в один рядок
під час запису). Зазвичай один рядок на користувача; кілька — рівно стільки, скільки в нього
незакритих дір.

Діапазон доводить **сама сторінка фіду**, і нічого більше: фрагмент, запитаний із курсором
`M`, повертає все, що лежить нижче `M`, до свого найстарішого елемента — отже сторінка
доводить рівно `[найстарший_на_сторінці, M]`, незалежно від того, з якого прогону вона
прийшла і чи той прогін обірвався. Це замінює скалярний `deepest_max_id`-мінімум із двох
не-суцільних обходів (§3.14), який міг мовчки ствердити покриття діри, яку жоден обхід
насправді не бачив.

**Міграція 29 не сидує нічого (рев'ю PR #592, P1).** Перша версія писала `[MIN, MAX]` для
кожного, у кого `COUNT(*) >= profile_total` — але рівність лічильників не доводить
суцільність: користувач, що тримає застарілий рядок (чекін, видалений на Untappd, лишився в
нас), може задовольнити лічильник, поки ІНШИЙ id усередині того самого діапазону насправді
відсутній. Сид тоді ствердив би покриття рівно тієї діри, яку застарілий рядок маскував, —
той самий дефект, проти якого ця гілка, лише в новій таблиці. Доказу суцільності для
історичних рядків нема, тож міграція створює порожню таблицю: перший живий обхід кожного
користувача проходить його історію сам і саме цим заодно знаходить будь-яку діру, яку сид
замаскував би.

### 3.16 `api_usage` — денний облік запитів розширення і MCP (v17, MCP-колонки v30)
| Поле | Тип | Обмеження | Опис |
|------|-----|-----------|------|
| `date` | TEXT | PRIMARY KEY | варшавська дата `YYYY-MM-DD` |
| `anon_requests` | INTEGER | NOT NULL DEFAULT 0 | `/match` без токена (анонім) за добу |
| `authed_requests` | INTEGER | NOT NULL DEFAULT 0 | `/match` з валідним токеном за добу |
| `beers` | INTEGER | NOT NULL DEFAULT 0 | сума `beers[]` у запитах за добу |
| `install_requests` | INTEGER | NOT NULL DEFAULT 0 | v52. `/match` з токеном установки (`wbi_…`, §3.16.1) за добу; ні в `anon_requests`, ні в `authed_requests` не потрапляє |
| `mcp_requests` | INTEGER | NOT NULL DEFAULT 0 | виклики тули `match_beers` через `/mcp` за добу |
| `mcp_beers` | INTEGER | NOT NULL DEFAULT 0 | сума `beers[]` у MCP-викликах за добу |

Інкрементується best-effort у `POST /match` і в хендлері тули `match_beers`
(`POST /mcp`); помилка запису не валить відповідь. Один рядок на добу (обмежене
зростання, без cleanup).

`anon_requests`/`authed_requests`/`beers` лишаються трафіком **розширення** — MCP до
них не торкається навмисно. Спільний лічильник зберіг би заяву про розширення, тихо
змінивши те, що вона рахує (розширення ПЛЮС агентів), і виявити підміну не було б
звідки: число просто виросло б. Для MCP-каналу `authed` не має сенсу взагалі — у
`/mcp` анонімного шляху немає, — тож у `mcp_*` він не згортається.

### 3.16.1 `extension_installs` — установки розширення без Telegram (v52, #923)
| Поле | Тип | Правило |
|---|---|---|
| `install_id` | TEXT | PK, `randomUUID()` |
| `token_hash` | TEXT NOT NULL UNIQUE | SHA-256 сирого токена `wbi_…`; сирий токен сервер не зберігає |
| `created_at` | TEXT NOT NULL | ISO UTC реєстрації |
| `last_seen_date` | TEXT NOT NULL | варшавська дата останнього запиту; пишеться лише при зміні дати чи версії |
| `ext_version` | TEXT NULL | версія розширення з реєстрації або запиту |
| `telegram_id` | INTEGER NULL | FK → `user_profiles` `ON DELETE SET NULL`; зарезервовано для прив'язки (#926), ядро не пише |

Видалення установки каскадом прибирає її `install_usage_daily`; `match_misses` не належать
установці й лишаються. Установку, не бачену 180 днів (`last_seen_date`), видаляє щоденний
статус; облік установок і `install_registrations_daily` зберігаються 90 днів.

### 3.16.2 `install_usage_daily` — облік установки за добу й крамницею (v52)
PK `(date, install_id, shop)`; `install_id` FK з CASCADE; індекс `idx_install_usage_install`.
Лічильники `match_requests`, `match_beers`, `match_misses`, `enrich_results`, `enrich_links`,
`enrich_rejected` (INTEGER NOT NULL DEFAULT 0); `shop` — хост крамниці від клієнта, `''` якщо не
передано. Колонки `enrich_*` створено наперед — ядро їх не пише. Запис best-effort із
`busy_timeout = 0`, як `api_usage`.

### 3.16.3 `install_registrations_daily` — стеля реєстрацій (v52)
`date` (варшавська, PK), `registrations`, `rejected`. Стеля — 2000 реєстрацій за добу; перевірка
й вставка — одна `IMMEDIATE`-транзакція. Лічильник **ніколи не зменшується**: видалення установки
не повертає місця, тож цикл «реєстрація → видалення» стелю не обходить.

### 3.16.4 `match_misses` — журнал промахів `/match` (v52)
PK `(normalized_brewery, normalized_name)` — нормалізатори матчера, тож переписана інакше картка
лягає в той самий рядок. Сирі `brewery`, `name`, `shop` — з першої появи; `abv` — перше відоме
значення (`COALESCE`). `first_seen_at`/`last_seen_at` — ISO UTC; `seen_days` зростає на 1, лише
коли приходить **новіша** варшавська дата; `last_seen_*` назад не відкочуються, тож запізнілий
запис не рахує день двічі. Зберігання — 90 днів за `last_seen_date`. Пишеться для запитів із будь-яким токеном (не для
аноніма); окрема таблиця, не сироти: промах — це «не знайшли», а не провал енричу.

### 3.17 `bug_report_drafts` — чернетки скарг (v38)
| Поле | Тип | Правило |
|---|---|---|
| `telegram_id` | INTEGER | PK; одна чернетка на людину |
| `step` | TEXT NOT NULL | `source`, `category`, `text`, `media` або `confirm` |
| `source`, `category`, `text` | TEXT NULL | Уже обрані відповіді |
| `media_json` | TEXT NOT NULL DEFAULT `'[]'` | Масив Telegram file ID, типу, розміру й розширення; до 3 файлів |
| `updated_at` | TEXT NOT NULL | ISO UTC; після 30 хв без дій чернетка прострочена |

### 3.18 `bug_reports` — подані скарги (v38, v39)
| Поле | Тип | Правило |
|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT; публічний маркер `R-{id}` |
| `telegram_id`, `chat_id` | INTEGER NOT NULL | Автор і чат для відповіді; в GitHub не публікуються |
| `status_message_id` | INTEGER NULL | Повідомлення «аналізую», яке редагується після вердикту |
| `locale` | TEXT NOT NULL | Мова відповіді |
| `city` | TEXT NULL | Місто профілю на час подання |
| `source`, `category`, `text` | TEXT NOT NULL | Джерело `bot`/`extension`, одна з категорій §4, дослівний опис у приватній БД |
| `status` | TEXT NOT NULL DEFAULT `'queued'` | `queued`, `publishing`, `done`, `failed`, `needs_review`; CHECK |
| `attempts` | INTEGER NOT NULL DEFAULT 0 | Кількість невдалих спроб до GitHub-запису |
| `last_error` | TEXT NULL | Останній збій для діагностики |
| `candidates_truncated`, `deferred_notified` | INTEGER NOT NULL DEFAULT 0 | Ознака обрізаного списку кандидатів і вже надісланого повідомлення про відкладення |
| `verdict` | TEXT NULL | `new`, `duplicate_open`, `duplicate_closed`, `not_a_bug`; CHECK |
| `issue_number` | INTEGER NULL | Номер пов'язаного issue, якщо є |
| `jev_json` | TEXT NULL | v39. Сира відповідь Jev останньої спроби: `{"model","probabilities"}` з ключами `i<номер>` і `none`; пишеться до виклику судді, для аудиту вердикту |
| `related_json` | TEXT NULL | v39. JSON-масив номерів споріднених issue від судді після валідації; `NULL` для `not_a_bug` і необроблених |
| `created_at`, `processed_at` | TEXT / TEXT NULL | ISO UTC; перше рахує ліміт користувача, друге — глобальну стелю й звіт |

Індекси: `(telegram_id, created_at)`, `status`, `processed_at`. Перехід у
`publishing` пишеться перед GitHub-записом; знайдений після рестарту такий рядок
стає `needs_review` без автоматичного повтору публікації.

### 3.19 `bug_report_media` — приватні вкладення (v38)
| Поле | Тип | Правило |
|---|---|---|
| `report_id`, `idx` | INTEGER NOT NULL | Спільний PK; `report_id` FK → `bug_reports.id` з CASCADE |
| `kind` | TEXT NOT NULL | `photo` або `video`; CHECK |
| `path` | TEXT NOT NULL | Шлях до файлу лише на сервері |
| `bytes` | INTEGER NOT NULL | 0 означає невдале завантаження |
| `pruned_at` | TEXT NULL | ISO UTC після видалення файлу |

### 3.20 `bug_report_bans` — заборона скарг (v38)
| Поле | Тип | Правило |
|---|---|---|
| `telegram_id` | INTEGER | PK; скарги цієї людини вимкнено |
| `banned_at` | TEXT NOT NULL | ISO UTC час заборони |

### 3.20.1 `handler_failures` — збої обробників (v47, #836)
| Поле | Тип | Правило |
|---|---|---|
| `id` | INTEGER | PRIMARY KEY (без AUTOINCREMENT) |
| `at` | TEXT NOT NULL | ISO UTC мить збою |
| `source` | TEXT NOT NULL | що впало: `/команда`, `callback`, `text` або тип оновлення |
| `error` | TEXT NOT NULL | перші 200 символів помилки |

Індекс по `at`; рядки старші за 90 днів прибирає щоденний статус.

### 3.21 `schema_version` — версія міграцій
Єдине поле `version INTEGER PRIMARY KEY`; по рядку на застосовану міграцію.

### 3.22 Зв'язки (ER, текстом)
```
user_profiles 1───* checkins        (telegram_id)
user_profiles 1───1 user_filters    (telegram_id, CASCADE)
user_profiles 1───* checkin_sync_state (telegram_id, account_key, CASCADE)
user_profiles 1───* checkin_coverage (telegram_id, CASCADE)
user_profiles 1───* untappd_had     (telegram_id)
user_profiles 1───* api_tokens      (telegram_id, CASCADE; ротація тримає 1 активний)
user_profiles 1───* extension_installs (telegram_id, SET NULL; v52)
extension_installs 1───* install_usage_daily (install_id, CASCADE)
bug_reports   1───* bug_report_media  (report_id, CASCADE)
beers         1───* checkins         (beer_id)
beers         1───* untappd_had      (beer_id, CASCADE)
beers         1───* match_links      (untappd_beer_id = LOCAL beers.id)
beers         1───1 enrich_failures   (beer_id, CASCADE; один рядок на пиво, що провалило енрич)
pubs          1───* tap_snapshots    (pub_id)
tap_snapshots 1───* taps             (snapshot_id, CASCADE)
pubs          *───* pubs             via pub_distances (a<b)
```

### 3.23 Історія міграцій
| v | Зміст |
|---|-------|
| 1 | базова схема: beers, pubs, tap_snapshots, taps, checkins, match_links, user_profiles, user_filters |
| 2 | `pub_distances` (кеш OSRM) |
| 3 | `user_profiles.language` (i18n) |
| 4 | `untappd_had` (two-source drunk model) |
| 5 | `beers.untappd_lookup_at` + `untappd_lookup_count` (lookup backoff) |
| 6 | `beers.rating_refresh_at` + `rating_refresh_count` (rating refresh) |
| 7 | reset lookup-backoff для orphan'ів (`untappd_id IS NULL`) — переенрич |
| 8 | `api_tokens` (токен-авторизація браузерного розширення) |
| 9 | `extension_releases` (дистрибуція бета-версій розширення) |
| 10 | `enrich_failures` (лог провалів енричу для дебагу матчингу) |
| 11 | `enrich_failures.source_url` (URL сторінки магазину для дебагу orphan'ів) |
| 12 | `enrich_failures.review_class`/`review_note`/`reviewed_at` (тріаж провалів) |
| 13 | `checkin_sync_state` (resume-курсор extension check-in sync) |
| 14 | `pubs.city` (NOT NULL DEFAULT 'warszawa'), `user_profiles.city` (nullable), `idx_pubs_city`; багатомісто (#146) |
| 15 | `job_state(key, value)` — дрібний крос-рестарт стан джоб (`daily_status_last_sent`, `untappd_circuit_open_until`, `untappd_profile_http_open_until`) |
| 16 | `checkin_sync_state.profile_total` (INTEGER) — лік чекінів профілю Untappd для `/status` |
| 17 | `api_usage` (денний облік запитів розширення) |
| 18 | `enrich_failures.retired_at` (термінальний стан вирішених провалів; ops-тула `retire-resolved-orphans`) |
| 19 | `beers.google_tried_at` + `google_quota(day, count)` — фолбек на 0 кандидатів (#139): per-beer кулдаун + денний cap |
| 20 | перейменування під нейтрального провайдера: `google_quota` → `web_search_quota`, `beers.google_tried_at` → `beers.web_tried_at` (свап Google CSE → Brave Search) |
| 21 | `match_links.merged_at` — штамп посилання, встановленого merge-ом; ingest перевикористовує його замість створення сироти (#366) |
| 22 | `beers.untappd_id_source` (`search`/`bid`/`curated`/`checkin`) — провенанс лінка + бекфіл наявних пінів у `curated` (#384, див. §нижче) |
| 23 | `enrich_failures.issue_number` — зв'язок рядка з issue, який доти жив лише текстовим суфіксом `→ #N` у `review_note` (незапитуваним, і вже зіпсованим нотатками про перемаршрутизацію). Бекфіл із суфікса; спершу читався гейтом насичення (#408), з #431 — звітом про насичення |
| 24 | Словник тріажу (#377): перебудова `enrich_failures` — SQLite не змінює `CHECK` на місці. Новий клас `not_a_beer`, `wontfix` → `unidentifiable`, плюс `CHECK (review_class IS NULL OR outcome = 'not_found')`, щоб вердикт на рядку, який ми не змогли навіть запитати, був неможливий і для сирого SQL. Бекфіл під час копіювання (інакше новий `CHECK` відкинув би legacy-рядки): 29 перелічених `beer_id` (мерч/вино/бандли, прочитані поштучно) → `not_a_beer` зі збереженим вердиктом; решта `wontfix` → `NULL` із занулінням `reviewed_at`/`issue_number` і збереженою нотою для аудиту — вердикти, винесені за визначеннями, які ця ж міграція скасовує, не переносяться вперед, а перетріажуються |
| 25 | `enrich_failures.unlocked_at` (#421) — «безкоштовний ретрай у польоті». Проста `ALTER TABLE ADD COLUMN` без перебудови; має йти **після** міграції 24, бо та перебудовує таблицю за фіксованим списком колонок і тихо викинула б нову |
| 26 | `user_profiles.announce_opt_out` (#379) — відмова від анонсів релізів розширення. Проста `ALTER TABLE ADD COLUMN` із `DEFAULT 0`: наявні власники токена анонси отримують, а спосіб відмовитись їм повідомляє саме повідомлення |
| 27 | `enrich_failures.unrescued_at`/`unrescued_issue` (#558) — негативний результат реплею: цей фікс рядок не рятує. Це не термінальний стан і не дозвіл закривати issue. Окремі колонки від `retired_at`; пулів не змінює, рядок лишається зі своїм бекофом. Після #697 безкоштовний ретрай потребує окремого позитивного proof |
| 28 | `beers.rearm_count` (#576) — монотонний лічильник, що робить сам ФАКТ ре-арму спостережуваним незалежно від того, що він обнулив |
| 29 | `checkin_coverage` — покриття чекінів діапазонами (#587). Без сиду (рев'ю PR #592): `COUNT(*) >= profile_total` не доводить суцільність історії, тож таблиця створюється порожньою — кожен користувач проходить свою історію першим живим обходом |
| 30 | `api_usage.mcp_requests`/`mcp_beers` — окремий облік MCP-каналу. Прості `ALTER TABLE ADD COLUMN` без перебудови (у таблиці нема жодного `CHECK`). Окремі колонки, а не спільні з наявними: §3.16 оголошує наявні лічильники трафіком розширення, і звіт друкує з них рядок саме про розширення |
| 31 | `beers.rating_checked_at` (#616) + скидання `rating_refresh_at/count` (їх зміст став «Algolia не знає bid») + `rating_global = 0 → NULL` (правило «0 = менш ніж 10 оцінок»). Dry-run на байтовій копії прод-БД: нулів 327 → 0, додатні рейтинги й їхня сума незмінні |
| 32 | `beer_aliases` (#614) — пам'ять злиття для карток крамниць; ключ `(brewery_text, name_text, abv_key)` = точна картка, яку надсилає розширення (§3.6.1). Без бекфілу: таблиця заповнюється першим злиттям |
| 33 | `match_links` перебудовано з ключем `UNIQUE (ontap_ref, brewery_ref)` (#632). Наявні лінки розкладено за броварнями зі збережених знімків: одна броварня — пара; пін лишається, лише якщо назва є в знімку всередині вікна збереження (останній знімок − 13 днів — на день менше `SNAPSHOT_RETENTION_DAYS`, бо `cleanup-old-snapshots` ріже за час власного запуску, а не за час останнього знімка), штамп — лише якщо `merged_at` у цьому вікні (поза ним `cleanup-old-snapshots` лишає тільки останній знімок паба, і свідок злиття міг зникнути); кілька броварень — копія на пару без піна й штампа, з confidence не вище 0.99, щоб пізніше злиття її сироти лише переспрямувало лінк, а не штампувало (`mergeIntoCanonical` штампує лише `WHERE confidence >= 1.0`); жодної — видалення: ні показ, ні #486 такий лінк не читають. Dry-run справжнім кодом на байтовій копії прод-БД: 5411 → 1685 лінків, 7 пінів, 20 штампів; показ 1692 кранів і множина «на крані» (932) без змін |
| 34 | `legacy_card_repairs` (#696) — сталий журнал доказового ремонту старих карток; без бекфілу, один запис на видалену сироту (§3.6.2) |
| 35 | `legacy_orphan_dispositions` (#695) — історія операторських рішень про неактивні старі сироти; без бекфілу, часткові унікальні індекси на активний `beer_id` і точний ключ картки (§3.6.3) |
| 36 | `enrich_failures.rescued_*` (#697) — позитивний per-row proof із bid, входом і lookup-знімком; без бекфілу. Тригер інвалідує його при зміні issue/класу; новий реальний провал інвалідує при upsert. Закриття issue саме не створює proof |
| 37 | `enrich_failures.real_failure_count`/`rescued_real_failure_count` (#697) — окреме покоління реальних провалів, без бекфілу; мережевий `blocked` не змінює його. Новий позитивний replay звіряє покоління при apply навіть на БД, яка раніше вже записала v36 |
| 38 | `bug_report_drafts`, `bug_reports`, `bug_report_media`, `bug_report_bans` — діалог, черга, приватні вкладення і бан скарг на помилки; без бекфілу |
| 40 | `untappd_had.user_rating` (#612) — nullable особиста оцінка профілю (0–5), резервна до оцінки чекіну; без бекфілу. `user_profiles.untappd_link_revision` починається з 0 й збільшується при зміні акаунта, щоб відкинути стару відповідь скрейпу навіть після зміни туди й назад |
| 41 | `account_key` у чотирьох таблицях історії, складені ключі та `legacy_sync_revision`; старі дані збережено за поточним акаунтом, лічильник AUTOINCREMENT чекінів збережено |
| 42 | Фестивальний режим WFP: `fests`, `fest_sessions`, `fest_venues`, `fest_menu`, `fest_stands`, `fest_teams`, `fest_team_members`, `fest_target_overrides`, `venue_checkins`, `fest_coverage`, `fest_alerts_sent`, `fest_queue`, `fest_print_jobs`; сид WFP22 (три сесії в UTC, три локації, поріг 3.80, шаблони стилів). Ідемпотентна (`IF NOT EXISTS` / `OR IGNORE`), як v38. Target, «на крані» і «випито» не зберігаються — обчислюються |
| 43 | Станція друку WFP: `fest_print_stations` (SHA-256 токена станції, команда, термін). Ідемпотентна |
| 44 | Значення ока `mcp_venue` у `venue_checkins.first_eye` і `fest_coverage.eye`. SQLite не змінює `CHECK`, тож обидві таблиці перебудовуються з копіюванням усіх рядків та індексів; без переписування даних. Можна прогнати повторно |
| 45 | `status_snapshots` (date PK, version, metrics_json, colours_json, created_at) — щоденний знімок метрик і кольорів світлофора; без бекфілу, ідемпотентна |
| 46 | Оновлення канонічного `feed_path` фест-локації WFP22 (venue `11142155`) у `fest_venues` (#809); ідемпотентна |
| 47 | `handler_failures` (id, at, source, error) + індекс по `at` — журнал збоїв обробників (#836); без бекфілу, ідемпотентна |
| 48 | `fests.target_min_abv` (REAL, NULL — правила нема) — Target за міцністю |
| 49 | `fests.target_name_patterns` (JSON-масив, `'[]'`, CHECK) — Target за назвою |
| 50 | `fest_glass_removed` (team_id, glass_no, queue_id, removed_at) — номери й `id` рядків скасованих келихів; ідемпотентна |
| 51 | `fest_presence` (team_id, telegram_id, kind `start`/`end`, at) — явні початок і кінець дня учасника; `fest_glass_marks` (queue_id → `fest_queue` каскадом, telegram_id, marked_at) — власні відмітки `☑️`; ідемпотентна |
| 52 | `extension_installs`, `install_usage_daily`, `install_registrations_daily`, `match_misses` (§3.16.1–3.16.4) і `api_usage.install_requests` — токен установки без Telegram і журнал промахів (#923). Expand-only: нові таблиці й колонка з `DEFAULT`; без бекфілу, ідемпотентна |
| 53 | `agent_runs` (id, agent `claude`/`agy` CHECK, started_at) + індекс по `started_at` — відмітки старту прогонів агентів (скіл data-agent `run-start`, годинник сервісу); рядки старші за 90 днів прибирає щоденний статус. Expand-only, ідемпотентна |
| 54 | `enrich_failures.decision_id` — рішення `release`, що діє на рядок. Nullable, без бекфілу, expand-only: попередній реліз її не читає |
| 55 | `orphan_exits` (id, beer_id, issue_number, exited_at) + індекс по `exited_at` і тригер `orphan_exit` (`AFTER DELETE ON enrich_failures`, рядок з issue) — рядки, що вийшли з issue; старші за 90 днів прибирає щоденний статус; `job_state` `orphan_exits_since` — мить початку обліку, вікно, що почалося раніше, у звіті «нема даних». Перебудова `enrich_failures` мусить відтворити тригер. Expand-only, ідемпотентна |

**Сумісність для відкату лише коду (дизайн `2026-10-11-wbb-image-deployment-design.md` §6).** Попередній реліз мусить працювати на БД, яку лишив новий: після його міграцій, стартових перетворень і записів. Тому зміни схеми двокрокові: **expand** (нова таблиця, колонка nullable чи з `DEFAULT`, індекс) — у будь-якому релізі; **contract** (`DROP`, `RENAME`, перебудова таблиці, `UPDATE`/`DELETE` наявних рядків) — лише коли реліз, що перестав користуватися старою формою, став settled; перейменування = додати → писати в обидва → прибрати, щонайменше два релізи. Зміна формату чи сенсу даних, які код пише (нове значення enum, новий JSON), — теж contract, навіть без SQL: PR несе цільовий тест сумісності або мітку `rollback:unsafe`. PR з міткою `migration:contract` чи `rollback:unsafe` мусить мати `[deploy:hold]` і мітку `deploy:hold`. Лінтер `scripts/migrations/contract-lint.ts` (другий крок workflow `deploy-hold`) читає SQL міграцій, новіших за базу PR, і вимагає цих міток на contract-ключових словах поза коментарями й літералами: `DROP`, `RENAME`, `UPDATE`, `DELETE`, `REPLACE INTO`, `INSERT OR REPLACE`, `CREATE UNIQUE INDEX` (перебудову таблиці ловлять її `DROP`/`RENAME`; `INSERT … SELECT` сам по собі — сид нової таблиці, не contract). FK-дії `ON DELETE`/`ON UPDATE` і подія тригера (`AFTER DELETE ON …`, `BEFORE UPDATE OF … ON …`) не рахуються; те, що виконує тіло тригера, — рахується. Він — сигнал для рев'ю, не доказ сумісності: зміни даних у TypeScript він не бачить.

---

## 4. User Flows / Commands

> Усі user-facing рядки йдуть через `ctx.t(...)` (i18n: uk/pl/en).
> Мова визначається з `from.language_code` (ru/be → en) і persist'иться у
> `user_profiles.language`; `/lang` дозволяє override.
> Усі команди наразі stateless (без Telegraf scenes).

### `/start` та `/help` — реєстрація + довідник команд
`/start` створює профіль (ключ — `telegram_id`; ідемпотентно) і друкує довідку.
`/help` друкує **той самий** текст — і теж викликає `ensureProfile` (щоб знати
активне місто користувача перед фільтрацією списку), тож більше не є
side-effect-free. Джерело тексту — `buildHelpText` з `src/bot/commands/catalog.ts`:
`COMMAND_CATALOG` (єдиний впорядкований список усіх команд, кожен запис може
нести прапор `cityScoped: true`) + i18n-описи `cmd.*` / `help.intro`. Для
користувача без активного польського міста (`isKnownCity(getUserCity(...))` =
`false`) `buildHelpText` приховує city-scoped команди (`/newbeers`, `/route`,
`/pubs`, `/beers`, `/refresh`) і додає рядок-підказку `help.city_hint` (#399).
Локалізовано (uk/pl/en).

Нативне меню Telegram («/») заповнюється на старті через
`registerCommandMenu` (`src/bot/register-command-menu.ts`): `setMyCommands` для
`uk`/`pl`/`en` + дефолтний англійський scope, з того ж каталогу (`buildCommandMenu`).
Збій `setMyCommands` лише логується (`warn`), старт не падає. На відміну від
`/help`, це меню реєструється глобально per-locale, а не per-user, тож воно
**не фільтрується** — завжди перелічує всі команди, навіть city-scoped, для
будь-якого користувача (#399).

### `/link <username>` — прив'язка Untappd
Приймає bare-username, `untappd.com/user/<u>`, з/без `www`. Валідація у
`parseLinkArgs`. Профіль **має бути публічним** (бот ходить без cookie за
замовчуванням) — інакше скрейпер бачить 0 чекінів. Зберігає
`user_profiles.untappd_username`.

З #611 зміна акаунта атомарно перемикає активний `account_key` і збільшує
ревізію прив’язки. Чекіни, оцінки, покриття та лічильники попереднього акаунта
зберігаються; новий акаунт починає з порожньої історії, повернення до відомого
відновлює його дані. Той самий username без урахування регістру не змінює ревізію.
Перший `/link` відносить імпортовані до прив’язки чекіни до названого акаунта,
але не стверджує покриття фіду. Колізії зберігають наявні непорожні факти
іменованого чекіну, заповнюючи тільки відсутні. Для scraped-оцінок переважає
пізніше спостереження; за однакового часу — іменоване. `legacy_sync_revision`
встановлюється при міграції або першому `/link` і не рухається при перемиканні.
Стабільного числового Untappd user ID інтеграція не має: перейменований username
трактується як інший акаунт. Відповідь `/link` називає поточний акаунт,
пояснює, що показується його історія, і пропонує синхронізацію або `/import`.
При перемиканні також повідомляє, що попередню історію збережено окремо;
відновлення не заявляє її повноти чи актуальності.

### `/import` — масовий бекфіл історії
Приймає `.csv` / `.json` / `.zip` експорт Untappd (Supporter → Download History),
до **20 MB** (ліміт Telegram `getFile`; великий JSON → запакувати в ZIP).
**Під капотом:** streaming-парсер (`csv-parse` / `stream-json` / `yauzl`),
вставка батчами по **500** у immediate-транзакції, живий лічильник прогресу.
Збій під час читання або імпорту файлу записується в `handler_failures` як `/import`, причому замість тексту помилки — лише її вид (код або клас): помилка парсера цитує вміст файлу людини, а він у таблицю не потрапляє; після повідомлення людині
обробник більше не перекидає помилку далі (#836). Збій до цього (завантаження файлу з Telegram) доходить до `bot.catch` і записується під типом оновлення `message` із загальною відповіддю. Зміна акаунта збоєм не є.
З #611 власник і ревізія захоплюються до першого очікування завантаження.
Кожна спроба батчу, включно з busy-retry, перевіряє ту саму прив’язку до
записів каталогу й історії. Зміна, навіть туди й назад, припиняє наступні батчі:
вже записані рядки лишаються у початкового власника, бот повідомляє їх кількість
та зупинку, а не успіх для нового акаунта. Перший `/link` також зупиняє імпорт,
розпочатий без прив’язки. Імпорт атрибутується вибором користувача, без перевірки
зовнішньої ідентичності файлу.
Ідемпотентний за `UNIQUE(telegram_id, account_key, checkin_id)`. Рядок пива — через `upsertBeerByBid`
(рядок експорту з bid: `style`/`abv`/`rating_global` лише заповнюють порожнє, без перейменування)
або `ensureOrphan` (рядок без bid; злінкованого пива не торкається), #617.

**Покриття (#587): імпорт нічого не заявляє.** Кожен батч зливає свої рядки в
`checkins` — і це все, що він робить; у `checkin_coverage` (§3.15) імпорт не пише
нічого, ні по батчу, ні по файлу в цілому. Причина — не недогляд, а відмова від
самої спроби: довести з рядків файлу, що він є повною, актуальною й унікальною
історією користувача, не вдалося жодним разом. Перша версія заявляла `[MIN, MAX]`
на довірі; гейт проти `countCheckins` рахував рядки з будь-якого джерела, тож
рядки, вже злиті живою синхронізацією, підмінювали власне рядки файлу; гейт проти
лічильника рядків самого файлу пробивали дублікати id (накручують кількість без
розширення діапазону) і застаріла вигрузка з зайвим рядком, якого на Untappd уже
нема (накручує кількість повз саме ту діру, яку мала виявити жива синхронізація).
Три різні обходи одного й того самого припущення — ознака, що припущення хибне
як таке, а не що чергову діру можна залатати черговим гейтом.

Заявку про покриття робить лише перший живий обхід розширення (той самий
механізм, що замінив сид міграції 29) — і саме тому він же знаходить будь-що, що
застарілий рядок з файлу міг би замаскувати. Ціна цього рішення явна: ні міграція
29, ні `/import` нічого не заявляють, тож перший живий обхід кожного користувача
проходить всю його історію заново один раз.

### `/newbeers [частина назви паба]` — топ непитого
Топ-**15** цікавих непитих пив, **згруповано по пиву**.
**Під капотом:**
1. для кожного паба беремо latest snapshot → `tapsForSnapshotWithBeer`
   (COALESCE рейтингу: `tap.u_rating` → `beers.rating_global`; COALESCE ABV —
   **навпаки**: `beers.abv` → `tap.abv`, бо tap-ABV з ontap вводиться вручну й
   буває помилковим, тож авторитетний Untappd-ABV переважає);
2. `filterInteresting(taps, drunkSet, user_filters)` — відсів випитого
   (`checkins ∪ untappd_had`) і застосування фільтрів;
3. групування за `match_links.untappd_beer_id` (fallback —
   `(normalized_brewery, normalized_name)`);
4. ранжування: рейтинг ↓ → кількість пабів ↓ → назва ↑;
5. форматування HTML (`newbeers-format.ts`): жирна назва (для пива з реальним
   `untappd_id` — клікабельне посилання `https://untappd.com/beer/<id>`, що
   відкриває застосунок Untappd) + відомий стиль inline (невідомий пропускається;
   опис замість стилю — див. «Стиль для показу» нижче)
   + ⭐ рейтинг + ABV-чіп, до 3 пабів + «+N інших».

Без активних style/rating/ABV-фільтрів `/newbeers` може показувати orphan-и без
`untappd_id` (із `⭐ —`), але завжди відкидає порожні ontap-слоти `N/A`. Якщо
активний хоча б один beer-фільтр, показуються лише пива з реальним
`untappd_id`. Маршрут завжди використовує лише пива з реальним `untappd_id`.
Vintage-логіка: збіг ABV із найсвіжішим роком → «пите». З аргументом обмежує
паби за підрядком назви (case-insensitive).

### `/pubs` — алфавітний список пабів
Усі відомі боту паби. Корисно, щоб дізнатися точне написання для аргументу
`/newbeers <назва>` / `/beers <назва>`.

### `/beers <паб>` — персональний стан кранів (аргумент обов'язковий)
Показує **всі** крани одного паба з останнього snapshot без beer-фільтрів і
без відсіву за had-списком. Had-список (`checkins ∪ untappd_had`) використовується
лише для персональної анотації користувача. Формат:
`{№} • {Пивоварня Назва} [• {стиль, якщо відомий}] • {ABV} • {глобальний рейтинг} • {статус}`.
Пріоритет статусу: випите з найсвіжішим не-NULL персональним рейтингом check-in —
`✅ {персональний рейтинг}`; випите без нього — `✅`; невипите з реальним
`beers.untappd_id` — `⭐`; невипитий orphan — `⚪`. Глобальний рейтинг лишається
окремим полем. Для реального `untappd_id` назва — клікабельне посилання
`https://untappd.com/beer/<id>`, що відкриває застосунок Untappd. `N/A`
лишається компактним (`{№} • N/A`) без рейтингів і статусу.

**Довгий список (#835).** Telegram відхиляє повідомлення, довше за 4096 символів, тож список, який не
вміщається в одне, надсилається кількома: рядки пакуються по черзі, розрив лише на межі рядка, заголовок
стоїть у першому. Довжина рахується за текстом разом із розміткою — це верхня межа того, що рахує Telegram.
Рядок, довший за ліміт сам по собі, надсилається без розмітки, а якщо й без неї він довший за ліміт — обрізаним до ліміту з `…`.

**Стиль для показу (#835).** Паб інколи пише в поле стилю цілий опис пива. Описом вважається текст, у якому
після закінченого речення починається нове (слово від трьох літер, `.`/`!`/`?`, пробіл, велика літера), або
довший за 120 символів (`src/domain/display-style.ts`). Замість опису `/beers`, `/newbeers` і `/route`
показують стиль злінкованого рядка каталогу, якщо він є і сам не є описом, інакше стиль пропускається: рядок, створений для крана, якого ще нема на Untappd, несе власний текст паба. Звичайний стиль
показується так, як його написав паб. У БД, матчері й фільтрі стилів поле лишається сирим.

Дизамбіґуація паба: за назвою, потім за адресою; кілька кандидатів → перші 3,
без угадування.

### `/route [N]` — пішохідний маршрут
Будує маршрут, що покриває **≥ N** непитих пив, мінімізуючи сумарну дистанцію.
`N` ← аргумент → `user_filters.default_route_n` → `env.DEFAULT_ROUTE_N` (=5);
**клемпиться до `1..70`** (`clampRouteN`), бо більший N тягне десятки пабів.
**Під капотом (`domain/router.ts`):**
1. `interesting(p)` для кожного паба з останнього snapshot;
2. жадібний **set-cover** ≥ N → `S₀`;
3. **локальна оптимізація** заміною пабів під дистанцію;
4. **тур** (`solveTour`): точний **open-TSP** (Held-Karp за бітмасками) для
   `|S| ≤ 12`, інакше — поліноміальна евристика **nearest-neighbour + 2-opt**
   (Held-Karp `O(2^|S|)` без стелі раніше вибухав на великому N).

Дистанції: кеш `pub_distances` → один OSRM `/table` на пропуски → per-pair
`/route` / **haversine** fallback. Дистанція й кількість пабів завжди в хедері.
**Fire-and-forget** + throttled `editMessageText` (обхід `handlerTimeout` 90 c);
прогрес-повідомлення `/route` і `/refresh`, що були в польоті при graceful
shutdown, помічаються **«⚠️ перервано рестартом»** (реєстр `bot/active-progress.ts`),
а не лишаються застиглими назавжди.
У списку пив кожного паба відомий стиль показується inline після назви;
невідомий стиль пропускається без placeholder-а. Опис замість стилю — див. «Стиль для показу» в розділі `/beers`.
До результату додається inline-кнопка **🗺 Маршрут у Google Maps** —
deep-link пішохідного маршруту через паби в тому ж порядку (origin = перший
паб, destination = останній, проміжні — `waypoints`; для маршруту з одного
паба будується навігація від поточної локації користувача). Проміжних
waypoints не більше 9 (ліміт споживчого Google Maps URL). Тільки Google Maps:
Telegram Bot API не передає ОС клієнта, тож відрізнити iPhone для Apple Maps
неможливо (`domain/maps.ts`).

**Довгий маршрут і відмова надсилання (#836).** Рядки результату пакуються тим самим
`splitMessage`, що й `/beers` (#835): перше повідомлення замінює «шукаю маршрут…», решта йдуть
по черзі окремими повідомленнями, кнопка «Відкрити в Maps» стоїть під останнім. Якщо Telegram
відхиляє будь-яке з них, надсилання зупиняється, збій записується в `handler_failures` як
`/route` — так само, як і збій побудови маршруту, — а людина отримує `route.failed`: правкою
статус-повідомлення, поки воно ще не стало першою частиною результату, і **новим повідомленням**,
якщо перша частина вже доставлена (її не затирають) або якщо саму правку відхилено (повідомлення
видалено).

### `/filters` — інлайн-фільтри
Стейтфул інлайн-клавіатура; кожен тап перемальовує клавіатуру й
повідомлення-зведення (✓ на активних фільтрах).
- **Стилі:** топ-10 канонічних родин, що є на кранах прямо зараз, ∪ активні
  родини користувача (multi-select). Канонізація — `canonicalStyleFamily`
  (`domain/style-family.ts`): нормалізація стилю + упорядкована keyword-таблиця
  правил (IPA/Stout/Porter перед Sour; Gose→Sour; Pils→Lager), fallback — родина
  `Other` (єдина локалізована мітка). Замінила прежню `familyOf`
  (prefix-before-`" - "`), хибну для вільнотекстових мультимовних стилів ontap.pl.
- **ABV:** відкриті порогові пресети `≤3.5%`/`≤5%`/`5%+`/`7%+`/`9%+`
  (single-select, два ряди — кепи / флори); тап по активному очищає. Виставляють
  `user_filters.abv_min/abv_max`. Зведення показує реальний діапазон через
  `formatAbvRange` (вкл. stale-діапазони зі старих закритих смуг).
- **Рейтинг:** пресети `min 3.5`/`min 3.8` (тап по активному очищає).
- **♻️ Скинути все** — очищає всі фільтри.
Поточний стан показано в тілі повідомлення.

### `/lang` — мова інтерфейсу
Інлайн-вибір 🇺🇦/🇵🇱/🇬🇧. Підтвердження редагується вже **новою** мовою.
Persist у `user_profiles.language`.

### `/city` — вибір активного міста
**`/city`.** Inline-клавіатура (`cityKeyboard`, `src/bot/keyboards.ts`) курованих
міст + псевдо-місто «поза Польщею» завжди останньою кнопкою, з локалізованою
міткою (`cityDisplayLabel` → i18n-ключ `city.outside`). Вибір зберігається в
`user_profiles.city`; валідація вибору — `isSelectableCity` (справжнє куроване
місто **або** псевдо-місто `OUTSIDE_CITY` = `'outside-pl'`, #399). `OUTSIDE_CITY`
навмисно відсутній у `CITIES` (той самий масив — список для кроулу
`refreshOntap`), тож псевдо-місто ніколи не потрапляє в crawl і не отримує
власного `pubs.city`.

**Гейт city-scoped команд.** П'ять команд позначені в `COMMAND_CATALOG`
прапором `cityScoped: true`: `/newbeers`, `/route`, `/pubs`, `/beers`,
`/refresh`. Вони фільтрують паби за активним містом користувача (`getUserCity`
→ `listPubs(db, city)`), тож без справжнього польського міста немає що
фільтрувати. Composer `cityGate` (`src/bot/commands/city-gate.ts`), зареєстрований
**першим** у `bot.use(...)` (`src/index.ts`), перехоплює виклик будь-якої з цих
команд і, якщо `isKnownCity(getUserCity(...))` = `false` (користувач на
псевдо-місті або взагалі без вибору), відповідає рядком `city.blocked` замість
запуску обробника. Список city-scoped команд для гейту й фільтр `/help`
(`buildHelpText`) обчислюються з одного й того самого прапора `cityScoped` у
`COMMAND_CATALOG`, тож вони не можуть розійтися. Нативне меню Telegram
лишається глобальним і показує всі команди без фільтрації (див. §4 `/start` та
`/help`).

Усі, хто ніколи не обирав місто — включно з наявними користувачами (стара
`NULL`-семантика) і користувачами, що прийшли лише через розширення — тепер
бачать «поза Польщею» (`OUTSIDE_CITY`), а не Варшаву (#399): показ чужого міста
за замовчуванням був гіршим, ніж показ нічого. Каталог пива, рейтинги,
drunk-статус і розширення/`/match` лишаються глобальними (міста-незалежними).

### `/status` — статус і налаштування користувача

Особиста зведена картка (HTML, локалізована uk/pl/en). Дві секції:

**Налаштування (завжди):** активне місто (локалізована мітка через
`cityDisplayLabel`, `src/bot/city-label.ts` — може бути «поза Польщею», #399),
мова інтерфейсу, короткий однорядковий підсумок фільтрів (стилі / мін. рейтинг
/ ABV / N маршруту), з підказкою `/filters` для редагування.

**Untappd / синхронізація:**
- якщо не прив'язано — підказка `/link` (+ `/import`), без статистики;
- якщо прив'язано — username, `synced` чекінів (із `/ profile_total`, коли
  відомо, та поясненням, що загальна кількість отримана під час синхронізації),
  час останньої активності синхронізації (`updated_at`, UTC) або явне повідомлення,
  що extension-синхронізація ще не запускалась; к-сть унікального випитого пива
  з чекінів і дата останнього чекіна (або підказка `/import` / розширення).
- якщо у `untappd_had` є пива без жодного чекіну цього користувача — їхня
  кількість та підказка «Sync my check-ins». Це **пива**, не кількість пропущених
  чекінів; час їх випивання не виводиться з `last_seen_at`.

З #612 рівність чи перевищення двох історичних лічильників не показує ✅ та не
стверджує актуальну повноту. Запит не ходить на Untappd й не використовує
довільного порогу давності. Початковий статус закриває #147 та #93.

### `/refresh [частина назви паба | me]` — примусове оновлення
Scope залежить від ролі, активного міста й аргументу:

| Виклик | Ontap | Untappd |
|---|---|---|
| admin `/refresh` | усі паби всіх курованих міст | усі профілі |
| admin `/refresh me` | усі паби активного міста | лише admin |
| admin `/refresh <query>` | збіги назви/адреси в усіх містах | усі профілі |
| user `/refresh` | усі паби активного міста | лише цей user |
| user `/refresh <query>` | збіги назви/адреси в активному місті | лише цей user |

`me` — зарезервований exact case-insensitive аргумент після trim лише для admin. Pub-query
використовує ту саму дизамбіґуацію назви й адреси, що `/newbeers`; кілька збігів
оновлюються всі, 0 збігів повертає `pub_not_found` без запуску jobs. Query-refresh
після завершення показує `/newbeers` для точного набору матчених пабів, включно з
cross-city admin-збігами. **Кулдаун:** 5 хв для будь-якого city-wide/global або
all-profile refresh; 30 с лише для non-admin query.
**Fire-and-forget** + throttled `editMessageText` (~раз на 2 c).
Збій (для `/refresh` також збій кроку після успішного оновлення) записується в
`handler_failures` під назвою команди (#836). Коли падає саме крок після успішного оновлення (надсилання списку
нових пив), статус «Готово» змінюється на `refresh.postrun_failed` («Оновлено, але надіслати
список нових пив не вдалося»), а не на `refresh.failed`: оновлення відбулося.

### `/extension` — генерація API-токена для браузерного розширення
Генерує per-user Bearer-токен (ротація 1:1: старий токен видаляється,
вставляється новий — усе в транзакції). Відповідає сирим токеном у
`<code>`-блоці (HTML-режим `replyWithHTML`). Зберігається лише sha256-хеш;
сирий токен більше недоступний — перевипустити можна повторним `/extension`.

### `/announce [on|off]` — анонси нових версій розширення
Без аргументу показує поточний стан; `off` вимикає, `on` вмикає. Якщо в
користувача нема токена розширення, до статусу додається рядок про те, що анонси
йдуть лише власникам токена — «увімкнено» без токена правдиве, але означало б
доставку, якої не буде. Нерозпізнаний аргумент показує статус і **нічого не
змінює**. Команда не є city-scoped (#399): відмовитись від розсилки має могти й
користувач поза Польщею.

### `/report` — скарга на помилку
У приватному чаті запускає діалог «джерело → категорія → опис → медіа →
підтвердження». Доступний користувачу з профілем, якщо його не забанено і він
ще не надіслав 3 скарги за поточну варшавську добу. Якщо відсутній ключ
OpenRouter, OpenAI, GitHub або каталог медіа, команда відповідає «скарги
тимчасово недоступні». `/cancel` і кнопка «Скасувати» видаляють чернетку.
«Надіслати» забирає чернетку синхронно, ще до скачування медіа: Telegraf обробляє апдейти
паралельно, і подвійне натискання інакше подало б скаргу двічі (друге натискання отримує
«чернетка неактуальна»). Рядок скарги й рядки медіа пишуться однією транзакцією. Прийнятий
ризик: падіння процесу під час скачування (до 60 с на файл) губить цю скаргу. `/report` у групі не чіпає приватну
чернетку. Медіа зберігається з правами лише для власника (тека `0700`, файли `0600`).

### `/reportban <telegram_id> [off]` — заборона скарг
Лише власник `ADMIN_TELEGRAM_ID` у приватному чаті може заборонити скарги
вказаній людині; `off` знімає заборону. Забаненій людині `/report` відповідає
«скарги недоступні»; бан, виданий посеред діалогу, діє й на «Надіслати».

### Скарги на помилки
Категорії залежать від джерела: `wrong_beer`, `no_rating`, `had_status`,
`stale_data`, `text_ui`, `other` доступні для бота й розширення; `route` і
`bot_broken` — лише для бота; `no_badge` і `ext_broken` — лише для розширення.
Опис містить щонайменше 10 символів після `trim`. Можна додати до 3 фото,
зображень-документів або відео; файл понад 20 МБ відхиляється. CSV-документ
проходить до `/import`. Команди з початком `/` активна чернетка не перехоплює.
Чернетка живе в БД й спливає після 30 хв без дій. На підтвердженні ліміт
людини перевіряється ще раз. Після відправлення бот одразу відповідає
«Прийнято, аналізую…», а потім редагує це повідомлення на результат.

Опис зберігається в приватній БД дослівно. Публічний issue або коментар
містить лише переказ із вирізаними відомими шаблонами персональних даних;
службові Telegram ID, нік та ім'я моделі не передаються. Довільні особисті
дані в описі редактор може пропустити, тому попередження просить їх не писати.
Фото й відео на GitHub не надсилаються. Перед надсиланням користувач
бачить попередження про публічний переказ і приватні медіа. Файли лежать на
сервері й видаляються після 180 днів.

За варшавську добу воркер обробляє до 20 скарг. Наступні лишаються `queued`
до іншого дня. Він знаходить кандидата серед відкритих і закритих issues з
лейблами `bug`, `extension-bug`, `parser-bug`, `matcher-bug`; модель обирає
один із чотирьох результатів:

| Вердикт | Дія та відповідь |
|---|---|
| `new` | Створити issue з `user-report`, зоною, severity й effort; дати посилання |
| `duplicate_open` | Додати переказ у відкритий issue, не міняючи його лейблів; дати посилання |
| `duplicate_closed` | Додати переказ у закритий issue, не відкриваючи його; дати посилання й дату закриття. «Виправлено» казати лише для `state_reason = completed`, із застереженням про оновлення |
| `not_a_bug` | Не писати на GitHub; пояснити, що це не помилка бота чи розширення |

Для `new` і дублікатів модель може назвати до трьох споріднених кандидатів — не той
самий дефект, але те, що варто прочитати разом. Код лишає тільки показані їй кандидати,
без номера дубліката. Новий issue дістає рядок «Схожі (оцінка агента): #N»; коментар до
дубліката — ні. Відповідь кроку вибору кандидатів і споріднені issue зберігаються в
рядку скарги для аудиту вердикту.

До GitHub-запису ставиться `publishing`; після збою процесу в цьому стані
скарга йде в `needs_review` без автоповтору. Транзієнтні збої до запису
повторюються щонайбільше тричі, тоді `failed`. HTTP 401/402/403 від
зовнішнього сервісу зупиняє прогін: ключ або кредити треба виправити,
скарга лишається `queued`, спроба не рахується. Звіт адміну показує у розділі «Живі користувачі»
лічильники вердиктів, чергу, `needs_review`, `failed` і всі прив'язки до закритих issues
за добу; паузу через ключ — як причину підсистеми «Канали».

### HTTP API (браузерне розширення) — Hono, `127.0.0.1:API_PORT`
Вбудований в процес бота read-only HTTP-сервер (`createApiApp` /
`createApiServer` у `src/api/index.ts`). Слухає `127.0.0.1:API_PORT`
(default 3000); доступний зовні через Cloudflare-тунель (§5.9).
CORS: `origin: '*'` (авторизація — Bearer-заголовок, не cookies).

#### Ліміти розміру запитів
Усі HTTP-запити мають глобальний transport-ліміт **4 MiB**. Для тіл окремих
endpoint'ів діють жорсткіші ліміти: `POST /checkins/sync` і `POST /fest/feed` — по **1 MiB**,
`POST /enrich/result` — **512 KiB**, `POST /match` і
`POST /enrich/candidates` — по **256 KiB**. Transport-ліміти рахуються в байтах;
вони застосовуються як до відомого `Content-Length`, так і до фактично прочитаного
потоку. `POST /fest/menu` власного transport-ліміту не має — лише глобальний
**4 MiB**: сторінка меню фесту на 975 позицій — це 2,1 MB тіла (WFP22, 2026-10-16).

Окремо schema-валідація обмежує JavaScript-рядки в символах: `html` чекінів (і
`/fest/feed`) — **768 Ki символів**, `html` меню фесту — **4 Mi символів**,
enrich-`html` — **384 Ki символів**, `brewery` і `name` —
по **512 символів**, `pageUrl` — **2048 символів**, `maxId` — **512 символів**.
Будь-яке перевищення transport- або character-ліміту повертає точну відповідь
`413 {"error":"payload_too_large"}`. Звичайні помилки схеми, не пов'язані з
розміром, як і раніше повертають `400`. Transport-відмова за оголошеним
`Content-Length` стається до JSON-парсингу. Після будь-якої size-відмови обробник
відповідного route, синхронний domain/HTML-парсинг, нормалізація та мутації бази
даних не запускаються.

Кожен `413` пише warning `api payload too large` з полями `method`, `path`,
`rejectionLayer` (`global`, `route` або `schema`), `limit`, `limitUnit` (`bytes`
або `characters`), `contentLength` (валідне оголошене значення або `null`), `auth`
(`anonymous`, `authenticated` або `invalid`), опційним `telegramId` лише для
автентифікованого запиту та `fieldPath` для schema-відмови. Логи ніколи не містять
сирі токени, Authorization-заголовки, тіло запиту, значення полів чи хеші. Для
глобальної відмови Bearer-токен резолвиться лише для логування: це не змінює
відповідь `413`, не розкриває стан токена клієнту й не додає lookup до звичайних
запитів.

Через тиждень після виходу в production слід переглянути warning-події: кількість
відмов за route, layer і auth-станом; розподіл `contentLength`; повтори за
`telegramId`; легітимні false positive. Для легітимних запитів коригується лише
зачеплений ліміт зі збереженням запасу; якщо false positive немає — ліміт
залишається без змін. Повторний abuse переходить в окремий rate-limit follow-up.

#### `GET /health` — перевірка стану
Відкритий endpoint без авторизації. Відповідь: `{ ok: true, releaseSha: <sha | null> }`.
`releaseSha` — `sourceSha` з `release.json` у корені застосунку (`realpath(dist/..)`), прочитаний **один
раз на старті** і заморожений: endpoint файл не перечитує, тож перемикання `current` після старту не
міняє того, що процес про себе каже. Це твердження «цей процес на старті прочитав ідентичність X», не
атестація походження (її дає receipt релізу). `release.json` приймається, лише коли `formatVersion` = 1,
`sourceSha` — 40 hex у нижньому регістрі, а `platform.os/arch/libc` і `node.major` збігаються з цим
процесом; інакше `releaseSha: null`. Ключ `.env` `WBB_RELEASE_REQUIRED` (`true|false`, за замовчуванням
`false`): `true` — відсутній чи невалідний `release.json` зупиняє старт із причиною; `false` — `null`,
а попередження в лог лише коли файл є, але невалідний. Публічний commit SHA відкритого репо дозволено
явно (спека artifact deployment §7); ні env, ні токенів, ні receipt відповідь не містить.

#### `POST /installs`, `DELETE /installs/me` — установка без Telegram (#923)
Дизайн: `docs/superpowers/specs/2026-10/2026-10-30-923-install-token-design.md`.

- **`POST /installs`** — без автентифікації; тіло `{ "version": "<1–32 символи>" }`, інакше `400`.
  Видає `201 { "install_id": "<uuid>", "token": "wbi_<64 hex>" }`; сирий токен повертається один
  раз, у БД — лише SHA-256 (§3.16.1). Глобальна стеля — 2000 реєстрацій за варшавську добу
  (§3.16.3): понад неї `429 { "error": "registrations_capped" }` і адмінові щонайбільше одне
  повідомлення на добу (слот `job_state` `install_registrations_cap_alert`). IP маршрут не читає й
  не логує — обмеження за IP стоїть перед застосунком (правило Cloudflare WAF).
- **`DELETE /installs/me`** — лише токеном установки: `204`, установка видаляється разом зі своїм
  `install_usage_daily` (каскад); `match_misses` лишаються — вони не належать установці. Без токена,
  з невідомим або з Telegram-токеном — `401`. Повтор тим самим токеном — `401`.

#### `POST /match` — матчинг пив
Авторизація: `Authorization: Bearer <token>` → sha256 → `api_tokens` →
`telegram_id` власника. Невалідний або відсутній токен → `401 { error: "unauthorized" }`.

**Запит** (`Content-Type: application/json`):
```json
{ "beers": [{ "brewery": "string", "name": "string", "abv": 0.0, "bid": 12345, "brand": "string" }] }
```
Масив від 1 до 200 елементів; `abv` — опційний. `bid` і `brand` (#633) — теж опційні й адитивні:
`bid` — Untappd-id, який крамниця публікує на сторінці товару (ціле додатне; невалідне → `400`),
`brand` — бренд із тієї ж сторінки, проти якого цей bid перевіряється. Обидва поля живуть **лише**
в тілі `/match`; спільна схема картки (`src/api/match-input.ts`), яку використовує MCP-тула
`match_beers`, їх не приймає — в агента немає сторінки крамниці.
Необов'язкове `client: { "version"?: string, "shop"?: string }` (#923; обидва ≤ 64 символи, довше
→ `413`, як інші задовгі поля маршруту; порожній `version` → `400`) — версія розширення і хост крамниці для обліку; на
відповідь не впливає. Старий клієнт його не шле, старий сервер мовчки відкидає.

**Облік і журнал промахів (#923).** Після матчингу, best-effort (збій лише в `log.warn`; кожен запис окремо, тож збій журналу не скасовує облік установки): для
виклику з **будь-яким** токеном кожна картка з `matched_beer: null` і `searched: true`, для якої нема
активної диспозиції картки (§3.6.3), пишеться в `match_misses` (§3.16.4); картка з
`searched: false` — ні, її ніхто не шукав. Для токена установки ще й `install_usage_daily`
(§3.16.2: запит, картки, промахи за `client.shop`, `''` без нього), `api_usage.install_requests`
замість `authed_requests`, а `client.version` оновлює `extension_installs.ext_version`. Анонім
пише лише `api_usage.anon_requests`, як і раніше. Відповідь установці побайтово та сама, що
анонімові.
Невалідне тіло (порожній `beers`, або `beers` > 200, або відсутні поля) → `400` (zod-валідація через `@hono/zod-validator`).

**Відповідь** (`200 OK`):
```json
{
  "results": [
    {
      "raw": { "brewery": "string", "name": "string" },
      "matched_beer": { "id": 1, "name": "...", "brewery": "...", "rating_global": 4.1, "untappd_id": 12345 },
      "is_drunk": false,
      "drunk_uncertain": false,
      "user_rating": null,
      "source": "exact",
      "searched": true
    }
  ]
}
```
`matched_beer: null` — пиво не зматчено в каталозі. `is_drunk` — two-source
drunk-model (`checkins ∪ untappd_had`) для власника токена (§5.2); виставляється
**лише для exact-матчів**. `drunk_uncertain: true` — fuzzy-збіг І пиво в drunk-set
(ймовірно випите, без певності); у розширенні дає бейдж «пив» із маркером непевності
(§6.1) і кліком на Untappd. **`source` і `searched` розширення читає з цієї ж відповіді**
(#648): `source: 'fuzzy'` — єдине джерело непевності, а `searched: false` відрізняє «не
знайшли» від «не шукали». Обидва поля надсилалися завжди; до #648 клієнт їх не оголошував. `user_rating` — остання наявна (`IS NOT NULL`, включно з 0) особиста оцінка з `checkins`, за її відсутності — серверна оцінка профілю з `untappd_had` (§3.7, #612), інакше `null`; лише для
exact-матчів. Серверна помилка → `500 { error: "internal" }`.

`source` (`exact`/`fuzzy`/`null`) — як саме досягнуто рядок каталогу; `null` — збігу
нема взагалі. `searched: false` — бюджетований повнокаталожний fuzzy-фолбек
(`FULL_FALLBACK_BUDGET`, 20 позицій на запит) для цієї позиції **не запускався**, тож
`matched_beer: null` тут означає «не шукали», а не «нема в каталозі»; exact-стадії при
цьому відпрацювали. Обидва поля адитивні — наявні клієнти розширення їх ігнорують.

**Відповідь за опублікованим bid (#633).** Коли картка несе `bid`, чий рядок є в цьому ж знімку
каталогу (`beers.untappd_id`), він перевіряється **до** аліасів (§3.6.1) і матчера. Доказ броварні —
`brand`; для заглушки Flasker `Імпортне пиво` (розділ вітрини, а не броварня) — `brewery` картки;
**без `brand` bid не відповідає взагалі** (броварня картки сама по собі не свідок: у Flasker вона
виводиться з назви товару й буває неправильною, #650). Далі:
1. броварня збігається (`bidBreweryAgrees`, той самий предикат, що в `resolveByBid`) → `source: "exact"`
   на рядку bid, з `is_drunk`/`user_rating`; аліас і матчер не запускаються, бюджет фолбеку не витрачається;
2. не збігається, але аліас чи матчер самі привели на **той самий** рядок → `exact` на ньому (два незалежні свідки);
3. не збігається, а картку врятував **аліас #614** → лишається рядок аліасу: доведена ідентичність картки
   важить більше за bid, який гейт відхилив. Розбіжність не ховається — `untappd_id` відповіді ≠ `bid`,
   тож клієнт веде картку в репарацію `/enrich/*` (#384);
4. інакше → рядок bid як `source: "fuzzy"` з `is_drunk: false`, `user_rating: null` і `drunk_uncertain`
   за звичайним правилом; `searched` несе відповідь матчера, тож відмова бюджету не ховається.

`/match` при цьому **нічого не пише**: провенанс, злиття й репарація лишаються за `/enrich/result`.
Рядок логу `match fallback stats` несе лічильники `bid: { sent, exact, conflict, aliasKept }`.

**Кеш каталогу (#277, #716).** `/match` матчить по спільному
процес-рівневому кешу підготовленого каталогу (`catalog-cache.ts`), інвалідованому
монотонним лічильником (`catalog-version.ts`), який бампають записи в каталог — і
storage-мутатори (`upsertBeerByBid`, `ensureOrphan`, `recordLookupSuccess`, `mergeIntoCanonical`,
`applyHydratedRatings`, `recordProfileBeer` — останні два лише коли рейтинг/стиль/ABV справді змінились), і raw-SQL записи в cron/maintenance-джобах
(`cleanup-polluted-ontap`, `dedupe-brewery-aliases`). Стратегія —
після зміни версії каталогу `/match` чекає на новий знімок (single-flight),
що охоплює записи, видимі на початку запиту. Новіші записи дочекається наступний запит:
це обмежує очікування під час безперервних записів. Невдала перезбірка дає помилку
запиту. Лише 5-хв TTL-бекстоп без зміни версії працює як stale-while-revalidate.
Контракт запиту/відповіді незмінний.

**Пам'ять злиття (#614).** Перед матчером картка шукається серед аліасів (§3.6.1) за точним ключем —
`cardText(brewery)`, `cardText(name)`, `cardAbv(abv)`; влучання на рядок з `untappd_id` дає `source: "exact"` з
`is_drunk`/`user_rating`, матчер і бюджет фолбеку не чіпаються. Картка з іншими цифрами, роком, ABV чи без ABV
аліасу не дістає. Аліаси входять у той самий знімок кешу, що й каталог.

**Опційна авторизація (#245).** `/match` — єдиний ендпоінт, що приймає **анонімні**
запити. Без заголовка `Authorization` сервер матчить по каталогу й повертає лише
**глобальні** поля (`matched_beer.rating_global`, `matched_beer.untappd_id`); `is_drunk`,
`drunk_uncertain` та `user_rating` завжди false/null. Присутній, але **невалідний** токен
усе одно дає `401` (щоб зіпсований токен лишався діагностованим). Валідний токен повертає
персональний drunk-статус + оцінку, як раніше. Це дозволяє щойно встановленому розширенню
(напр. рев'юеру Chrome Web Store без токена бота) одразу показувати бейджі знайденого
пива й ненайденого (§6.1) — без особистих, бо `drunkSet` порожній. `/enrich/*`
та `/checkins/*` лишаються тільки-за-токеном.

**Три види виклику (#923).** Заголовок `Authorization` резолвиться в principal
(`src/api/middleware/resolve-bearer.ts`): немає заголовка — аноним; токен із префіксом `wbi_`
шукається **лише** в `extension_installs` (§3.16.1), будь-який інший — лише в `api_tokens`, тож
один вид не підміняє інший. Токен установки на `/match` дає ту саму глобальну відповідь, що й
аноним (`telegramId` не встановлюється), але виклик ідентифікований для обліку. `/enrich/*`
установку пускає (`authMiddleware(db, { allowInstall: true })`) і перевіряє її сам — див.
`POST /enrich/candidates` / `POST /enrich/result`. На маршрутах для користувача (`/checkins/*`,
`/fest/*`, `/mcp`) валідний токен установки дістає
`403 { error: "install_token_not_allowed" }` — токен справжній, маршрут не для нього; невідомий
`wbi_…` — `401`, як будь-який невалідний. Перший запит установки за варшавську добу оновлює
`last_seen_date`; збій цього запису запит не ламає.

**Name-keys матчинг (order/collab-aware, #117).** Збіг назв — це перетин **множин
канонічних ключів** (`nameKeys`, `matcher.ts`): назва ріжеться на `NAME_COLLAB_SEP`-сторони
(`/`, ` x `), тоді як для броварень `BREWERY_COLLAB_SEP` додатково підтримує `&` (з пробілами чи без [#589]) та ` + ` (#401) —
це запобігає розбиттю дескрипторів смаку в назві пива на кшталт `Salt&Vinegar` (#671). Кожна сторона нормалізується, зрізається продубльована провідна пивоварня,
сторони з **< 2 токенів** відкидаються (слабкі ключі), решта — сортуються по токенах
(нечутливо до порядку). Це робить exact-стадію `matchPrepared` стійкою до перестановки
слів (`TAP04 Festweisse` ↔ `Festweisse (TAP04)`), колаб-партнера в назві
(`Fast Talking / North Park` ↔ `Fast Talking`) і двомовних назв Untappd
(`Free Tchyně / Free Mother In Law`) — лишаючись настільки ж FP-безпечною, як exact
(рівність множин, не підмножина). Однотокенні назви цілком (`Kanelbullar`) дають порожній
key-set і матчаться fuzzy. `lookupBeer` має ту саму key-стадію (2a) перед
fuzzy (2b); fuzzy-стадія пробує не лише повну нормалізовану назву, а й назву
після зрізу вбудованої пивоварні та кожну `COLLAB_SEP`-сторону після такого ж зрізу,
щоб слабкі однотокенні сторони (`Lièvre / Slake` → `Lièvre`) не губились.
Між exact-key та fuzzy `lookupBeer` має strict-only near-name стадію (#234): для кандидатів,
які вже пройшли **strict** brewery gate, назва може матчитися по токенах нечутливо до порядку,
з невеликою edit-distance похибкою на токен і кандидатними суфіксами (`Tropical Wave` ↔
`TropiCool Wave Oaza Garden`, `Cydr jabłkowy` ↔ `Jabłkowy cydr z Mazowsza`). Для одного
strict-кандидата дозволений останній шанс за спільним довгим токеном (`Lagerbier ...` ↔
`... Lagerbier`). Ця стадія **не застосовується до relaxed brewery pool**, тож relaxed-збіги
досі вимагають exact name. У `lookupBeer` (Stage 2a.5 `strictPool`, #485) для сидрових кандидатів (стиль починається з `cider`/`cydr`, або коли стиль порожній/`Other` — вхідний стиль починається з `cider`/`cydr` чи виробник вказує на сидр) назви з токеном `cydr`/`cider`
додатково оцінюються із симетрично зрізаною категорією `cydr`/`cider` з обох боків, лише якщо після зрізання
лишається щонайменше 1 токен (несидрові стилі на кшталт `Stout - Cider Barrel-Aged` не зрізаються); якщо strict-гейт пивоварні пройшов через аліас (`normalizeBrewery(cand.brewery_name) !== normalizeBrewery(input.brewery)`),
до варіантів кандидата також додаються версії зі зрізаним через `stripBreweryFromName` підтвердженим бренд-аліасом
(чиї токени є підмножиною токенів вхідної пивоварні/аліасів) зі збереженням штрафу `0.03` за кожен зрізаний токен аліаса.
Фільтр класу алкоголю (`isAlcoholClassMismatch`, #353/#485) застосовується до `betterSeries` і всіх стадій (після оцінки суперечності `styleGate`, не вмикає singleton `hasLongSharedToken` після відхилення сумісного за цифрами strict-кандидата і не пропускає `number-fallback` із суперечливим ABV, якщо `same`-серію відхилено класом алкоголю),
а при відсутності числового ABV кандидата (`abv == null` або `<= 0`) додатково перевіряє його `beer_name` на `(?<![\p{L}\d.,])0(?:[,.]0+)?\s*%`, `(?<![\p{L}\d.,])0[,.]0+(?![\p{L}\d]|[.,]\d)`
та явні безалкогольні маркери (без голого `zero`). У `strictPool` `swappedBrandNameScore` перевіряє `!isDescriptorAbvMismatch(abv, result.abv)`
без вимоги `abv != null`.
У strict-only near-name стадії та fuzzy Stage 2b однаково оцінені кандидати більше не
успадковують порядок Algolia (#409). Кандидати спершу дедуплікуються за `bid`, а top-пул
містить лише exact-максимум score. Один distinct top-кандидат зберігає попередню поведінку,
включно з відомою ABV-суперечністю. Кілька top-кандидатів вимагають `rating_count` для кожного:
перемагає лише `dominantCandidate` за чинними `FLAGSHIP_MIN_RATINGS` і `DOMINANCE_RATIO`, а ABV
може тільки накласти вето без promotion runner-up. Без повного popularity-доказу або без
домінування lookup завершується `not_found`, незалежно від порядку результатів.
Коли strict-only near-name стадія має approximate top-кандидатів, але чинний score/popularity resolver
не може вибрати один `bid` і вже мав би завершити lookup як `not_found`, `lookupBeer` має
strict collab-token boundary rescue (#613) для збереженого магазином учасника колаборації,
склеєного в назві пива (`MultiQlti` ↔ `Multi Qlti`). Це не загальна нечутливість до меж
слів: один повний нормалізований
collab-part мусить бути токеном вхідної назви й точно дорівнювати конкатенації двох або
більше сусідніх токенів кандидата; решта токенів назв збігаються дослівно. Rescue додатково
вимагає однаковий явний чотиризначний рік, відомий ABV з обох боків у межах
`ABV_TOLERANCE` і рівно один distinct `bid`. Без будь-якого доказу або за неоднозначності
результат лишається `not_found`. Фільтр цифр (#636) стоїть до всіх стадій, тож кандидат іншого року вже не конкурент і не
робить правильний рік неоднозначним. Rescue уточнює лише наявну термінальну відмову near-name стадії,
тож не змінює жоден збіг, який уже прийняла чинна стадія, і не змінює `normalizeName`,
`nameKeys`, fuzzy-пороги чи popularity-resolver.
Коли strict-only near-name стадія або fuzzy Stage 2b має нічию серед top-кандидатів, але popularity resolver (`dominantCandidate`) не може вибрати переможця й мав би завершити lookup як `not_found`, `lookupBeer` має strict collab co-brewer tie-break (#769):
1. Вхідна броварня є колаборацією (`BREWERY_COLLAB_SEP`) із $\ge 2$ нормалізованими частинами.
2. Усі кандидати нічиєї мають однакову ідентичність назви (`candIdentValue`).
3. Кожен кандидат представляє окремого учасника цієї колаборації (co-brewers).
4. Вхідний ABV та ABV кандидатів відомі.
5. Найближчий кандидат має ABV у межах `ABV_TOLERANCE` і є строго ближчим до вхідного ABV, ніж інші кандидати нічиєї.
6. Рівно один distinct `bid` задовольняє ці умови.
За відсутності будь-якого з цих доказів або за рівної близькості ABV результат лишається `not_found`.
Коли `lookupBeer` за чинними стадіями завершився б без збігу, він має strict moved-letter rescue (#659)
для одруківки, що переставляє одну літеру в одному токені назви (`UTH` ↔ `UHT`, `Slik` ↔ `Silk.`,
`Tounge Tingle` ↔ `Tongue Tingle`). `fast-fuzzy` таких пар не бачить: оцінка нормується за довжиною, а
пошук підрядка дає `Slice.` ту саму оцінку, що й `Silk.`. Rescue читає лише строгий brewery pool після
фільтра цифр (#636); ідентичності обох боків не restored (#505) і мають однакову кількість токенів, рівно
один токен за позицією відрізняється, і один отримується з іншого переміщенням однієї літери (довжина ≥ 3,
без цифр, не римське число). ABV відомий з обох боків у межах `ABV_TOLERANCE`, умовам відповідає рівно один
distinct `bid`; інакше результат лишається `not_found`. Загальна відстань редагування свідомо не
використовується: на каталозі 163 пари різних пив однієї броварні з однаковим ABV відрізняються однією
будь-якою правкою (`Kwas Chi` / `Kwas Phi`), і жодна — переміщенням літери. Односкладова сторона
колаборації (`exactOnly`) не є ціллю rescue. Унікальність `bid` рахується по всіх відхилених строгих пулах
усього `lookupBeer` (усі частини броварні), а не лише по поточному. Якщо в пулі є кандидат, ідентичність якого
дорівнює цілі, rescue утримується. Rescue ухвалює рішення не більш ніж раз на `lookupBeer`: збіг, відхилений
викликом (цикл #664), наприкінці не оживає. Rescue ніколи не повертає кандидата, якого відхиляє охорона алкогольного класу (#353). Rescue не змінює жоден збіг, прийнятий чинною стадією.
Коли `lookupBeer` за чинними стадіями завершився б без збігу, перед `movedLetterRescue` працює **colon-prefix series rescue** (#746) для пива, зареєстрованого на Untappd із серійним, ювілейним або лінійним префіксом через двокрапку (`<prefix>: <tail>`, наприклад `Classic: Pils`, `10th Anniversary Collab: Casimir`), коли меню чи кран подає лише хвіст. Rescue читає лише строгий brewery pool після фільтра цифр (#636), вимагає наявності двокрапки з пробілом (`:\s+`), виділяє хвости (виключаючи мітки часу типу `6:15` та цифрові коди `^\d+:\d+`) і порівнює нормалізований хвіст із вхідною назвою (або стороною колаборації) **строго дослівно** (`baseNormalize(stripSearchNoise(tail)) === baseNormalize(stripSearchNoise(name))`), без жодного fuzzy чи edit-distance допуску на хвості. Для прийняття вимагається узгоджений ABV: якщо вхідний ABV відомий, кандидат повинен мати ABV у межах допуску (`cand.abv != null && |cand.abv - abv| <= ABV_TOLERANCE`); якщо вхідний ABV відсутній, кандидат приймається лише за наявності багатотокенного хвоста (однотокенні хвости без вхідного ABV не приймаються). Обов'язковою є відсутність кандидата з прямою точною назвою або ідентичністю в пулі (прямий збіг має пріоритет над варіантом із префіксом) та рівно один distinct `bid` серед усіх відхилених строгих пулів цього виклику. Rescue не приймає кандидата, якого відхиляє клас алкоголю (#353), і ухвалює рішення не більш ніж раз на `lookupBeer` (`rescueDecided`). У `coverageScore` (Stage 2a.5) однотокенна ціль не може матчитися до багатотокенного кандидата з нечіткою подібністю (`< 1.0`), що запобігає хибним зв'язкам на схожі варіанти серії (наприклад, `JOZSEF` до `10th Anniversary Collab: Josef`).
Коли `lookupBeer` за чинними стадіями завершився б без збігу, після `colonPrefixRescue` та `movedLetterRescue` працює **trailing Ale / Fruit Ale suffix rescue** (#927) для кранів із короткою нестильовою назвою та ступенем Плато (`Mango 15°` → `Mango Fruit Ale`, `Piernikowe 18°` → `Piernikowe Ale`). Rescue читає лише відхилені строгі пули (`refusedStrictPools`, уже після фільтра цифр #636) і вимагає: (1) відомий вхідний ABV (`abv != null && Number.isFinite(abv)`); (2) первинна назва (`identityName`, включно крізь ретраї `#271`/`#353`) і поточна `name` не містять зрізаних слів зі `STYLE_WORDS` і збігаються за ідентичністю (`origClean === origIdent.value`, `cleanInput === ident.value` та `ident.value === origIdent.value` без `restored`, тож ретрай зі зрізаним смаком або стилем на кшталт `Orchard Fruit, Raspberry` не рятується); (3) у пулі немає кандидата з прямою тотожною назвою чи ідентичністю відносно `ident.value`; (4) серед кандидатів сумісного алкогольного класу (#353) зі скінченним ABV > 0 у межах `ABV_TOLERANCE` рівно один distinct `bid` має базово-нормалізовану назву без `STYLE_WORDS` (`candClean`), рівну `${ident.value} ale` або `${ident.value} fruit ale` (тож проміжні слова типу `Session Fruit Ale` не зрізаються, а `Fruit` у самій основі зберігається). Ухвалює рішення не більш ніж раз на `lookupBeer` (`rescueDecided`), не змінює `normalizeName` і `/match`.
Коли `lookupBeer` за чинними стадіями завершився б без збігу, після `styleAleSuffixRescue` та перед `seriesVariantAbvRescue` працює **brewery-tail descriptor split rescue** (#933) для кранів, де заклад вписує дескриптор або стиль пива у хвіст поля броварні (`Amber Bezalkoholowe IPA Brewery` / `IPA 0% 12°` → `Browar Amber — Bezalkoholowe IPA`). Rescue читає лише відхилені строгі пули (`refusedStrictPools`, після фільтра цифр #636) і `seenCandidates`, і вимагає: (1) вхідна броварня не є колаборацією (`!BREWERY_COLLAB_SEP.test(brewery)`), має непорожній `inputBreweryNorm = normalizeBrewery(brewery)`, і жоден кандидат у `seenCandidates` не має псевдоніма `ca ∈ breweryAliases(c.brewery_name)`, що дорівнює `inputBreweryNorm` або починається з нього (`leadingRun(ca, inputBreweryNorm)`); (2) у `refusedStrictPools` немає кандидата з прямою тотожною назвою (`baseNormalize(stripSearchNoise(…))` / `stripBreweryFromName`) або невідновленою ідентичністю; (3) для кандидата існує `candAlias ∈ breweryAliases(result.brewery_name)`, де `leadingRun(inputBreweryNorm, candAlias)` і `inputBreweryNorm !== candAlias`, а з сирого рядка `brewery` (після `stripLegalForm(canonicalizeBreweryBrand(…))` і зняття надрядкової виноски) після вилучення провідного префікса `candAlias` (з урахуванням прилеглих `BREWERY_NOISE` і числових токенів усередині бренду) та кінцевих `BREWERY_NOISE` лишається непорожній `rawTail` зі збереженими цифрами й маркерами серії (`#7`, `0%`, `12°`); (4) реконструйована назва `reconstructedRaw = `${rawTail} ${identityName}`` після `stripBreweryFromName(normalizeName(reconstructedRaw), candAlias)` дає непорожню множину токенів, що дорівнює множині токенів канонічної назви кандидата (`stripBreweryFromName(normalizeName(result.beer_name), normalizeBrewery(result.brewery_name))`), проходить `!isAlcoholClassMismatch(abv, reconstructedRaw, result)`, `!styleFamiliesContradict(reconstructedRaw, result.brewery_name, result.beer_name, result.brewery_name)` і `digitIdentity` не повертає `'different'`; (5) коли вхідний `abv` відомий і скінченний, `result.abv` відомий скінченний і або обидва боки безалкогольні (`abv <= 0.7 && result.abv <= 0.7`), або `result.abv > 0 && Math.abs(result.abv - abv) <= ABV_TOLERANCE`, а за відсутності вхідного `abv` нормалізована реконструйована назва має принаймні 2 токени; (6) умовам відповідає рівно один distinct `bid`. Ухвалює рішення не більш ніж раз на `lookupBeer` (`rescueDecided`), не змінює `normalizeName`, `normalizeBrewery` і `/match`.
Коли strict near-name стадія (Stage 2a.5) або fuzzy Stage 2b завершилася нічиєю, яку не розв'язали `dominantCandidate`, #769 і жоден із рятівних кроків вище (`colonPrefixRescue`, `movedLetterRescue`, `styleAleSuffixRescue`), останнім працює **series-variant ABV rescue** (#964) для пива, яке кран подає лише назвою серії (`More Than a Hundred Percent 21°`), а Untappd знає тільки як варіанти цієї серії з різним хмелем і різною міцністю (`More Than A Hundred Percent: Galaxy, Citra & El Dorado`, 8.0 %, і `…: Nelson Sauvin, Sabro & Motueka`, 5.0 %). Rescue читає лише нічию, на якій завершився останній виклик `matchAgainst` (унікальні за `bid` кандидати з топ-балом), строгий пул того самого запиту після фільтра цифр (#636) і довжину сирої відповіді цього запиту, і вимагає всього: (1) вхідний ABV відомий і скінченний; (2) кожен кандидат нічиєї має голову серії — перший сегмент назви до `:\s+` (без міток часу й кодів, як у #746) — і нормалізовані (`baseNormalize(stripSearchNoise(…))`) голови однакові, а броварня (`normalizeBrewery`) у всіх кандидатів нічиєї одна (строгий gate пропускає й броварні зі спільним початком назви); (3) ця голова дорівнює значенню хоч однієї не-`exactOnly` цілі (`fuzzyTargets`) **первинної** назви рядка (`identityName`): ретрай #271/#353, що вкоротив назву, головою назву рядка не робить; (4) варіант серії — кожен кандидат строгого пулу з тією самою головою або чия нормалізована назва починається з голови й пробілу (код у хвості на кшталт `AB:20` голову ховає, але конкурентом варіант лишається); кожен варіант має скінченний ABV > 0 (невідома міцність конкурента — не доказ, що він інший), рівно один distinct `bid` має ABV у межах `ABV_TOLERANCE` — конкурента рахують із запасом `1e-9` на округлення double (`7.9 − 7.6` = `0.3000000000000007`), переможця — без запасу, — і цей кандидат входить у нічию; (5) його не відкидає охорона алкогольного класу (#353); (6) сира відповідь запиту коротша за сторінку Algolia (`ALGOLIA_HITS_PER_PAGE`), тож інші варіанти серії не лишились за нею. Будь-яка умова не виконана — `not_found`, як без rescue. Rescue ухвалює рішення не більш ніж раз на `lookupBeer` (`rescueDecided`), спрацьовує лише після остаточної відмови, тож не змінює жоден збіг, прийнятий чинною стадією, і не змінює `normalizeName`, пороги, `dominantCandidate` чи `/match`. Ризик, який лишається: варіант серії з тією самою міцністю, якого Untappd ще не знає, — тоді рядок злінкується з наявним варіантом.
Коли `lookupBeer` завершився б без збігу після `seriesVariantAbvRescue`, останнім працює **initialism & style-abbreviation rescue** (#511) для однотокенних ініціалізмів (`LSD` → `Light Sour Delicious`) і стильових абревіатур (`AIPA` → `American IPA`, `Ipa` → `India Pale Ale`). Rescue читає лише відхилені строгі пули (`refusedStrictPools`, після фільтра цифр #636) і вимагає: (1) відомий скінченний вхідний ABV; (2) жоден відхилений виклик `matchAgainst` не отримав обрізану сторінку (`results.length >= ALGOLIA_HITS_PER_PAGE`) і а явні збіги `identityHits` (`alias_alt`) усіх відхилених викликів разом із явними `alias_alt` об'єднаного пулу (зокрема голими, як `LSD`: пул уже пройшов гейт броварні) дають не більше одного distinct `bid` (дві претензії на різних сторінках неоднозначні так само, як на одній); (3) первинна назва (`identityName`, із збереженням дужкових/кваліфікаторних слів і серійних префіксів — лише знявши градуси Плато, `%` і `alc`/`abv`/`ibu`) збігається з поточною `inputClean = styleNameIdentity(name, breweryNorm)`, утворює один літерний токен завдовжки 3–10 кодових точок Unicode (`/^\p{L}+$/u`) і не належить до `SPEC_LABEL_WORDS`; (4) у пулі немає кандидата з прямою тотожною назвою (`styleNameIdentity` або `candIdent`) відносно `inputClean`, а якщо `matchAgainst` завершився нічиєю (`lastTie !== null`), сам запис переможця в цій нічиї мусить бути розширенням `inputClean`; (5) усі кандидати сумісного алкогольного класу (#353) з іншою чистою назвою формують множину розширень `expansions`, де для слів зі `STYLE_WORDS` або `GENERIC_TYPO_RESCUE_NAMES` дозволено лише скінченний словник розширень `STYLE_ABBR` (`ipa` → `india pale ale`; `apa` → `american pale ale`; `aipa` → `american ipa` / `american india pale ale`; `dipa` → `double`/`imperial` `ipa` / `india pale ale`; `tipa` → `triple ipa` / `triple india pale ale`; `neipa` → `new england ipa` / `new england india pale ale`; інші слова стилів не розширюються), кандидат із кваліфікатором (дужки, квадратні дужки, серійний префікс, як `Light Sour Delicious (Raspberry)`) розширенням не вважається, хіба кваліфікатор — сам вхідний токен (`Light Sour Delicious (LSD)`); для будь-якого токена вимагається рівно один уцілілий після зрізу броварні сирий токен (сира назва приводиться до NFC і ріжеться лише на пробілах і `/`; окремий розділювач-тире чи `|` відкидається, тож `Moczybroda/LSD` і `Moczybroda - LSD` дають `LSD`, а `LSD+`, `LSD +`, `AIPA+` не проходять перевірку) із самих лише літер — великих для ініціалізму (`/^\p{Lu}{3,10}$/u`), будь-якого регістру для стильової абревіатури (`Ipa`), — а для нестильових токенів ще й точний збіг перших кодових точок Unicode токенів `candClean` із тією самою кількістю слів; (6) кожен кандидат із `expansions` має відомий скінченний ABV > 0 (інакше rescue утримується), рівно один distinct `bid` входить у `ABV_TOLERANCE + 1e-9` (запас на округлення double для конкурентів) і має принаймні одне спостереження в межах `ABV_TOLERANCE`, з детермінованим вибором найближчого за ABV спостереження незалежно від порядку запитів (далі більший `rating_count`, більший `global_rating` — відсутнє чи нескінченне число вважається відсутнім, — потім назва пива, броварні, стиль і псевдоніми; цілий запис не серіалізується). Ухвалює рішення не більш ніж раз на `lookupBeer` (`rescueDecided`), не змінює `normalizeName`, `STYLE_WORDS` і `/match`.
Коли `lookupBeer` за чинними стадіями й `initialismRescue` завершився б без збігу, працює термінальний **style-translation rescue** (`styleTranslationRescue`, #843) лише в `lookupBeer` поверх `refusedStrictPools` (без нових пошуків і без змін `normalizeName`, `STYLE_WORDS` та `/match`): через `styleTranslationGroup` у `src/domain/style-identity.ts` вимагає чисту назву без кваліфікаторів (`qualifiedNameIdentity === styleNameIdentity`), де всі сирі залишкові токени мають форму `/^\p{L}+(?:[-\u2010\u2011]\p{L}+)*$/u` (літери або дефісні слова без `+`/`#`/цифр, що відкидає `White+`/`Wit+`) і поелементно складаються в `cleanTokens` і належать одній із двох окремих скінченних груп — `hefeweizen` (`weizen`, `hefeweizen`, `weissbier`, `weissen`, `weizenbier`, `psenicne`, `pszeniczne`, `pszenica`, `pszeniczny`, `psenicny`, а також точна послідовна пара `['hefe', 'weizen']` для `Hefe-Weizen` / `Hefe Weizen` — #1216) або `witbier` (`white`, `wit`, `witbier`, `blanche`, `biale`, `bila`, `bile`); для кандидата формує перевірений перелік форм броварні (`candBreweryNorm`, сумісні `result.brewery_alias` за `breweryAliasesMatch` та `inputBreweryNorm` при `leadingRun(candBreweryNorm, inputBreweryNorm)`, #1216), вимагає відомий скінченний вхідний `abv > 0`, `!refusedTruncatedPage`, не вкорочену ретраями `#271`/`#353` вхідну назву, відсутність прямого збігу в пулі за жодною формою броварні й неоднозначності `alias_alt`/`refusedIdentityBids` (єдиний явний `bid` може бути лише самим переможцем), `!isAlcoholClassMismatch`, `!styleFamiliesContradict`, відомий `abv > 0` у кожного кандидата-відповідника групи та рівно один distinct `bid` у межах `ABV_TOLERANCE` (із конкурентним запасом `1e-9`, належністю до `tie.tied` при нічиї та детермінованим вибором спостереження), ухвалюючи рішення не частіше одного разу на `lookupBeer` (`rescueDecided`).
Також на зовнішньому виклику `lookupBeer` (`!headRetried && !descriptorRetried && !noiseTypoRetried`) після невдачі основних стадій, існуючих термінальних кроків та ретраїв `#271`/`#353` працює **brewery noise-typo rescue** (`breweryNoiseTypoRescue`, #483): через `stripBreweryNoiseTypos` у `normalize.ts` знімає з кожної частини броварні токени поза `BREWERY_NOISE` довжиною `≥ 6` з тим самим початковим символом, які мають до слова з `BREWERY_NOISE` (`length >= 6`) OSA-відстань `1` або OSA `2` зі збереженим скелетом приголосних (`replace(/[aeiou]/g, '')`), за умови що у `normalizeBrewery(cleaned)` лишається щонайменше один токен бренду довжиною `≥ 4`. Спершу без мережі оцінює унікальні за `bid` `seenCandidates`, а за потреби виконує один прохід `lookupBeer` із очищеною броварнею та кешем виконаних запитів (без `bareBrandTarget`, зі згодою алкогольного класу та відомим `result.abv` у межах `ABV_TOLERANCE` або обома `≤ 0.7`, коли вхідний `abv` відомий). `normalizeBrewery`, `cleanSearchQuery` і `/match` не змінюються.
Пошуковий запит enrich'у будується щаблями `searchQueryLadder` (#382, детальніше нижче) над
спільним конвеєром `buildSearchQuery`, вихід якого на широкому щаблі дорівнює `cleanSearchQuery`
(collab-aware: колапсує `COLLAB_SEP`-роздільники, стрипить `BREWERY_NOISE` incl.
`collab`/`collaboration`, дедуплікує — див. «Дедуп пошукового запиту» нижче); у `lookupBeer`
кожна колаб-частина пивоварні ще й розбивається `brewerySearchParts` ДО виклику, щоб не ANDити
обидві пивоварні.
Запит надсилається до Algolia JSON API (індекс `beer`) через `BeerSearch` — **не скрейпиться
HTML-сторінка Untappd-пошуку**. Webshare rotating proxy — fallback, а не первинний шлях:
Algolia-ключі спочатку використовуються напряму; при 401/403 відбувається авто-оновлення ключів
(`extractAlgoliaKeys` з живої сторінки Untappd) і повторна спроба, і лише якщо ключ не змінився —
ретрай через `WEBSHARE_PROXY`. Докладніше — у підсекції «Джерело Algolia» нижче.

Зрізання провідної пивоварні узагальнено (`stripBreweryFromName`): прибирає **суцільний токен-ран пивоварні
будь-де** в назві (не лише провідний префікс) + обрізає залишкові крайові `BREWERY_NOISE`, але ніколи не
зводить назву до порожньої. Застосовується на вхідній і (без змін) кандидатній сторонах `nameKeys`; спільне
для `/match` та enrich. Частково-префіксні випадки (назва несе повнішу фразу пивоварні, ніж поле — `Cydr
Chyliczki`, `Hoppy Hog Family Brewery`) лишаються незматченими (deferred).

**Split-invariant exact-друга-спроба (#169).** Коли звичайна exact-стадія `matchPrepared`
не дала кандидатів (`exacts.length === 0`), запускається друга спроба, що **не довіряє**
межі brewery/name з адаптера: будується об'єднаний нормалізований заголовок
`normalizeName(brewery + ' ' + name)`, кандидати беруться з first-token індексу за **провідним
токеном** заголовка (`candidatesByFirstToken`), і кандидат приймається як **exact**, коли
якийсь його alias пивоварні є **провідним токен-раном** заголовка (`leadingRun`) **і** залишок
після зрізу цієї пивоварні (`stripBreweryFromName`, сортовані токени) дорівнює канонічній назві
кандидата. Це робить exact-матч стійким до того, де адаптер розрізав пивоварню й назву (усі
розбиття `Pastry Mastery / SCHWARZBROT`, включно з порожнім полем пивоварні, сходяться в один
збіг). Гейт сильніший за звичайний (повна пивоварня присутня + рівність назви), тож тут безпечно
приймати **однотокенні** назви (`schwarzbrot`), які звичайний `nameKeys` відкидає. Спрацьовує
лише на промах — exact-кейси, що працюють зараз, не змінюються; заголовки без токенів пивоварні
взагалі (bare-name крамниці) лишаються fuzzy (окремо, #108). Анкорені рядки проходять той самий
вибір за цифрами назви й ABV (нижче, #636) і повертають `source: 'exact'`.

**Ідентичність цифр назви (#636).** `normalizeName` викидає цифри, а `stripSearchNoise` — дужки з роками й
градуси з числом, тож рядки однієї серії (`Juicy Trap #19`/`#20`, `Trappistes Rochefort 6`/`10`,
`Stary Sad 2023`/`2025`) мають рівний нормалізований ключ. Цифри порівнює одна функція
`digitIdentity(input, candidate, context?)` (`src/domain/digit-identity.ts`) над `readNameDigits` сирої назви:
- **тара в кінці назви (#1164):** `stripContainerTail` (`src/domain/normalize.ts`) зрізає кінцеве «число + `ml`/`cl`/`l`»
  без дужок разом із сусіднім `can`/`cans`/`bottle`/`bottles`/`keg` (`Origo - 500 ml can` → `Origo`) — у спільному
  читанні цифр, `stripSearchNoise`, запасному читанні `nameIdentity` і на вході `lookupBeer`. Не зрізаються: об'єм на
  початку (`330ml Do Nieba`) чи в дужках, цілі літри окремо без слова тари (`Vol. 3 L`), хвіст, після якого не лишається
  літери чи цифри. Об'єм лишається в `NameDigits.containerMl`: різні об'єми з обох боків → `different`; тара лише в
  кандидата → не сильніше за `number-fallback`. Серед кандидатів пошуку й матчера та злінкованих рядків у `/enrich` і злитті дублікатів запис із тарою відпадає, якщо є запис
  тієї самої броварні з тією самою назвою без тари і тим самим рівнем збігу цифр (`dropContainerTwins`). Цифри в назві броварні розрізняють броварні. В `alias_alt` тара зрізається, лише коли її об'єм той самий, що в картки. У порятунку одруку в броварні (#407) запис із тарою, чия міцність збіглася, має перевагу над звичайним записом, чия міцність невідома або інша. `beers.name` і наявні ключі не переписуються;
- **читання:** ABV у будь-якому записі (`4'8%`, `5.3 abv`) і обʼєм, приклеєний до одиниці (`0,5l`), не дають
  чисел; градус `N°`/`N*` — окремо (`grades`); рік `19xx/20xx` скрізь, зокрема в дужках і діапазонах, `'26`/`26'`
  → `2026`, а також автономні римські календарні роки `MMX`–`MMXXIX` (`2010`–`2029`, марковані `#`, `no.`, `nr.` читаються як жорсткі числа в `numbers`, а не як рік; #961); `N.0` — версія; ціле 8–14 без маркера (`#`, `no.`, `vol.`, `batch`, порядковий суфікс `st`/`nd`/`rd`/`th`, провідний нуль, `v`) — м'яке;
  решта — жорсткі числа (`#7`, `vol.4`, `002` = `2`, `10th` = `10`); невідомі цифри, приклеєні до слова (`WFP10`), не
  читаються; підтверджені кодові родини нижче розпізнаються й без пробілу;
- **правило:** жорстке число входу, не покрите числом, градусом чи м'яким числом кандидата → `different`
  (`Funky Monkey #2` → `Funky Monkey`); жорстке число **лише кандидата** → `number-fallback` (Untappd дописує партію,
  ювілей, варіант колаборації: `Cucumber Gose` → `10th Anniversary #6: Cucumber Gose`), але `different`, якщо вхід
  має власне непокрите м'яке число чи версію (`Trappistes Rochefort 10` → `6`) або кандидат взагалі не містить літер поза числами (#663: суто цифрові кандидати `21`, `15`); поза чеським контекстом нижче градуси й м'які числа самі не
  розводять, крім випадків, де вони — єдиний носій номера (`KONRAD 12°` → `Konrad Svetlé Výčepní 10`); версії —
  лише з обох боків; роки — рівні множини з обох боків, з одного боку → `year-fallback`;
- **римський номер серії (#896):** окремий токен II–IX (канонічний запис, ≥ 2 літери, регістр будь-який;
  однолітерні `I`, `V`, `X` і XI–XX — ні) покриває жорстке чи м'яке число другого боку з тим самим значенням в
  обидва боки (`Turbo%2` ↔ `TURBO% II`, вхід `Beer II` ↔ кандидат `Beer 2` → `same`), але сам числом свого боку
  не стає: римське без пари (`X II` ↔ `X`) чи з обох боків (`X II` ↔ `X III`) нічого не розводить, а `X 2` ↔
  `X III` → `different`;
- **номерні хмелі (#664):** `HBC`, `BRU`, `NZH`, `YCR`, `PŁ`, `CF` + номер і `Idaho 7` — окремі
  namespace-aware коди хмелю; пробіл/дефіс і провідні нулі не змінюють код. Якщо обидві назви мають
  непорожні різні множини кодів, результат `different`; односторонній список може бути пропущеним
  дескриптором. Польські `2/20`, `3/20`, `5/39` визнаються лише з локальним `EXP`, назвою PolishHops,
  явною броварнею PolishHops відповідного боку або ланцюгом `x`/`&`/`+` до вже підтвердженого хмелю;
  у контекстному порівнянні пари (#1088), якщо одна сторона за цими правилами вже підтвердила `PolishHops:<дріб>`,
  голий той самий дріб парного боку визнається `PolishHops:<дріб>` у межах цієї пари лише за збігом
  оточення (самостійне `readNameDigits` не змінюється). Оточення входження — з кожного боку у вихідній
  назві лексеми до найближчого слова чи дробу включно разом зі знаками між ними (лексема — літери й цифри
  разом, дріб з необов'язковим `EXP` — одна лексема, або один інший непробільний символ; сполучники `&`,
  `+`, `x` пропускаються, а лексема втрачає символи шуму ABV/градусів; край назви обриває ряд; без регістру
  й діакритики). Підтверджені входження власного боку спершу стають у пару з підтвердженими парного боку з
  тим самим оточенням, решта — за значенням; голі входження дробу визнаються, лише якщо їх рівно стільки,
  скільки підтверджених входжень парного боку лишилося після цього, і кожне можна поставити в пару з
  окремим таким входженням із тим самим оточенням; інакше жодне голе входження цього дробу парою не
  визнається, і дати чи партії в будь-якому написанні лишаються звичайними числами.
  Комовий список не переносить цей доказ; невідомі дроби лишаються звичайними числами. Коди не
  утворюються склеюванням тексту після видалення ABV чи градусів;
- **контекстні серії (#664):** у явному контексті Schneider Weisse `TAP` + номер — необов'язковий
  код, але різні непорожні множини з обох боків дають `different`. У контексті Pracownia Piwa `LAB`
  + номер (включно з 8–14), Moersleutel `EL` + номер рецепта, Hop Brook `53M` — жорсткі namespace-aware
  коди: непокритий код входу відхиляється, код лише кандидата дає `number-fallback`. `EL` — рецепт,
  не хміль. Поза підтвердженим контекстом діють звичайні правила читання;
- **число в бренді (#664):** нейтралізується лише точний фрагмент сирого числа всередині
  повного відомого бренду броварні в назві, а не всі рівні числа. Джерела — явні броварні обох боків,
  їхні колабораційні частини та вже доступний каталог; маркований `#N`, дата/дріб чи ABV не маскуються.
  Для явного Sir James провідний `101` дозволено пропустити лише перед підтвердженими назвами Mojito,
  Ginger Mule, Spritz, Passionfruit Martini, Pink G&T. `Duvel 6.66` зберігає число як частину назви:
  рівність із ABV не робить його шумом;
- **чеський контекст (#665):** сирі назви та опційні стилі обох боків дають `different`, якщо
  в обох назвах є по одному однозначному явному цілому градусу `N°`/`N*` у межах 7–20, значення різні,
  хоча б один стиль позитивно підтверджує чеський лагер і жодна назва/стиль не має ale-маркерів за `isAleStyle` (зокрема спостережений польський маркер пшеничного пива `pszeniczne`).
  Позитивний стиль — Czech/Bohemian разом із Lager/Pils/Pilsner або Ležák разом із Světlý/Světlé/Tmavý/Polotmavé
  після `baseNormalize`; самі Lager/Pils чи країна броварні недостатні. Повторення рівного градуса й записи
  `12°`/`12,0°`/`12.0°` рівнозначні. Дробовий, відсутній чи неоднозначний градус не додає нового veto;
  відсутність стилю з обох боків і виклик без контексту зберігають старі правила.
- **рівні:** `same` > `year-fallback` > `number-fallback` > `different`.

Застосування: **точна стадія** відкидає `different`; вхід без року бере серед `same` ∪ `year-fallback` ABV, інакше
найновіший `id` (як для вінтажів), вхід з роком — `same`, інакше `year-fallback`; `number-fallback` — лише коли обидві
групи порожні; усі `different` → `null` без fuzzy. **Fuzzy-стадія** відкидає найкращий результат `different`.
Суперечливий чеський градус відсіюється **до** формування normalized/anchored exact-пулу та вибору fuzzy-переможця.
Коли цей veto прибрав релевантний exact/anchor-кандидат або результат вище fuzzy-порога, fuzzy вибирає лише
кандидата з позитивним однозначним підтвердженням вхідного градуса: рівним явним градусом або чинним м'яким числом.
ABV, рік, версія, жорсткий номер партії чи сама відсутність суперечності не є цим доказом. Без підтвердженого
кандидата — промах. Інші цифрові відмови зберігають попередній порядок; початковий brewery-пул визначає бюджет
повного fallback, індекс не перебудовується для кожного входу. Каталог/кеш та production ingest/cleanup читають
стиль із того самого SQL-рядка; уже відомий стиль входу передається без нового збагачення.

**`lookupBeer`** прибирає кандидатів `different` до будь-якої стадії, `year-fallback` — коли в тому самому ряді
(та сама назва без цифр у тієї самої броварні кандидата) є валідний за стилем та алкогольним класом кандидат
рівня `same`, який не суперечить вхідному `abv` і не поступається цьому `year-fallback` за підтвердженням `abv`
(#985), а `number-fallback` — коли є кращий рівень того самого ряду
(нерозфільтрований список лишається доказом у `not_found.candidates`). **`/enrich/*`** обирає рядок пари лише серед
`same` > `year-fallback` (найстаріший у рівні): у цей рядок пишеться bid картки, тож `number-fallback` став би
ідентичністю чужого номера — картка без номера отримує свою сироту. **Сироти:** `ensureOrphan` порівнює рівних (тексти крана) — сумісні, якщо
жоден бік не `different`; резолвлення сироти за bid (`upsertBeerByBid`) приймає лише `same`/`year-fallback` — рядок
зберігає текст крана (#618), тож `number-fallback` став би ідентичністю назавжди.
Ці порівняння використовують сирі назви, вже відомі стилі та сирі броварні обох рядків;
контекстний виклик перечитує ці назви. Підготовлений каталог передає свої відомі числові бренди й
оновлює їх при додаванні рядка; інші шляхи використовують лише вже доступний контекст, без нового
запиту чи кешу всередині предиката. Peer-порівняння міняє обидві ролі разом і зберігає спільний каталог.
Пошукові retries зберігають оригінальні цифри й сире ім'я для ale-контрдоказу. Веб-фолбек має стиль сироти,
але не вигадує стиль Brave-кандидата: для допустимого кандидата з конфліктом явних градусів стиль перевіряється за точним bid в Algolia перед прийняттям. Authoritative bid, людські піни й пам'ять підтверджених злиттів не переоцінюються.
**Веб-фолбек** (#139) відхиляє кандидата `different` як `reject:digits` до гейту назви; **`dedupeBreweryAliases`**
не зливає сироту з канонічним рядком, якщо цифри `different`. Поза правилом свідомо лишаються: групування
неприв'язаних кранів у `/newbeers` (лише показ) і `cleanup-polluted-ontap`, який зливає за результатом матчера
(`number-fallback` дає там `exact`, як і при інжесті).

**Назви кранів лише зі стилю (#663).** Коли назва крана складається виключно зі стильових слів, градусів,
спец-позначок чи шуму (`Pils 12°`, `Stout`, `IPA 13,5°`, `LAGER 10.5°`), `normalizeName` згортає її в порожній
рядок `''`. Усі пива броварні в базі при цьому розділяють нормалізовану пару `(brewery, '')`, що створювало ризик
хибного лінкування на випадкове пиво тієї ж броварні. Захист побудовано на трьох рівнях:
- **Ідентичність стилю (`styleNameIdentity`).** `baseNormalize(stripSearchNoise(rawName))` з обов'язковим
  відрізанням відлуння пивоварні (`stripBreweryFromName`).
- **Гейт точного матчингу (`matchPrepared`).** Якщо `normalized_name === ''`, кандидати точного збігу
  допускаються лише за умови абсолютної рівності `styleNameIdentity(tap.name, tap.brewery) === styleNameIdentity(cand.name, cand.brewery)`
  **та** сумісності за ABV у межах `ABV_TOLERANCE` (якщо обидва мають ABV). Це зберігає легітимні флагманські лінки
  (`Zakładowy Pils`, `Trzech Kumpli Weizen`, `Zwierzyniec Pils`), блокуючи випадкові збіги на чужі стилі броварні.
- **Повна заборона fuzzy-матчингу.** Якщо `normalizeName(name) === ''`, перехід у fuzzy-стадію категорично
  заборонений (`return null` без виклику `Searcher`).
- **Ізоляція сиріт (`ensureOrphan`, `resolvableOrphan`, `ensureBeerRow`).** Сироти та рядки з порожнім
  `normalized_name` вважаються сумісними лише тоді, коли їхні непорожні `styleNameIdentity` збігаються
  (а при порожній ідентичності стилю, напр. суто градусні назви `10°` / `12°`, вимагається точний збіг назви)
  **та** їхні ABV сумісні у межах `ABV_TOLERANCE` (якщо обидва відомі). Картка крамниці чи кран одного стилю
  (`Stout`) чи іншої міцності (`Lager 7.5%` проти `4.0%`) ніколи не бере рядок чи сироту іншого стилю або іншого ABV.

**Суперечність стильових родин (#1064).** `normalizeName` викидає стильові слова, тож назва «бренд + стиль» згортається
до бренду: `WRCLW Pils`, `WRCLW Stout` і `WRCLW Baltic Porter Nitro` (без `porter`) отримують ключ `wrclw` / `wrclw baltic
nitro`, і точна стадія брала рядок із більшим id, а fuzzy — підмножину з оцінкою 1.0. Предикат
`styleFamiliesContradict` (`src/domain/style-veto.ts`) читає лише **назви** обох боків: токени
`baseNormalize(stripSearchNoise(name))` без відлуння броварні; множина родин — кожне правило `FAMILY_RULES`
(`style-family.ts`), ключове слово якого є цілим токеном (Pale Ale — `apa` або `pale` + `ale`; `india` + `pale` + `ale` —
IPA; Sour лише від `pastry` поряд з IPA/Stout/Porter не рахується). Суперечність — обидві множини непорожні й не
перетинаються; назва без стильового слова не є доказом. Стилі рядків (`style` крана чи Untappd) предикат не читає: на
прод-зліпку 2026-12-08 підстановка стилю відкидала справжні лінки (`Kriek`, `Califia`, `MC Farmer`). Вето стоїть там
само, де фільтр цифр #636: точна, анкорна й fuzzy-стадії `matchPrepared`; фільтр кандидатів `lookupBeer` (бік входу —
початкова назва `identityName`, не скорочена ретраями); веб-фолбек (`reject:style-family`, до гейту назви);
`ensureOrphan`, резолвлення сироти за bid, вибір рядка пари в `/enrich/*` (`findBeerRow`) і `dedupeBreweryAliases`. Якщо вето відкинуло хоч одного кандидата, у
exact, anchored, fuzzy, `lookupBeer`, сирітах і рядках пари `/enrich/*` лишаються лише кандидати зі спільною з входом родиною: відмова одному сусідові
не доводить сусіда без стильового слова (правило #665 для градусів). Людські піни, пам'ять злиттів і authoritative bid
не переоцінюються. Пиво однієї родини (Pils ↔ Lager, IPA ↔ Double IPA) вето не розрізняє (#1068).

**Гейтинг сильних заяв.** Fuzzy-кандидат відхиляється, якщо нормалізована назва
розходиться з інпутом по контентних токенах (різні смакові варіанти одного базового
пива — fuzzy-покриття токенів, тож відмінки/опечатки лишаються матчем). `is_drunk` і
`user_rating` проставляються **лише для exact-матчів** (key-перетин рахується exact).
Fuzzy-матч дає `matched_beer` (глобальний рейтинг); якщо пиво при цьому є в drunk-set —
`drunk_uncertain: true` (ймовірно випите, без певності); `is_drunk` і `user_rating`
залишаються `false`/`null`. Звідси інваріант, на який спирається розширення:
`drunk_uncertain` ніколи не приходить без `source: 'fuzzy'`.

**Brewery-gate як first-token індекс (продуктивність).** Гейт по пивоварні
(`breweryAliasesMatch`) зводиться до `tokenPrefix` — коротший список токенів має бути
провідним префіксом довшого, отже два аліаси збігаються лише за рівних **перших токенів**.
Тому `PreparedCatalog` будує індекс `перший-токен-аліаса → рядки` (один прохід по каталогу)
і `breweryCandidates(inputAliases)` бере кандидатів з бакета замість лінійного скану всього
каталогу — результат множинно-рівний повному `filter(breweryAliasesMatch)`. `matchPrepared`
рахує цей набір **раз** на вхідне пиво й перевикористовує його для exact-стадії та fuzzy-пулу.
Без індексу батч 166 пив × каталог ~29k робив скан двічі на пиво (~10 с, впирався в таймаут);
з індексом — ~2 с.

Повнокаталожний fuzzy-fallback (порожній бакет пивоварні) обмежений **бюджетом на запит**
(`FULL_FALLBACK_BUDGET`, дефолт 20): кожен такий айтем коштує ~89 мс на ~30k рядків, тож без
ліміту одна «сміттєва» сторінка (200 пив) спалила б ~18 с CPU у спільному event-loop (#279).
Айтеми понад бюджет повертають `matched_beer: null` (лишаються ⚪); бакетований fuzzy не
лімітується. Статистика (`attempts`/`hits`/`budgetSkipped`) логується `info` на кожен `/match`.

**Curated brewery-aliases (#202).** Поверх токен-префіксного гейта `breweryAliases()`
розширює набір аліасів на **один хоп** зі скінченного, вручну-курованого списку пар
нормалізованих форм пивоварень (`src/domain/brewery-aliases.ts`): напр. `nepomucen`↔`nepo`,
`umanpivo`↔`уманьпиво`, `grimbergen`↔`alken maes`, `starkaft`↔`starkraft`, `x mark`↔`united dutch breweries`. Пари **симетричні й
нетранзитивні**: розширення **hub-aware** — вузол-хаб (≥2 партнери, як `kasteel vanhonsebrouck`)
розкривається в усі свої спиці, але спиця НЕ додає хаб, тож дві спиці не успадковують спільний
аліас хаба й не матчаться між собою (`van honsebrouck` ≠ `bacchus`). Реальний матч завжди має
Untappd-канон (хаб) на одному боці, тож спиця магазину збігається з хабом за власним токеном.
Виняток — явно дозволені typo/rebrand family hubs (`nepo`): їхні спиці можуть спільно додавати
хаб, бо це форми того самого бренду (`nepomucen`, `napomucen`, `nepo`), а не різні бренди.
Розширення лише **ширшає пул кандидатів гейта** — стадія назви (key-перетин / fuzzy ≥0.85 із
`nameTokensDiverge`) усе одно має пройти, тож FP-ризик низький. Жодного загального/fuzzy-матчингу
пивоварень; список росте лише з підтверджених тріажем промахів (див. `docs/debug-orphan-matching.md`).
Обидва місця використання (`matchPrepared`, `lookupBeer`) успадковують розширення через `breweryAliases()`.
Перед нормалізацією brewery-label вузько прибирається Unicode-superscript число, приклеєне
до кінця токена (`Nepomucen⁸` → `Nepomucen`): це footnote-артефакт крамниці, не числова
частина бренду; ASCII-цифри на кшталт `Studio54` цим правилом не зачіпаються (#427).

**Сила збігу пивоварні (enrich, `lookupBeer`).** Stage-1 розрізняє **strict** (провідний-префікс
`breweryAliasesMatch` — повний шлях назви, включно з fuzzy ≥0.85) та **relaxed** збіг пивоварні:
порожня вхідна пивоварня (#149, гейт оминається) або вхідний аліас як **непровідний** суцільний
токен-підсписок аліаса кандидата (#120, `breweryAliasContained`).  Relaxed-збіг матчиться **лише на
точну назву** — перетин name-keys АБО точна рівність нормалізованих назв — і **ніколи** на
наближений fuzzy (≥0.85, але <1.0). Якщо вхідна броварня порожня (#405), exact name-key перетин
обчислюється як `nameKeys(name, r.brewery_name)` (зрізається броварня кандидата з повної назви),
а для однотокенних назв exact-перевірка приймає кандидата, якщо `stripBreweryFromName` зрізав
хоча б один токен і залишок точно дорівнює назві пива кандидата. Strict-шлях незмінний. (`/match`-каталог поки не зачеплено.)

**Confirmation-only typo rescue (#407, лише enrich `lookupBeer`).** Якщо один конкретний
непорожній список результатів уже пройшов усі звичайні стадії без матчу, lookup може прийняти
рівно один distinct `bid` із **буквально рівною `baseNormalize`-назвою** — основною назвою кандидата
або одним елементом його `alias_alt` (#1128), — якщо прямі
`normalizeBrewery`-ярлики відрізняються рівно одним вирівняним токеном довжиною ≥5 на
Levenshtein 1–2. Коротший brewery-label мусить бути провідним токен-префіксом довшого;
дозволені лише хвостові дескриптори, не внутрішні вставки. Кандидат не повинен мати strict,
relaxed, native/identity-alias чи brand evidence. Два exact-name `bid` завжди лишаються
невизначеними незалежно від rank або ABV, і так само у змішаній множині (один `bid` за основною
назвою, інший — за `alias_alt`); відомий несумісний ABV блокує rescue, а generic
однотокенні назви (`IPA`, `Pils`, `Hell` тощо) вимагають двох відомих сумісних ABV. Збіг **лише через
`alias_alt`** (жоден результат цього `bid` не збігся основною назвою) вимагає назви щонайменше з двох
токенів і двох відомих сумісних ABV: вхідний ABV відомий, а в кожного результату цього `bid` ABV відомий,
`> 0` і в межах допуску; однотокенна назва через `alias_alt` не рятується ніколи, бо `alias_alt` несе
голі стильові слова, бренди й числа.
Це підтвердження вже повернутого кандидата: воно не розширює query, не запускається на
нульових результатах, не додає fuzzy name matching і не змінює canonical/curated brewery gate.

**Upstream identity evidence (#427).** Algolia `SearchResult` зберігає опційні масиви
`brewery_alias` та `alias_alt`; legacy HTML search може їх не мати. `alias_alt` обходить
brewery-гейт лише коли один його елемент дорівнює **повній** нормалізованій ідентичності
`<вхідна brewery/brand форма> + <повна вхідна назва>`. Порівняння проводиться як над базовою
формою, так і після зрізу провідних дескрипторів пивоварні (`BREWERY_NOISE`, #501), а вхідні ідентичності додатково поповнюються
багатотокенними `COLLAB_SEP`-сторонами назви для випадків колабів у назві або порожньої броварні (#401).
Якщо назва кандидата містить кому, а Algolia розбила `alias_alt` на кілька елементів по цій комі (#751),
`lookupBeer` окремо перевіряє з'єднану комою альтернативну назву як **ідентичність конкретного пива**:
нормалізовані повні назви вхідного й кандидатного пива мають збігатися й мати щонайменше два токени,
а з'єднане вікно сусідніх елементів `alias_alt` (щонайменше стільки елементів, скільки частин назви кандидата
розділено комою; додаткових не більше, ніж ком у вхідній назві броварні) після базової нормалізації має закінчуватися повною базово-нормалізованою
назвою кандидата; залишковий префікс, нормалізований як броварня, має дорівнювати вхідній броварні.
Потрібен один distinct `bid`; відоме суперечливе ABV або алкогольний клас у будь-якому такому рядку
блокує цей збіг, але не інші незалежні докази.
Частина `alias_alt` ніколи не стає загальним аліасом броварні.
Голий alias назви пива недостатній: `Magic Road Dżemer` доводить конкретну колаборацію, але не створює
глобального alias `Magic Road` ↔ `Sadyba`. `brewery_alias` утворює окремий native-alias pool, не поповнює
курований граф і не успадковує Algolia rank-1: exact/near-name кандидати мають дати один
унікальний результат; при множині правило залежить від того, **яким** доказом побудований
пул. На **точному** ключі (identity-аліаси, native name-keys, brand-remainder) виграє рівно
один кандидат у `ABV_TOLERANCE` — ABV там розділяє вінтажі одного пива. На **наближеному**
near-name пулі (#487) ABV більше не обирає: рішення ухвалює домінування за `rating_count`, а
ABV лише накладає вето. Виняток: стара поведінка (вибір рівно одним кандидатом у
`ABV_TOLERANCE`, як на точному ключі) лишається за двох незалежних умов — **один кандидат** у
топ-скорі (вибирати нема між чим, тож `FLAGSHIP_MIN_RATINGS` до нього взагалі не застосовується)
або **жоден кандидат не несе `rating_count`** (транспорт без popularity-сигналу — legacy
`htmlSearch`-relay, web-фолбек — не можна лишати ще й без ABV). Ще один виняток — **варіанти однієї
серії** `<голова>: <хвіст>`, чия голова дослівно є назвою з крана (#964): на нічиїй, яку не розв'язали
ні домінування, ні інші рятівні кроки, ABV обирає рівно один варіант цієї серії (умови — у абзаці
series-variant ABV rescue поруч із #746).
Термінальна флагман-стадія (#487, нижче) такого фолбека **не має** — вона нова, попередньої
ABV-поведінки в неї немає, тож без `rating_count` вона просто не спрацьовує. Canonical/curated
strict semantics незмінні.

**Web-фолбек на 0 кандидатів (#139).** Коли Untappd/Algolia повертає **нуль** кандидатів (справжнє
занулення запиту, а не відхилення реальних кандидатів матчером) — після застосовних пошукових ретраїв #271/#353/#664 —
сервер може резолвити канонічну сторінку пива через **Brave Search API** (запит обмежений
`site:untappd.com`) і перепрогнати цього кандидата через строгий gate. Механізм суто **серверний**
(`lookupWithFallback` обгортає `lookupBeer` у двох точках: cron `enrichOneOrphan` і client-relay
`/enrich/result`), тож браузерне розширення **не змінюється**. Увімкнено лише за наявності
`BRAVE_API_KEY`; без нього — нуль змін поведінки.
- **Gate (refined B1):** strict-збіг пивоварні **обов'язковий завжди**; далі — АБО проходить звичайний
  name-gate (одномовні: переставлені/переспецифіковані назви), АБО є перекриття розрізняльних токенів
  (`hasLongSharedToken`, перевіряється в обох напрямках — fast-fuzzy напрямлений — щоб крос-мовні
  `cynamon`≈`cinnamon` корробурували) **І** ABV у толерансі. ABV сам по собі **ніколи** не достатній
  (інакше пиво тієї ж броварні з іншою назвою хибно лінкувалось би — кейс Artezan «Święty Spokój»).
- **Стиль при конфлікті явних градусів (#665):** лише кандидат, який інакше проходить exact/name або token-overlap гейт, з різними однозначними явними цілими градусами 7–20 в обох сирих назвах і без відомого ale-маркера потребує додаткової перевірки. Algolia `hydrateByBid` має підтвердити точний bid; для search-only адаптера береться лише результат із тим самим bid, ніколи перший сторонній. Непорожній стиль повторно проходить спільний гейт цифр; Czech Lager може відхилити чужий градус, підтверджений ale/не-чеський стиль зберігає м'які градуси. Відсутній запис/стиль, чужий bid або помилка дає `reject:style`, не прийняття. Той самий запис постачає ABV для token-overlap без другого запиту; якщо поле порожнє, уже відомий ABV цього кандидата зберігається, а коли обидва невідомі — ABV не корробурує; перевірені style/ABV передаються в результат. Невідомий стиль не є доказом відсутності пива. Quota Brave та cooldown залишаються за витраченим веб-запитом.
- **Гідрація ABV:** Brave **не віддає ABV** у відповіді, тож єдине джерело — Algolia-by-name
  (`hydrateAbv`) або той самий перевірений by-bid запис у гілці конфлікту градусів. Наслідок: крос-мовна гілка не спрацьовує для пив, у яких **наш** ABV невідомий.
- **Дедуплікація:** Brave повертає `/photos`-підсторінки з тим самим bid, що й канонічна сторінка →
  парсер лишає перше входження (канонічна сторінка ранжується вище).
- **Захист витрат:** денний cap (`WEB_SEARCH_DAILY_CAP`, дефолт 30) за **UTC-датою**
  (таблиця `web_search_quota(day, count)`, v20), плюс per-beer 30-денний кулдаун
  (`beers.web_tried_at`). Бюджет Brave Free — $5 кредитів на місяць за ціною $5.00/1000 запитів,
  тобто 1000 запитів/місяць; 30/добу обмежує будь-яке 31-денне вікно 930 запитами незалежно від дати
  скидання кредитів. Ліміт 1 req/s дотримується серіалізацією викликів усередині резолвера
  (спільний gate + 8-секундний таймаут запиту, щоб зависання не блокувало чергу).
- **Придатність (метровані виклики, #351):** пиво, чий рядок `enrich_failures` має
  `review_class` з `not_a_beer`/`unidentifiable`/`parser_bug`/`not_on_untappd` **або** непорожній `retired_at`,
  у web-фолбек **не потрапляє взагалі** (`isWebFallbackBlocked`). Перевірка виконується
  **першою** — до кулдауну і до квоти — і є безкоштовною: ані запиту, ані штампа
  `web_tried_at`, щоб після фікса парсера пиво поверталось у чергу наступним тіком крона,
  а не через 30 днів. Безкоштовний Algolia-ретрай для цих класів працює як раніше.
  Правило діє і на client-relay `/enrich/result`, який не проходить через
  `listLookupCandidates` і раніше не фільтрувався навіть за термінальними вердиктами.
- **Спостережуваність (#351):** кожен **витрачений** виклик пише один `info`-рядок
  `web-fallback call` (`beerId`, `brewery`, `name`, `results`, `verdict` =
  `matched`/`rejected`/`no-candidates`/`error`, `matchedBid`, `rejected[]` зі стадією гейта
  `reject:brewery`/`reject:digits`/`reject:name-token`/`reject:abv`/`reject:style` та парою `inputAbv`/`candAbv`).
  Пропуски (`review-class`, `cooldown`, `quota`) — `debug`-рядок `web-fallback skipped`
  з полем `reason`. Логуються лише **оцінені** кандидати: цикл виходить на першому
  прийнятому. Виняток резолвера теж лишає рядок (`verdict: error`) і пробрасується далі —
  інваріант «одна витрачена одиниця = один рядок» тримається без дірок.

**Brand-as-beer-name (#138B).** Якщо кандидат провалює і strict, і relaxed гейт пивоварні, але вхідна
пивоварня (бренд на полиці) є суцільним токен-підсписком **назви пива** кандидата (Untappd веде пиво під
материнською компанією — `Murphy's` → `Heineken Ireland — Murphy's Irish Stout`), він матчиться **лише** на
точний перетин name-keys, порахованих із вхідної назви **без зрізання пивоварні** (`nameKeys(name, '')` — бренд
лишається в ключі). Бренд-в-назві гейт обовʼязковий: без нього дві неповʼязані пивоварні зі спільною назвою
пива матчились би лише за назвою. Ніколи fuzzy; оцінюється після strict/relaxed (реальний збіг пивоварні завжди виграє).
Додатковий exact-remainder шлях (#427) покриває shelf-brand навіть коли relaxed-гейт уже
пройшов: якщо нормалізована назва кандидата починається повним вхідним brand alias, залишок
після цього **провідного** токен-рану мусить точно дорівнювати повній нормалізованій вхідній
назві (`Leffe / Ruby` ↔ `Leffe Ruby`, `CRAFT / STAR Double Stout` ↔
`Craft Star - Double Stout`). Жодного fuzzy/token-overlap; множина exact-remainder кандидатів
приймається лише за тим самим unique/ABV правилом native-alias pool.
Двосторонній swapped-brand rescue (#405): якщо броварня і назва пива переплутані місцями
(вхідна броварня взаємно покриває всі токени назви пива кандидата, а вхідна назва взаємно покриває броварню
кандидата через `swappedBrandNameScore`), кандидат оцінюється у `brandPool` і приймається лише за
наявності суворого підтвердження ABV (`abv != null` та `Math.abs(r.abv - abv) <= ABV_TOLERANCE`) для
єдиного сумісного кандидата.

**Флагман на голому бренді (#487).** Термінальна стадія `lookupBeer`, після всіх інших — включно з
точним typo-rescue назви, який інакше вона б випереджала: спрацьовує
лише коли **нормалізована ціль назви не несе нічого понад бренд** вхідної броварні (умова стоїть на
цілі, яку порівнюють стадії, а не на сирій назві — для `Kronenbourg 1664` цифри переживають
`baseNormalize`, тож `isBareBrandName` з #306 цей випадок не описує). Тоді береться найсильніший
непорожній пул у наявному порядку (strict → relaxed → native → brand, **без змішування**) і
матчиться кандидат, що домінує за `rating_count`: щонайменше `DOMINANCE_RATIO` (5×) над другим
місцем і не менше `FLAGSHIP_MIN_RATINGS` (1000) власних оцінок. ABV — **вето, не селектор**:
суперечність у толерансі скасовує матч і **не** передає рішення другому місцю. Інакше — сирота.
Стадія термінальна за побудовою — вона виконується останньою з усіх, typo-rescue включно, — тож не
може змінити жоден наявний матч, лише перетворити сироту на матч (`Blue Moon` → `Belgian White`, `Pilsner Urquell`, `Primátor Weizen`). Порогові значення
виміряні: правильні флагмани лежать на 5.89×–326×, монетки — на 1.09×–2.45×, між ними порожньо.

#### `POST /mcp` — MCP-сервер для агентів

Той самий матчинг, що й `/match`, але як MCP-тула для AI-агентів (Claude Code,
Codex CLI). Транспорт — streamable HTTP на `@modelcontextprotocol/sdk`
(`WebStandardStreamableHTTPServerTransport`), **stateless**
(`sessionIdGenerator: undefined`) і `enableJsonResponse: true`. Чому саме так:
сесія живе в пам'яті процесу, а процес перезапускається на кожному деплої — клієнт,
що тримає session id, діставав би `404` на наступному виклику замість прозорого
реконекту; а другий довгоживучий шлях крізь cloudflared — це рівно #124.

Обробляється **тільки POST** (`app.post`, не `app.all`). Будь-який інший метод
(`GET`, `DELETE`) → `405 {"error":"method_not_allowed"}`; SSE-стрім не
відкривається ніколи. Причина не косметична: `enableJsonResponse` керує лише
відповідями на POST і GET не гейтить, тож `app.all` пустив би GET (який MCP-клієнти
пробують рутинно) у SSE-гілку SDK — довгоживучий стрім із увімкненим за замовчуванням
keep-alive-таймером, якому тут ніхто не робить `close()`. Автентифікація стоїть на
**шляху**, а не на методі, тож запит без токена дістає `401` раніше, ніж `405`.

Авторизація **обов'язкова** (`authMiddleware`, той самий, що на `/enrich/*`),
анонімного шляху немає — на відміну від `/match` (#245). Невалідний або відсутній
токен → `401 {"error":"unauthorized"}`. Причина не безпекова: анонімна відповідь має `is_drunk: false`
на кожній позиції, і агент переказує це як «ти нічого з цього не пив». У розширенні
⚪ візуально відрізняється від ⭐, у переказаному тексті ця різниця зникає повністю.
Ліміт тіла — `MATCH_BODY_LIMIT_BYTES` (**256 KiB**, той самий, що в `/match`),
змонтований **перед** автентифікацією: завелике тіло дає
`413 {"error":"payload_too_large"}` ще до будь-якого lookup'у токена.

На рукостисканні (`initialize`) сервер представляється іменем `warsaw-beer` і версією
`1.0.0` (`MCP_SERVER_NAME`/`MCP_SERVER_VERSION` у `src/api/mcp/server.ts`) — саме це ім'я
клієнт показує у своєму списку MCP-серверів.

Рівно одна тула — `match_beers`. Вхід: `beers: [{ brewery, name, abv? }]`, від 1 до
200 елементів; `brewery` і `name` обов'язкові обидва (спільна zod-схема з `/match`,
`src/api/match-input.ts` — один опис лімітів на два call-site'и).

**Вихід** (`structuredContent`; плюс текстове дзеркало того самого для клієнтів, які
показують лише текст):
```json
{
  "profile": {
    "checkins_known": 0,
    "untappd_had_known": 0,
    "latest_checkin_at": null,
    "drunk_set_empty": true
  },
  "results": [
    {
      "input": { "brewery": "string", "name": "string" },
      "status": "not_drunk",
      "confidence": "exact",
      "beer": {
        "name": "...",
        "brewery": "...",
        "rating_global": 4.1,
        "untappd_url": "https://untappd.com/beer/12345"
      },
      "your_rating": null
    }
  ]
}
```
`profile` — доказ, на якому стоїть кожна персональна заява у відповіді: скільки
чекінів і скільки `untappd_had` відомо, коли був останній чекін і чи порожній
drunk-set. `drunk_set_empty` рахується **не** з `checkins_known === 0`: чекін із
`beer_id IS NULL` (так і не зматчений на каталог) додає до `checkins_known`, але в
drunk-set не дає нічого, тож ці двоє можуть розходитись. `confidence` —
`exact`/`fuzzy`/`null` (нема збігу); `your_rating` віддається лише для
exact-матчів, як і в `/match`. `beer.untappd_url` будується з `beers.untappd_id`,
ніколи з `match_links.untappd_beer_id` (§5.2).

**Шість статусів** — і що саме кожен стверджує:

| Статус | Заява |
|--------|-------|
| `drunk` | exact-збіг, і пиво в drunk-set (`checkins ∪ untappd_had`) — випите напевно |
| `probably_drunk` | fuzzy-збіг, і пиво в drunk-set — ймовірно випите, без певності; особиста оцінка тут не віддається |
| `not_drunk` | збіг є, пива в drunk-set немає — **і drunk-set непорожній** |
| `unknown` | збіг є, але про питі цим користувачем пива не відомо **нічого** (drunk-set порожній) — це не «не пив», а «нема звідки знати» |
| `not_in_catalog` | позицію пройшли всі стадії, які до неї застосовні, і збігу нема |
| `not_searched` | бюджетований повнокаталожний fuzzy-пошук для цієї позиції **не запускався** |

Два розрізнення тут несучі. **`not_in_catalog` ≠ `not_searched`**: повнокаталожний
fuzzy-фолбек має бюджет `FULL_FALLBACK_BUDGET` (20 позицій на запит), і позиції за
бюджетом лишаються непереглянутими. У повний каталог позиція падає лише тоді, коли
жодна броварня каталогу не збіглася з вхідною (інакше fuzzy йде по бакету броварні й
бюджету не потребує). `not_searched` **не** означає «ми на це не дивилися взагалі»:
exact-стадії відпрацювали й промахнулись — пропущено саме повнокаталожний fuzzy, тож
промах тут не є свідченням, що пива в каталозі нема. Агент, який зіллє ці два
статуси, ствердить факт про дані, яких ніхто не переглядав. Друге розрізнення —
**`not_drunk` → `unknown` при порожньому drunk-set**: «ти це не пив» — заява про
людину, і порожній drunk-set її не підтримує; каталожна половина відповіді при цьому
не міняється.

Помилка виконання тули приходить як **HTTP 200 із JSON-RPC `result`, усередині якого
`isError: true`** — а не як JSON-RPC `error`: SDK ловить кинуту в хендлері
`tools/call` помилку й повертає її звичайною відповіддю (закріплено тестом у
`src/api/routes/mcp.test.ts`). **Той самий шлях бере й невалідний вхід** — порожній
`beers`, більш ніж 200 елементів, відсутнє поле: SDK валідує аргументи всередині того
самого `try` і кидає `McpError(InvalidParams)`, який не є єдиним кодом, що
перекидається протоколом, тож клієнт отримує `200` + `result.isError: true` з текстом
`MCP error -32602: Input validation error…`. Тобто `/mcp`, на відміну від `/match`,
**не** відповідає `400` на невалідне тіло — шукати такий код у логах марно (перевірено
живою пробою на всіх трьох формах невалідного входу). Виняток один — перевищення ліміту
тіла: його ловить `payloadBodyLimit` ще до SDK, тож воно приходить як HTTP-413, поза
JSON-RPC-формою.

Облік для звіту (`api_usage.mcp_requests`/`mcp_beers`, §3.16) інкрементується **в
хендлері тули**, а не в route: через той самий route ходять `initialize` і
`tools/list`, а рукостискання — не матчинг.

Клієнти: Claude Code (`claude mcp add --transport http … --header "Authorization:
Bearer <token>"`) і Codex CLI (`bearer_token_env_var`). Токен — той самий, що й для
браузерного розширення (`/extension`); окремого токена для MCP немає. claude.ai
(веб/десктоп) **не** підтримується: custom connectors там поля для статичного
заголовка не мають узагалі, лише OAuth Client ID/Secret. Інструкція для користувача —
`docs/mcp-uk.md` (публікується на GitHub Pages).

#### `POST /enrich/candidates` / `POST /enrich/result` — client-relay Untappd enrichment

Auth like `/match`. `/enrich/candidates` приймає `{beers:[{brewery,name}]}` (+ опційний
`bid` на кожному пиві, #384 — лише перевіряє суперечність зі збереженим лінком, гейт
далі верифікує), апсертить кожне нове пиво як orphan (`untappd_id` NULL) і повертає
`{candidates:[{brewery,name,eligible,linked?,algolia,algoliaNarrow?}]}`, де `eligible` = backoff-due
(`isEligible`) і **не** `not_a_beer`, та (пиво ще orphan **або** — #384 — воно вже лінковане,
але надісланий `bid` суперечить збереженому і той лінк не `curated`/`checkin` — нижче).
Опційне `linked: true` означає, що вибраний рядок уже має несуперечливий Untappd ID;
воно приходить лише з `eligible: false`, без активного `not_a_beer` чи disposition.
Клієнт із кешованою сиротою тоді повторює `/match` одним пакетом для таких карток
і замінює запис у кеші лише якщо відповідь містить ID і старий запис досі актуальний.
Якщо перевірка не вдалася, попередній бейдж лишається. Старі клієнти ігнорують поле.

**Токен установки (#923 §2.5) — лише читання.** Для `principal.kind === 'install'`
`/enrich/candidates` шукає рядок картки тим самим ланцюжком (аліас → пара нормалізованих назв →
цифри, `findBeerRow`), але **нічого не пише**: ні сироти, ні фактів (`fillOrphanFacts`), ні
ре-арму. Картка без рядка → `eligible: true` без `linked`; з рядком — та сама формула
придатності. `bid` картки відкидається: `resolveByBid` перевіряє лише броварню, а установку не
прив'язано до людини.

**`/enrich/result` для токена установки — перевірка, лише позитивний запис.** Гілка
`installEnrichResult` (`src/api/routes/enrich.ts`); Telegram-шлях не змінено.
1. Лише форма `algolia`: `html` → `400 { error: "algolia_required" }`. `bid`/`bidSlug`/`brand`
   ігноруються.
2. Ліміт — 200 прийнятих викликів на установку за варшавську добу (сума
   `install_usage_daily.enrich_results` по всіх `shop`; `shop` — hostname `pageUrl`). Слот
   забирається атомарно до гідрації; понад ліміт — `429 { error: "enrich_limit" }` і
   `enrich_rejected += 1`; лічильник не прочитався — `503`.
3. Рядок картки вже злінкований → `matched` зі збереженим лінком, без запису.
4. `UNTAPPD_LOOKUP_ENABLED=false`, відкритий брейкер Algolia (`untappd_circuit_open_until`, лише
   читання) або нема `hydrateByBid` → `not_found`.
5. Із релею береться лише список `bid` (≤ 15); сервер гідратує їх **один раз** на запит і проганяє
   `lookupBeer` на гідратованих записах — без веб-фолбеку (Brave оплачує сервіс). Збій гідрації →
   `not_found`.
6. Лише `matched` пише: в одній транзакції `ensureBeerRow` (сирота, якщо треба) і
   `applyLookupOutcome` (провенанс `search`), `enrich_links += 1` (тобто `enrich_links` рахує
   записані лінки, а не відповіді `matched`). Рядок, що став злінкованим, поки йшла гідрація,
   перечитується в тій самій транзакції й лишає свій лінк: відповідь `matched` із ним, без запису.
   Будь-що інше → `not_found` **без жодного запису** — ні сироти, ні `enrich_failures`, ні бекофу.

`algolia` містить публічні параметри `{appId,searchKey,indexName:"beer",query,hitsPerPage}`;
його `query` будується через `cleanSearchQuery(brewery,name)` і лишається серверним
контрактом. Додатково (#391) відповідь несе опційний `algoliaNarrow` — той самий об'єкт із
**вузькою** сходинкою драбини `searchQueryLadder` (#382); поле присутнє лише коли сходинки
різні (практично — лише для нелатинських назв). Розширення виконує `algoliaNarrow`
**першим** і падає на `algolia` лише коли вузька сходинка повернула **нуль** хітів; після
непорожньої сходинки воно не розширюється ніколи, навіть якщо сервер відповів `not_found`
(ширша сходинка дала б надмножину, яку ті самі стадії матчера щойно відхилили). Бюджет
сторінки (`MAX_SEARCHES_PER_PAGE`) рахує **пошуки**, а не пиво, і тролінг спить між
пошуками; якщо вузька сходинка дала нуль, а бюджету на широку вже немає, пиво не
сабмітиться взагалі — недобігнута драбина не є вердиктом, і порожній payload лише спалив би
слот backoff. Старі збірки поля не знають: вони виконують `algolia` й поводяться як раніше.
Розширення, якщо користувач увімкнув opt-in і дав runtime-дозвіл `untappd.com` + `*.algolia.net`, робить
браузерний `POST https://{appId}-dsn.algolia.net/1/indexes/beer/query` з цими параметрами
та публічними Algolia headers, а потім шле JSON hits у `/enrich/result`.
`/enrich/result` приймає `{brewery,name,algolia,query?,pageUrl?}` (`pageUrl` — опційна URL сторінки магазину,
зберігається як `source_url` в `enrich_failures`), проганяє `parseAlgoliaResponse(algolia)` через
наявний `lookupBeer` pipeline і застосовує спільний `applyLookupOutcome`.
`query` (#391) — сходинка, яку клієнт реально виконав. Сервер перераховує
`searchQueryLadder(brewery,name)` і приймає значення, лише якщо воно збігається з однією зі
сходинок; тоді воно замінює `searchUrls` у результаті `lookupBeer` і потрапляє в
`enrich_failures.search_url`. Будь-яке інше значення ігнорується. Це прибирає давню неправду
релейного шляху: інжектований `search` віддає той самий payload на будь-який запит, тож URL,
які будувала внутрішня драбина `lookupBeer`, описували пошуки, яких ніхто не виконував —
а саме цей стовпець читає orphan-triage як доказ. Legacy `{html}` payload
зберігається як сумісний fallback через `htmlSearch`, але основний relay-контракт — Algolia JSON.
Логіка `applyLookupOutcome`:
matched → `recordLookupSuccess` (bid+рейтинг; UNIQUE-клеш → merge у канонічний рядок),
not_found → `recordLookupNotFound` (backoff++), blocked → НІЧОГО не пише в backoff (блок
ніколи не мутує backoff). Той самий orphan-пул і backoff, що й у серверного enrich-крона —
клієнт лише дозбирює видиме й due.

**Ідентичність за опублікованим bid (#384).** Коли шоп публікує власний Untappd-лінк на
сторінці товару (наразі — лише `flasker`, §6 «Per-site адаптери»), `/enrich/candidates` і `/enrich/result`
додатково приймають `bid` (`/enrich/result` — ще й `bidSlug`+`brand`, потрібні лише
гейту). `/enrich/result` резолвить bid **до** пошукового пайплайна: спершу локальний
каталог (`beers.untappd_id`, UNIQUE-індекс, без Algolia-виклику), при промасі —
batched Algolia hydrate за `objectID` (нижче, `hydrateByBid`). Звичайний гейт
(`resolveByBid`, `src/domain/bid-identity.ts`) вимагає збіг пивоварні (`brand` ⟷
`brewery_name`/`brewery_alias` через `breweryAliases`). Вузький виняток — Flasker
публікує для всіх іноземних товарів службовий brand `Імпортне пиво`: лише для
`flasker.com.ua` та цього точного placeholder-а bid приймається, коли нормалізований
повний title (`brewery + name` до detail-hydration) дорівнює Untappd beer name або
складається з хвостової частини Untappd brewery та beer name (#307). Інші магазини,
placeholder-и й розбіжні title не обходять brewery-гейт. Для звичайного brand
розбіжність назви, ABV чи slug лише логується (`notes`), ніколи не ветує — для `Tomatol Bulgogi` шоп каже
`3,8%`/`Tomatol Bulgogi`, а зв'язаний Untappd-запис — `4,2%`/`Tomatøl:BULDAK BULGOGI`,
і bid все одно правильний.

Провенанс живе в `beers.untappd_id_source` (міграція **v22**: `search`/`bid`/`curated`/
`checkin`). Опублікований bid перезаписує `search`/`bid`/`NULL`, але ніколи `curated` чи
`checkin` (`stampBidProvenance`/`refusesBidOverride`, `src/storage/beers.ts`) — інакше
bid міг би **послабити** ручний пін (#343) чи check-in-based зв'язок. Шлях за bid (`upsertBeerByBid`, #617) тримає ранг `curated` > `checkin` > `bid` > `search` > `NULL`: провенанс лише посилюється, тож синк чекінів не понижує пін до `checkin`. Бекфіл міграції
позначає всі наявні піни (`match_links.reviewed_by_user = 1`) як `curated`: без нього
кожен існуючий пін читався б як NULL = machine-derived = перезаписуваний. Обидва
ендпоінти гейтяться тим самим `refusesBidOverride`: `/enrich/candidates` виставляє
`eligible: true` для розбіжного bid лише коли збережений лінк **не** `curated`/`checkin`
— клієнт шукає тільки `eligible`-рядки (`MAX_SEARCHES_PER_PAGE`-зрізом), тож курований
лінк на практиці ніколи не йде в пошук чи в `/enrich/result`.

Відхилення bid (вето гейта, hydrate-фейл, невідомий bid) провалюється у звичайний
пошуковий пайплайн нижче; рядок, що вже має лінк, повертається з тим самим лінком —
консультація bid ніколи не гірша за її відсутність.

Якщо знайдений bid уже належить іншому рядку каталогу, сирота **зливається** в канонічний
(`mergeIntoCanonical`) і ендпоінт відповідає `{"status":"matched","untappd_id":<bid>}` —
раніше це був `not_found`, через що розширення не показувало бейдж на пиві, яке насправді
є в Untappd (#351). Внутрішній вид результату `merged` за межу API не виходить, тож
контракт розширення незмінний.

**Картка з аліасом (#614).** `/enrich/candidates` і `/enrich/result` шукають рядок так: аліас картки (той самий
ключ, що в `/match`) → рядок нормалізованої пари, обраний за цифрами назви картки (§ «Ідентичність цифр назви», #636)
→ нова сирота. Аліас першим, бо рядок пари може бути близнюком (інше
написання чи ABV), і суперечливий bid картки перелінковував би його. Влучання в аліас повертає канонічний рядок і
**не** створює сироти: сирота з текстом картки підмінила б аліас у `/match`. Такий рядок злінкований, тож без
bid він не `eligible`. Суперечливий опублікований bid на ньому стосується лише аліасу: `eligible` незалежно від
провенансу канонічного рядка (вето `not_a_beer` і бекоф діють), а в `/enrich/result` прийнятий bid
записується на сироту картки (`ensureOrphan`: наявна сирота пари або нова; злінкований рядок пари — ніколи), і аліас переходить туди разом із доказом (`ensureOrphan` → `applyLookupOutcome`: злиття у власника bid або новий
лінк) однією транзакцією; відхилений нічого не змінює. Канонічний рядок репарація аліасу не чіпає ніколи.

**Лог провалів (дебаг).** Обидва канали (крон + client-relay) через `applyLookupOutcome`
upsert'ять рядок у `enrich_failures` (§3.13) на `not_found`/`blocked` — вхід + `search_url`
+ summary кандидатів, self-cleared на `matched`. Це робить орфани дебажними без ручного
відтворення/прикладання HTML до ішьюзу (бо Untappd-пошук відтворюється без кукі — досить
`search_url`). Backoff це НЕ зачіпає: `blocked` пише лише debug-рядок, не `untappd_lookup_*`.

**Дедуп пошукового запиту (#126).** Запит Untappd-пошуку будується через `buildSearchQuery`
(спільний конвеєр обох щаблів драбини #382; `cleanSearchQuery(brewery, name)` — його широкий
щабель, і той самий шлях, яким продакшн будує запит для relay/probes):
зчищає об'єднаний рядок `brewery + name` — зрізає легальні форми пивоварні (`Sp. z o.o.`), викидає
`BREWERY_NOISE` і **дедуплікує** повторені токени (за згорткою: lowercase + зняття діакритики + не-alphanumeric),
лишаючи решту в оригінальній формі; очищений fallback описано нижче. Без цього назва, що
повторює пивоварню (`Track Brewing Company Taking Shape` + `Track Brewing Co.`), AND-шукала б
здубльовані терміни і не повертала кандидатів.

Крім дедупу, `cleanSearchQuery` спершу пропускає об'єднаний рядок через `stripSearchNoise`
(#236): викидає групи `[...]`, описові `(...)` (adjunct-списки, `(collab …)`,
batch/vintage), поодинокі «звисаючі» дужки та ABV/spec-рядки (`<0,5%`, `4.5%`,
`24°`, мітки `alc/abv/ibu`); компактні ідентифікатори без пробілів, що містять
хоча б одну цифру (`(TAP04)`), зберігає, а літерні групи (`(BBA)`) видаляє.
Причина — серверний пошук іде в Algolia, який AND-ить усі терміни: будь-який шумовий термін,
відсутній у записі пива, обнуляє видачу. Описовий хвіст ВИКИДАЄТЬСЯ, бо його терміни
текстово не збігаються з каталогом. Фолбек спершу бере очищену назву, потім очищену
броварню; сиру назву використовує лише як останній non-empty fallback, якщо очистка видалила
все і жодна очищена броварня не залишилася.
Поза обсягом (#236): «голий» комо/`#N` adjunct-хвіст без дужок (напр. `Owocowa Fantazja #1 - …, …`) —
ризик вкоротити легітимні назви, лишено як окремий follow-up.

**Токенне очищення запиту (#295).** Після `stripSearchNoise` `cleanSearchQuery` додатково
проганяє броварню й назву через `stripQueryTokenNoise` — **тільки для запиту**, не для
`normalizeName` (див. нижче #269): (1) видаляє крапку, якщо вона не між двома цифрами
(`Vol.` → `Vol`, `V.S.O.J.` → `VSOJ`, але `3.0` зберігається) — саме видалення, не заміна
пробілом, бо Algolia обнуляє `V S O J`, зате знаходить `VSOJ`, а «склеєний» запис Untappd
(`Vol.30`) матчиться лише коли запит скидає крапку; (2) зрізає «голий» рік-вінтаж (`19xx/20xx` і автономні римські роки `MMX`–`MMXXIX` без `#`; #961),
бо Algolia AND-ить терміни, а Untappd тримає вінтажі в дужках — сам матчер уже трактує рік як
не-ідентичність (рік з одного боку — `year-fallback`, #636); (3) відділяє пробілом цифру, приклеєну до `%`
після літери (`Turbo%2` → `Turbo% 2`, #896): `%` тут — частина бренду (безалкогольні `Turbo%`, `HERO%` Birbant),
а склеєний токен Algolia обнуляє; однолітерна цифра далі випадає за #350, і серію розрізняє фільтр цифр.
Усі три правила **не** в `stripSearchNoise`
навмисно: інакше каталоговий `Vol.30` нормалізувався б у `vol30` замість `vol` і впав би нижче
fuzzy-порогу.

**Односимвольні токени в запиті (#350).** `cleanSearchQuery` викидає токени, чий fold має
довжину < 2 — і з броварні, і з назви (правило поглинає давніший дроп collab-конектора `x`).
Причина емпірична: Algolia **не матчить** односимвольний токен, тож він AND-ить увесь запит у
нуль, хоча решта слів індексована — `Elch Brau n Helles` → 0 хітів, тоді як
`Elch Brau Pork Helles` і `Elch Brau Roll Helles` обидва повертають ціль `Pork'N'Roll Helles`.
Name-стадія такі токени вже ігнорує (`nameTokens` у `untappd-lookup.ts` тримає лише `length >= 2`),
тож правило прибирає асиметрію «запит ↔ нормалізація назви» і може лише **розширити** пул
кандидатів, не звузити. Fallback на порожній запит лишається чинним.
Від #382 цей гейт **script-aware** на вузькому щаблі драбини (нижче): довжину рахує
unicode-згортка (`\p{L}\p{N}`), тож кириличний токен вимірює свою справжню довжину,
а не нуль.

**Ремонт гомогліфів (#382).** `repairHomoglyphs()` перед будь-якою нормалізацією
лагодить токени, у яких намішані **обидва** скрипти — латиниця й кирилиця. Два
правила з пріоритетом латиниці: якщо всі кириличні символи токена мають латинський
гомогліф — мапимо в латиницю (`NEІРА` → `NEIPA`, `Сhristmas` → `Christmas`,
`Companу` → `Company`); інакше, якщо всі латинські мають кириличний — мапимо в
кирилицю (`Свiтле` → `Світле`, `Проскурiвське`); інакше токен недоторканий
(`BeerЛога`, `Hellь`, `Mozaїка`). Латиниця йде першою не як tie-break: `NEІРА` має
кириличну більшість (3 проти 2), тож правило більшості дало б `НЕІРА`. Мапа тримає
лише візуально тотожні пари; малі `к м т в н` свідомо виключені — інакше `CowКава`
зіпсувалася б у `CowKaba`. Односкриптовий токен НІКОЛИ не транслітерується — це
окрема задача (#320). Ремонт застосовано у `baseNormalize` (тобто в `normalizeName`,
`normalizeBrewery`, ключах назви, fuzzy-цілях і brewery-гейті) і в будівнику запиту,
причому симетрично до входу й до кандидата. Без нього Algolia знаходить правильне
пиво, а матчер його відкидає: `Belgian Сhristmas Ale` ніколи не дорівнює
`Belgian Christmas Ale`.

**Згортання `ß` / `ẞ` → `ss` (#1216).** `stripDiacritics()` (`src/domain/normalize.ts`) після `NFD` явно згортає німецькі `ß` та `ẞ` (які не розкладаються канонічно під `NFD`, так само як `ł`/`Ł`) у `ss`/`SS`. Відтак `baseNormalize` зводить `Weißbier` і `Weissbier` до однієї форми скрізь (у `normalizeName`, `normalizeBrewery`, `styleNameIdentity` і `/match`), а `buildSearchQuery` дедуплікує/згортає токени за тим самим фолдом, лишаючи сирі символи запиту незмінними.

**Драбина пошукового запиту (#382).** `searchQueryLadder(brewery, name)` повертає
щаблі від вузького до широкого. Обидва проходять той самий конвеєр
(`buildSearchQuery`) і різняться лише згорткою для утримання/дедупу/echo-strip:
вузький щабель бере unicode-згортку (`\p{L}\p{N}`) і тому **зберігає кириличні
токени**, широкий — це рівно `cleanSearchQuery` з ASCII-згорткою. Коли згортки
збігаються (будь-який суто латинський вхід), щабель один — латинська більшість
каталогу не платить нічого. `lookupBeer` іде щаблями і **розширюється лише при нулі
результатів**: щабель, що повернув кандидатів, ніколи не покидається. Це і є
гарантія відсутності регресій — множина термінів вузького щабля є надмножиною
широкого, отже його результати є підмножиною; при нулі ми бачимо рівно те, що
бачили б без драбини. Причина: ASCII-згортка `foldToken` перетворює будь-який
нелатинський токен на `''`, і гейт #350 його викидав, лишаючи голе стильове слово
(`Ципа / Сидр Грушевий PERRY` → `PERRY`). Вузький щабель заодно лікує сліпоту
`brandFolds` на кирилиці (дедуп і echo-strip #126/#155). Relay-шлях
(`/enrich/candidates`) драбини НЕ має — там сервер віддає один готовий запит;
винесено в #391.

**Щабель банера серії (#732).** Коли основна драбина за всіма частинами пивоварні дала
**нуль** кандидатів, а частина пивоварні — це курований банер серії (`seriesBannerBrand`
у `src/domain/series-banner.ts`: на старті лише PINTA «Pinta Miesiąca» з необов'язковими
польським місяцем, роком і `Brewery`/`Browar`, повний збіг рядка без регістру й
діакритики), `lookupBeer` один раз пробує запит `searchQueryLadder(<бренд>, name)[0]` для
цієї частини — одразу після драбини й **до** ретраїв назви #664/#271/#353; самі ретраї цей
щабель не повторюють. Кандидати проходять ті самі стадії матчера, брама пивоварні — проти
сирого вхідного поля, плюс ті самі охорони класу алкоголю й ABV, що й у ретраях #664/#353.
Кандидати щабля, яких матчер відхилив, лишаються свідченням для триажу, але не вимикають
ретраїв назви: ті йдуть так, ніби щабля не було. Нерозв'язана нічия матчера між кандидатами
щабля — не відхилення: вона завершує пошук із `not_found`, як в основній драбині й у #664, і
ретраї назви після неї не йдуть. Пиво, що знаходить бодай одного кандидата,
щабля не бачить. Банер не
знімається з поля пивоварні в БД і не потрапляє в `BREWERY_NOISE`; новий запис у списку —
лише з живою пробою (запит із банером порожній, запит із брендом дає те саме пиво), як пара
в `ALIAS_PAIRS`; евристики «перше слово пивоварні» немає.

**Щабель провідної правової форми (#1215).** Коли основна драбина за всіма частинами
пивоварні та щабель банера серії (#732) не дали небанерних кандидатів, а частина
пивоварні починається з курованого префікса правової форми (`LEADING_LEGAL_FORM_PREFIXES`
у `src/domain/normalize.ts`: `ab`) і після його зняття (`stripLeadingLegalFormPrefix`)
у `normalizeBrewery` лишається бодай один брендовий токен завдовжки ≥ 4 (тож `AB Brewery`
відхиляється), `lookupBeer` на зовнішньому виклику (`!headRetried && !descriptorRetried &&
!noiseTypoRetried`) один раз пробує запит `searchQueryLadder(<залишок>, name)[0]` для цієї
частини — перед ретраями назви #664/#271/#353/#731. Кандидати проходять матчер проти
сирого вхідного `brewery` із вимкненим флагманом `bareBrandTarget` (`allowBareBrandFlagship:
false`) та тими самими охоронами класу алкоголю й `ABV_TOLERANCE` (або обидва ≤ 0.7);
відхилені кандидати лишаються в свідченнях триажу і не вимикають подальші ретраї назви,
а нерозв'язана нічия завершує пошук із `not_found`. `normalizeBrewery`, `cleanSearchQuery`,
`LEGAL_FORM_RES` і `/match` не змінюються.

**Zero-hit ретрай дескрипторів стилів та пакування (#353).** Коли пошуковий запит
повертає **нуль** кандидатів за всіма частинами пивоварні та щаблями драбини (справжнє
занулення через переобтяження токенами в Algolia, а не відхилення матчером), `lookupBeer`
для входу без явного номерного маркера виконує послідовні одноразові fallback-ретраї з очищеною назвою:
1. Спочатку перевіряється `#271` head-retry (`headBeforeTail` відрізає комовий хвіст,
   ігноруючи десяткові коми на кшталт `12,5°`).
2. Якщо пошук все одно дав 0 кандидатів, спрацьовує `stripDescriptorAndPackaging(name)`
   (кінцевий об'єм на цей час уже зрізано до першого запиту, #1164):
   зрізає кінцеві токени тари й об'єму (`can`, `bottle`, `pack`, `4-pack`, `keg`, `473ml`,
   `500ml`, `0.5l`, подарункова `tuba` і `keg` з однією латинською літерою типу кега, як
   `keg K 20l` (#862)) та кінцеві стильові/фільтраційні дескриптори (`West Coast IPA`,
   `Foreign Extra Stout`, `Tomato Gose`, `niepasteryzowane`, `Pale Ale`, `Jasny lager`,
   `Malt Beer KVAS`, `hard seltzer` тощо), за умови наявності брендових токенів перед ними.
   Словник тари курований: новий запис додається лише з живою пробою (запит із токеном
   порожній, запит без нього дає те саме пиво); загального зрізу хвоста після тире немає.
3. Якщо скорочена назва непорожня й відрізняється від очищеної вхідної, виконується повторний
   запит `lookupBeer` з прапорцем `descriptorRetried`. Ретрай двощабельний (#862): **щабель А**
   — назва без самої кінцевої серії тари (`stripTrailingPackaging`, без зрізу стилю); **щабель Б**
   — повний зріз `stripDescriptorAndPackaging` — лише коли щабель А не дав **жодного** кандидата
   (відхилений кандидат щабля А термінальний, як після ретраю). Щабель А пропускається, коли його
   назва збігається з назвою щабля Б. Коли обидва щаблі дають ті самі пошукові запити (побудова
   запиту зрізає слово, що повторює токен пивоварні), іде лише щабель А: матчер судить кандидатів
   за його довшою назвою, а щабель Б не повторює запитів, які щойно нічого не дали (вхід #731 —
   назва щабля Б, як і тоді, коли щабель Б іде). Причина: зріз стильового слова після тари вкорочує назву
   до іншого пива того самого бренду (`AGNUS TRIPEL TUBA` → `AGNUS` матчиться з
   `Corsendonk Agnus 2010`, а не з `Corsendonk Agnus Tripel`). Обидва щаблі мають ті самі гейти
   безпеки (п. 4).
   Якщо пошук після `#353` усе ще повертає **0 кандидатів**, лише на зовнішньому рівні (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`) спрацьовує `stripLeadingCategoryDescriptor(stripped ?? name)` (#731): зрізає провідний категорійний дескриптор (`Flavoured Beer`, `Flavored Beer`, `Piwo Aromatyzowane`), якщо `normalizeName(залишок) !== ''` (не голе стильове слово чи число), і один раз викликає `lookupBeer` з `descriptorRetried = true` і `leadingDescriptorRetried = true` (та тими самими гейтами безпеки й передачею `not_found` у `breweryNoiseTypoRescue`).
4. **Гейти безпеки на шляху ретраю:** кандидат, знайдений через дескрипторний ретрай,
   підлягає двом обов'язковим перевіркам:
   - **Alcohol-Class гейт:** безалкогольний вхід (`abv <= 0.7` або наявність слів
     `bezalkoholowe`, `non-alcoholic`, `alkofrei`, `alkoholfrei`, `nealko`, `0.0`, `zero`)
     **ніколи** не матчиться з алкогольним кандидатом (`abv >= 2.0`) — це запобігає хибному
     збігу з алкогольним близнюком (#33783). Навпаки, вхід з `abv >= 2.0` без безалкогольних
     дескрипторів не матчиться з безалкогольним кандидатом.
   - **ABV-толеранс гейт:** коли обидва ABV відомі, різниця не може перевищувати `ABV_TOLERANCE`
     (0.3%) — це запобігає підміні схожого сорту іншої міцності (#33517).
   У разі провалу будь-якого з гейтів кандидат відхиляється, і пошук термінально повертає `not_found`.
   - **Untappd ABV 0 як відсутність даних (#484):** Untappd у відповідях Algolia та сторінках пива повертає `beer_abv: 0` як маркер відсутності заповнених даних про міцність (unpopulated/unknown). Парсер нормалізує будь-який `beer_abv <= 0` до `null`. Відсутній ABV кандидата не є вето для точного збігу. Alcohol-Class гейт вважає кандидата з невідомим чи нечисловим ABV безалкогольним лише тоді, коли його стиль є безалкогольним (`Non-Alcoholic`).

**Zero-hit ретрай перекладу стилю (#1216).** Якщо на зовнішньому виклику `lookupBeer` (`!headRetried && !descriptorRetried && !leadingDescriptorRetried && !noiseTypoRetried`) для одиничної броварні (`parts.length === 1`) попередні кроки (основна драбина, `#732`, `#1215`, `#664`/`#271`/`#353`/`#731`) не повернули небанерних і неправоформних кандидатів (`nothingFound()` і `!refusedTruncatedPage`), `abv > 0` скінченний і `styleTranslationGroup(identityName, normalizeBrewery(brewery))` не `null`, `lookupBeer` опитує всі канонічні терми цієї групи (`hefeweizen`: `['Weissbier', 'Weizen', 'Hefeweizen']`; `witbier`: `['Witbier', 'Blanche', 'White']`) через `searchQueryLadder(part, term)[0]` (пропускаючи лише запити, що вже є в `triedQueries`, — щонайбільше `3` запити), зупиняється одразу, щойно відповідь має `>= ALGOLIA_HITS_PER_PAGE` (позначаючи `refusedTruncatedPage` і не передаючи обрізаний ретрай до `judge` чи у `seenOnly`-повтор `#483`), і якщо жодна відповідь не була обрізаною — один раз оцінює об'єднаний пул усіх відповідей (зі збереженням усіх спостережень через `pickUniqueByAbv` та `pickSingleAbvRescueCandidate`) через `judge(retryPool, { checkTruncation: false })` та `styleTranslationRescue`.

**Обмежений номерний ретрай (#664).** Явні цілі `#N`, `no.N`, `nr.N` у запиті канонізуються
до `#N` зі збереженням сирих цифр: `#0061` не стає `#61`, однозначний `#5` та маркований `#2024`
не видаляються як короткий токен чи рік. Коли всі повні запити дали нуль кандидатів, дозволено
щонайбільше один додатковий запит на частину броварні: текст перед єдиним маркером плюс сам номер.
Потрібні непорожні префікс і хвіст; хвіст не може містити інших звичайних/м'яких чисел, років,
версій або жорстких контекстних кодів. Підтверджені хмелі, ABV й градуси можуть бути дескрипторами.
Повторний однаковий запит пропускається; додатковий Latin-fold щабель не додається.
Кандидат проходить чинний matcher з **повною оригінальною назвою**, стилем і броварнею та гейти
alcohol-class/ABV вище. Якщо скорочений запит однієї частини колаборації дав кандидата з
невідповідним ABV чи alcohol-class, пошук переходить до ще не перевірених частин колаборації
в межах того самого бюджету, зберігаючи відхиленого кандидата в доказах. Відхилений кандидат
у повному пошуку не дозволяє скорочення. Помилки
blocked/transient зберігають свої результати. Номерні входи не переходять у старі #271/#353 ретраї,
навіть якщо безпечне скорочення неможливе; нерозфільтровані кандидати й фактичні URL лишаються доказом.

**Спільне очищення структурного шуму (#269).** `normalizeName()` перед базовою
нормалізацією застосовує той самий `stripSearchNoise()`, що й
`cleanSearchQuery()`: прибирає `[...]`, описові `(...)`, випадкові дужки,
ABV/°/alc/abv/ibu, лапки та кінцеву пунктуацію. Компактні
ідентифікатори без пробілів, що містять хоча б одну цифру (наприклад,
`(TAP04)`), зберігаються; літерні групи на кшталт `(BBA)` видаляються.
Правило симетрично застосовується до вхідної й каталогової назви, тому кандидат,
знайдений очищеним Algolia-запитом, не відхиляється exact/name-key/fuzzy етапом
лише через цей шум.

**Розширення скорочення «<N>Y» у назвах (#953).** `normalizeName()` після
`preserveDecimalIdentifiers(stripSearchNoise(s))` і до `baseNormalize()` розгортає
ювілейні скорочення `<N>Y` (`1…99`, із межами токена — без `0Y`/`05Y`, `≥3`-значних
років на кшталт `2024Y`, дробів `1.5y`/`10y.5` і приклеєних кодів `WFP10Y`/`10yo`)
у `<N> years`, тож `isNumericNoise` згортає їх до того самого ключа, що й `<N> Years`
(`10Y Recovery 40°` → `years recovery`). `cleanSearchQuery()` і `searchQueryLadder()` це
перетворення **не** застосовують: пошуковий запит лишається незмінним (`10Y`/`3Y`).

**Нормалізація провідного артиклю «The» (#653).** `stripBreweryFromName()` після видалення
збігу броварні (або на нормалізованій назві без броварні) зрізає провідний токен `the`
(`if (nt.length >= 3 && nt[0] === 'the') nt.shift()`), якщо залишається щонайменше 2 змістовні токени.
Сам `normalizeName()` зберігає `the` незмінним, що захищає збережені ключі в БД (`beers.normalized_name`) від розходжень
і запобігає пошкодженню броварень, назви яких починаються з «The» (*The Bruery*, *The Alchemist*).
Короткі назви з одного або двох токенів (*The Alchemist*, *The End*) та входження артиклю всередині
словосполучення (*Eye of the Tiger*) зберігаються без змін. Це дозволяє узгодити назви на кшталт
*Stonewall Inn IPA* та *The Stonewall Inn IPA* у `nameKeys` (Stage 2a) та `nameIdentity` без колізій для коротких назв.

#### Джерело Algolia (серверний пошук Untappd)

Після міграції (Phase 1) серверний enrich більше не скрейпить HTML-сторінку Untappd-пошуку.
Натомість використовується публічний Algolia JSON API.

**Endpoint:**
```
POST https://{appId}-dsn.algolia.net/1/indexes/beer/query
Headers: X-Algolia-Application-Id: {appId}
         X-Algolia-API-Key: {searchKey}
Body:    {"query": "<query>", "hitsPerPage": 15}
```
`hitsPerPage: 15` (#393: розширено з 5 для запобігання відсіканню точних варіантів у родинах сортів / sibling pools, де новий або менш популярний сорт опиняється нижче популярних варіацій).
`appId` і `searchKey` — публічні клієнтські ключі (задокументовані дефолти в коді: `9WBO4RQ3HO` /
`1d347324…`), перевизначаються через опційні env-змінні `UNTAPPD_ALGOLIA_APP_ID` /
`UNTAPPD_ALGOLIA_SEARCH_KEY`.

**`hydrateByBid` (#384) — batched get-by-id.** Другий Algolia-запит, окремий від пошуку:
Untappd індексує `objectID === bid`, тож пряме отримання записів за bid — це один
batched-виклик до multi-get, а не N окремих пошуків.
```
POST https://{appId}-dsn.algolia.net/1/indexes/*/objects
Body: {"requests": [{"indexName": "beer", "objectID": "<bid>"}, …]}
```
Результати позиційно вирівняні із запитом; невідомий `objectID` повертається `null`.
Той самий `withRecovery` (key auto-refresh → proxy fallback), що й у `search`. Викликається
лише з `resolveByBid` на промасі в локальному каталозі (вище, `POST /enrich/result`).

**Класифікація відповіді:**
| Результат | Умова | Мутує backoff? |
|-----------|-------|---------------|
| Кандидати | HTTP 200 + непорожні `hits` | — |
| `not_found` | HTTP 200 + порожні `hits` | ✅ так (genuine) |
| `blocked` | HTTP 401 або 403 | ❌ ні |
| `transient` | 5xx або мережева помилка | ❌ ні |

**Авто-оновлення ключів (key auto-refresh).** При `blocked` (401/403) сервер завантажує живу
HTML-сторінку пошуку Untappd, витягує актуальні Algolia-ключі (`extractAlgoliaKeys`), і якщо
ключ змінився — повторює запит напряму. Лише якщо ключ не змінився — ретрай через
`WEBSHARE_PROXY` (проксі є fallback, а не первинний шлях).

**Canary-heartbeat в `enrich-orphans`.** Перед обробкою orphan'ів виконується один пошук
відомого пива (`Guinness Draught`). Якщо відповідь порожня або кидає виняток — запуск
**переривається** без торкання backoff будь-якого orphan'а, записує `{ok:false}` у
`job_state.untappd_search_canary`, трипить спільний circuit breaker (рахується як block) і
одноразово сповіщає адміна. При успіху записує `{ok:true}`.

**Інтерфейс `BeerSearch`:**
```ts
interface BeerSearch {
  search(query: string): Promise<SearchResult[]>;
  // #384: опційний — лише createAlgoliaSearch його реалізує; htmlSearch (relay) не має
  // batched get-by-id, тож local-catalog miss без hydrate одразу відхиляється.
  hydrateByBid?(bids: number[]): Promise<Map<number, HydratedBeer>>;
}
```
`SearchResult` додатково несе опційні `brewery_alias?: string[]` і
`alias_alt?: string[]`; `createAlgoliaSearch` зберігає лише непорожні рядкові елементи.
Порожні/відсутні масиви не змінюють matching-поведінку, тому `htmlSearch` лишається сумісним.
Реалізації: `createAlgoliaSearch` (серверний path, `src/sources/untappd/algolia.ts`) і
`htmlSearch` (relay-адаптер, `src/sources/untappd/search.ts`). `lookupBeer` приймає
`BeerSearch` ін'єктовано — транспорт відокремлено від matching-логіки.
Додатково `SearchResult` несе опційний `rating_count?: number` (#487) — скільки користувачів
оцінили пиво. Поле **опційне назавжди**: legacy `htmlSearch` (relay) і web-фолбек його не мають,
і **відсутність ніколи не читається як нуль** — кандидат без лічильника просто не може бути
флагманом. Relay-шлях отримує поле безкоштовно, бо розширення шле Algolia-JSON у той самий
`parseAlgoliaResponse`.

#### `GET /checkins/sync/state` / `POST /checkins/sync` — client-relay extension check-in sync

Auth like `/match` (per-user Bearer-токен → `telegram_id`). Другий канал запису в `checkins`
(поряд з `/import`): браузерне розширення гортає стрічку чекінів **прив'язаного** користувача
(`user_profiles.untappd_username`) у його власній Untappd-сесії і релеїть HTML-сторінки на сервер.
**`/link` — жорстка передумова**; без прив'язаного username обидва ендпоінти повертають
`409 { error: "not_linked" }`. Скрейпиться завжди стрічка прив'язаного username (хто залогінений
у браузері — байдуже). Робиться у сесії користувача (а не серверним кукі), щоб **розподілити
навантаження** на його квоту й не наражатися на бан (пор. §3.7, #72/#89).

`GET /checkins/sync/state` повертає `{ username, linkRevision, deepest_max_id, complete, serverCount, profileTotal, caughtUp }`.
З #587 `deepest_max_id` — похідне з `checkin_coverage` (§3.15): `MIN(from_id)`, та сама
семантика («найглибший курсор, з якого варто продовжувати»), що й раніше; `complete` — та
сама колонка, ехо якої тут повертається, застаріла з #587 (нічого нове більше не встановлює
її в `1` — див. §3.14), **але не гарантовано `false`**: міграція 29 не чистить історичні
рядки, і рядок, защипнутий у `1` старим `advanceSyncState` ще до #587, лишається `1`
назавжди (сьогодні всі живі рядки тримають `0` — випадковість стану БД, не гарантія
контракту); `profileTotal` — збережений `checkin_sync_state.profile_total` (з #934; до того
тут завжди був `null`); `caughtUp` — `isCaughtUp` над збереженим станом: лічильник `>=`
`profile_total` **і** покриття — один діапазон. На `caughtUp`, а не на лічильниках, стоїть
«✓ Fully synced» у popup.
Ендпоінт лишається довідковим для стану — сам обхід веде поле **`nextCursor`** у відповіді
`POST`, не цей маршрут.

`POST /checkins/sync` приймає `{ html, maxId?, linkRevision? }` (обрізана клієнтом сторінка стрічки + курсор,
що її породив). Сервер: детектить блок-сторінку (спільний `block.ts`) → `502 { error: "blocked" }`
(курсор не чіпає); валідує курсор — не `/^\d+$/` (нечисловий, з пробілами, `0x…`, `5e2`) →
`400 { error: "bad_cursor" }`; парсить `parseCheckinFeedPage(html)` (час чекіну — спершу атрибут `a.time[data-gregtime]`, потім текст `a.time`: у DOM браузера текст згорнуто до дати, атрибут несе RFC-час; у сирому HTML атрибута нема, і текст той самий; парсер також повертає `author` — username з `p.text a.user`, цей маршрут його не використовує); на кожен чекін `upsertBeerByBid`
за **bid** (канонічний `untappd_id`; не знайдено — резолвить **єдину** сироту з тією самою нормалізованою
парою й цифрами назви `same`/`year-fallback` щодо назви bid (#636), інакше новий рядок; факти не стираються, назва не змінюється,
провенанс лише посилюється, #617) → локальний
`beers.id`, далі `mergeCheckin` (ідемпотентно за `UNIQUE(telegram_id, account_key, checkin_id)`); зливає
доведений діапазон сторінки в `checkin_coverage` (§3.15) і оновлює `checkin_sync_state.profile_total`
(§3.14). Повертає `{ merged, alreadyKnown, pageSize, nextMaxId, nextCursor, profileTotal,
serverCount, complete, caughtUp }` (`complete` — застаріле поле проводу, завжди `false`;
`caughtUp` — те саме правило, що в `state`, після запису сторінки; порожня сторінка нічого не
пише, тож рахує його зі збереженого стану, як `state`).

**Спільні правила (#924).** Правила сторінки й висновку живуть у `src/shared/checkin-sync/`:
- `checkPage` — валідація курсора, порожня сторінка, `oldest_above_cursor`, `page_contains_cursor`;
- `coverageSpan` — діапазон, який доводить сторінка;
- `conclude` — `caughtUp` і `nextCursor`.

Разом з парсером `src/shared/untappd/checkin-feed.ts` їх використовує й локальний режим
розширення. Маршрут лишає за собою читання й записи. Поведінку описано нижче, і вона та сама
для обох. Таблиця сценаріїв `src/shared/checkin-sync/scenarios.ts` проганяється на обох шляхах.

**Прив’язка сторінки (#611).** `linkRevision` — безпечне невід’ємне ціле число.
Перед будь-якими змінами каталогу, історії чи покриття сервер перевіряє ревізію
в одній immediate-транзакції з записами й побудовою відповіді. Запізніла ревізія,
зокрема після A → B → A, дає `409 account_changed`. Старий клієнт без ревізії
допускається лише поки поточна ревізія дорівнює `legacy_sync_revision`; після
перемикання дає `409 sync_context_required`. Перевірка діє і для порожньої
сторінки. GET повертає username, ревізію, кількість і стан з одного snapshot.
Ревізія захищає покоління прив’язки, а не доводить автентичність довільного HTML.

**Порожня сторінка й `422 no_session`.** Порожня відповідь на курсорі, за яким лежить наш
власний найстаріший відомий чекін (`maxId > oldestCheckinId`), суперечить нашим даним — той
чекін мав би повернутися. Це трактується як зламана Untappd-сесія або блок:
`422 { error: "no_session" }`, курсор не просувається. Порожня відповідь на курсорі `≤
oldestCheckinId` — законне дно фіду **або** та сама мертва сесія (за вмістом вони
нерозрізненні); тут обхід просто завершується (`nextCursor: null`), без жодного запису
про дно. **Відомий хибний позитив, свідомо прийнятий:** користувач, що видалив на Untappd
самі ті чекіни, які ми ще тримаємо, отримає постійний `no_session`, хоча сесія жива —
альтернатива («порожня відповідь = успіх») це і є те, що спричинило #587 в іншу двері.

**Суперечлива пара курсор/сторінка → `400 bad_cursor`.** Якщо найстаріший елемент
сторінки ВИЩИЙ за надісланий курсор — це не той фрагмент, який просили (типово: `more_feed`
307-редіректить на сторінку профілю). Записати її діапазон означало б ствердити покриття з
чужої сторінки, тож пара відхиляється до будь-якого запису. **Верхній кінець id-ами не
перевіряється (#854).** Стрічка Untappd упорядкована за **часом** чекіна, а час можна виставити
заднім числом: такий чекін має пізній id і стоїть у стрічці глибоко, тож законний фрагмент несе
id вище курсора (жива проба 2026-10-12: запит «старше за id X» першим повернув чекін з більшим
id, датований раніше). Вартовий «найновіший елемент вищий за курсор», доданий на рев'ю PR #592,
відкидав таку сторінку назавжди, бо на кожен повтор приходила вона сама. Від нього лишилося те,
що не залежить від порядку id: **сторінка, яка містить сам курсорний чекін, — не фрагмент
«після курсора»** і дістає `400 bad_cursor` до будь-якого запису. Саме так виглядає сторінка
профілю, повернута замість фрагмента, коли курсор лежить у її межах. Верхня межа діапазону
покриття — і далі курсор, а не найбільший id сторінки, тож чекін заднім числом покриття вгору
не розширює. **Відомий залишок, свідомо прийнятий:** за id неможливо відрізнити законний
фрагмент із чекіном заднім числом від чужої сторінки в разі, коли сам курсорний чекін датований
заднім числом (він стоїть глибоко, тож верх стрічки його не містить, але несе id нижчі за
нього) — така сторінка буде прийнята й запише недоведений діапазон. Для цього Untappd має
проігнорувати курсор без перенаправлення, а перенаправлення ловить клієнт. Те, що покриття й
курсор загалом ведуться по осі id, а стрічка — по осі часу, лишається відкритим: #855.

**Кожна відмова лишає рядок у журналі (#846).** `POST /checkins/sync`, відмовляючи, пише
`warn` `checkins sync refused` з `code` (`not_linked`, `account_changed`,
`sync_context_required`, `blocked`, `bad_cursor`, `no_session`) і, де вони відомі, `reason`
(`cursor_format`, `empty_above_known`, `oldest_above_cursor`, `page_contains_cursor`),
`pageSize` та `hasCursor`. Telegram id, імені акаунта, HTML, id чекінів і значення курсора в
рядку немає: id чекіна відкриває публічну сторінку з профілем людини, а для діагнозу досить
відношення «вище курсора». Статуси й тіла відповідей від цього не залежать.

**`nextCursor` — куди йти далі, рахує сервер.** Дві умови дають `null`, і жодна не є
твердженням про дно стрічки — обидві про «роботи більше немає»:

1. порожня сторінка на курсорі `≤ oldestCheckinId` (дно або мертва сесія — нерозрізненно, §3.15);
2. лічильники зійшлися (`serverCount >= profile_total`) **і** покриття користувача — один
   суцільний діапазон. Друга умова обов'язкова: сама лише рівність лічильників не досить, бо
   `profile_total` може ЗМЕНШИТИСЯ (користувач видалив чекін на Untappd, наш рядок лишився) —
   тоді числа «зійдуться» над дірою, яку жоден майбутній прогін уже не спробує закрити;

**Спуск гарантують вартові сторінки, окремого запобіжника циклу немає (#854).** Клієнт
власного вартового монотонності не має, тож `nextCursor`, не нижчий за курсор запиту, означав
би спін до кепу. Такого курсора сервер повернути не може: прийнята сторінка має найстаріший
елемент `≤` курсора і не містить самого курсорного чекіна, тобто її найстаріший елемент строго
нижчий за курсор, а `nextCursor` — це `from_id` діапазону, що цей елемент містить, отже ще
нижчий або рівний йому. До #854 цю роль виконував окремий рядок, що ставив `null`; єдиний вхід,
який до нього доходив (сторінка, де найстаріший елемент і є курсором), тепер дістає
`400 bad_cursor`.

Інакше `nextCursor` — це `from_id` діапазону покриття, у який потрапив низ поточної
сторінки (щойно злитого діапазону чи вже наявного) — стрибок під усю відому територію
одним кроком, а не по сторінці за раз.

**Пагінація (клієнт).** Сторінка 1 — повна сторінка профілю `untappd.com/user/<name>`; кожна
наступна (старіша) сторінка — XHR-фрагмент `GET /profile/more_feed/<name>/<offset>?v2=true`
(`offset` = курсор `nextCursor`), з заголовком `X-Requested-With:
XMLHttpRequest` (без нього Untappd 307-редіректить на `/home`). ⚠️ `?max_id=` на сторінці профілю
**ігнорується** (завжди віддає найновішу сторінку) — НЕ використовувати.

**Обхід (клієнт) — один цикл, без фаз.** З #587 дві фази (top-up над відомим, deep-extend від
збереженого курсора) зникли: клієнт просто йде за `nextCursor`, доки сервер не поверне `null`
або не спрацює жорсткий cap (~200 сторінок/прогін) — обидві умови трактуються однаково,
різниця лише в кінцевому стані попапу (`done` проти `capped`). Для повністю покритого
користувача сталий режим — **один** запит на клік (сторінка профілю; лічильники зійшлися →
`nextCursor: null` одразу). Для користувача з дірою обхід іде, доки не закриє її, і може
зайняти час до кепу — індикація прогресу і «Stop» уже існують (#520). Поки прогін активний,
primary-кнопка стає «Stop»; повідомлення `checkin-sync:stop` скасовує активний feed-запит,
submit сторінки до backend або паузу між сторінками й завершує прогін зі станом `cancelled`.
З #934 cap — межа одного **кроку**, а не прогону: після нього наступний крок запускає
планувальник розширення сам (див. «Автосинк» нижче), і кнопки «Continue» більше немає. Окремий
термінальний стан `no_session` (мапиться з `422`) веде власний текст у попапі — «сесія
протермінувалась», а не мовчазне «синхронізовано». Так само власні стани й тексти мають дві
відмови, які раніше зводилися до загального `error` (#846): `feed_unavailable` — Untappd не
віддав стрічку (перенаправлений `more_feed` або не-2xx, крім 403/429, що лишаються `blocked`;
рішення ухвалює чиста `feedFailure`, а service worker пише статус у свою консоль), і
`page_rejected` — сервер відповів `400 bad_cursor`. `error` лишається для мережі, токена, `5xx`
і сервера, старшого за клієнт.
Якщо callback на `checkin-sync:start` не приходить, popup після 1.5 s повторює start один раз,
а після другого timeout усе одно переходить до polling статусу, тому не зависає на «Starting…».
**Перше натискання без дозволу (#965).** Вікно дозволу Chrome закриває popup, і код після запиту
дозволу не виконується. Тому popup ще до запиту, без очікування, шле
`checkin-sync:awaiting-permission`; фоновий процес пише позначку в `chrome.storage.session` і,
коли `chrome.permissions.onAdded` приносить `https://untappd.com/*`, а позначці не більше 2 хв,
стартує звичайний ручний синк (той самий шлях, що `checkin-sync:start`). Подвійного синку немає:
старт, що біжить, дає «вже біжить», а якщо popup, який пережив вікно, стартував (і навіть
завершив) синк, поки обробник дозволу знімав позначку, обробник бачить цей старт і нічого не робить. Позначку знімають будь-який `checkin-sync:start` і `checkin-sync:not-starting`
(popup вижив і синк не стартує, напр. відмова в дозволі). Позначка стверджує лише «Sync натиснули
не більше 2 хв тому»: увімкнення пошуку в Options синк не стартує, крім випадку, коли за 2 хв до
того людина натиснула Sync і відмовила в дозволі. «Clear and sync» позначки не ставить: видалення
вимагає питання, а питати може лише живий popup, тож без дозволу перше натискання лише видає
дозвіл, а друге питає й синкає.
Деталі — §6 і `docs/extension-install-uk.md`.

**Автосинк (#934).** Дизайн: `docs/superpowers/specs/2026-10/2026-10-31-934-auto-sync-design.md`.
Планувальник у фоновому процесі розширення тримає **намір** синку (`syncIntent` у
`chrome.storage.local`: `id`, `manual`/`silent`, час старту, використаний тихий бюджет) і веде
кроки по ~200 сторінок до кінця сам; Chrome може вбити процес посеред кроку — будильник-сторож
(`wbb-sync-watchdog`, 1 хв) продовжує намір **з першої сторінки** (курсор не зберігається: звідки
йти, каже покриття сервера). Намір, старший за добу, знімається мовчки. **Stop** знімає намір.
- **Тиха перевірка** — при старті браузера, будильником `wbb-sync-check` кожні 6 год (також відновлюється на старті service worker'а, якщо загубився), на `onInstalled` (якщо з `syncLastCheckAt` минуло ≥ 6 год або запис відсутній) і при відкритті сторінки підтримуваного магазину (`match` / `cache:get-many`, cooldown 2 год за `syncLastCheckAt`, резервуючи `ACTIVITY_RESERVED_SLOTS = 1` із 4 слотів під плановий будильник), щонайбільше
  4 на локальну добу, лише з дозволом на untappd.com (дозволу сама не просить); з #924 — і без
  токена, у локальному режимі, але лише коли в браузері вже є база (людина хоч раз натиснула Sync):
  до того стрічка Untappd не читається (`never_synced`). Намір, який людина вже запустила, це не
  зупиняє. Якщо `checkIfStale` не стартував (напр. `daily_limit`, `paused`, `never_synced`, `no_permission`),
  in-memory throttle `ATTEMPT_THROTTLE_MS` (1 хв) відсікає повторні перевірки без жодного I/O до
  виходу за межі хвилини чи ручного старту. Запит сесії локального режиму (`untappd.com/`, до першої сторінки) — такий самий запит до
  Untappd: він резервує тихий бюджет, а 403/429 чи сторінка Cloudflare на ньому дають `blocked`. Її
  бюджет — 10 запитів стрічки, резервується **до** кожного запиту, тож перезапуск може його
  лише завищити. Якщо після першої сторінки видно, що нових чекінів більше, ніж уміщає залишок
  (`ceil((profileTotal − serverCount) / 25)`), вона зупиняється зі станом `gap`: popup пише
  «N new check-ins», на іконці бурштиновий бейдж «!». Натискання **Sync** під час тихого кроку
  перетворює намір на ручний — бюджет більше не діє. Ручний старт записує `syncLastCheckAt` після
  запису наміру; тиха перевірка, що стартує, теж оновлює `syncLastCheckAt`.
- **Перша сторінка кроку перевіряє сесію**: сторінка Cloudflare → `blocked`; без власного
  профілю в навігації → `no_session` (тихий — лише підказка увійти, без бейджа); інше ім'я →
  `account_changed`. Нічого з цього не відправляється на сервер.
- `blocked` ставить паузу до наступної **локальної** півночі: перевірки під нею не стартують,
  ручний старт її знімає.
- Крок із `mergedThisRun > 0` (і продовження наміру після смерті процесу — раз, до кроку: мертвий
  процес міг записати сторінки, не почистивши кеш) чистить кеш відповідей `/match`, тож ✅ тихо засинкованого чекіна
  з'являється при наступному відкритті сторінки крамниці, а не через 8 год.
- Стан синку (`checkinSync`) живе в `chrome.storage.local` (раніше — `session`) і доповнений
  `caughtUp`, `gapMissing`, `pausedUntil`, `quiet`. Відповідь `checkin-sync:status` віддає їх
  popup'у разом з іменем прив'язаного акаунта (без токена) і каже `running`, поки намір стоїть.
  Бейдж похідний від збереженого стану (`gap` і не йде синк), тож відновлюється при старті процесу.
- **Віджет popup**: одна мітка, одна смужка, одна дія. Смужка — чесний відсоток
  `min(100, floor(serverCount / profileTotal × 100))`, без `profileTotal` — порожня з самим
  числом. **«✓ Fully synced» — лише з `caughtUp`**: велика кнопка ховається, але поруч із міткою
  показується компактна кнопка оновлення (`#syncRecheck`), яка запускає звичайний ручний синк і
  після завершення показує підсумок (`No new check-ins.` або `Check-ins updated.`). При
  переході між `#syncRecheck` і великою кнопкою фокус клавіатури переноситься, щоб не губитися на
  `body`. Рівні лічильники без `caughtUp` дають 100 %,
  «Synced N of N» і **Sync again**. Червоні лише `error`, `page_rejected`, `feed_unavailable`;
  паузи нейтральні. Внутрішній `capped` людина не бачить.

**Локальний режим (#924).** Дизайн: `docs/superpowers/specs/2026-10/2026-10-31-924-local-checkin-db-design.md`.
Режим задає токен, перемикача в UI немає: з Telegram-токеном — `linked` (усе вище), без нього —
`local`. Синк у local іде тим самим планувальником і тими самими спільними правилами сторінки,
але сторінки пише в IndexedDB браузера, і **жодного запиту на `/checkins/*`** не робить. Прив'язка
запису стану — `{username, linkRevision: покоління бази, token: ''}`, тож запис local не читається
як linked і навпаки (перехід між режимами показує порожній стан). Зняття токена посеред linked-прогону
зупиняє його й чистить кеш персональних відповідей при першому ж запиті статусу, також до того, як
прогін дізнався свій акаунт.
- **Накладання.** `/match` і кеш відповідей у local анонімні (`is_drunk`, `drunk_uncertain` —
  `false`, `user_rating` — `null`); на кожному читанні фоновий процес накладає локальну історію
  тим самим правилом, що й сервер: `is_drunk = source==='exact' && bid є в історії`,
  `drunk_uncertain = source==='fuzzy' && bid є в історії`, `user_rating` — лише для exact, з
  найновішого оціненого чекіна цього bid (за `checkin_at`, при рівності — більший `checkin_id`).
  Тому кеш після синку не чиститься: індекс історії скидається після кожної записаної сторінки.
  Недоступна IndexedDB дає анонімну відповідь, а не помилку.
- **Інший акаунт.** База належить одному акаунту Untappd. Коли сесія — інший акаунт,
  `account_changed` у popup називає власника бази (з її запису, а не з запису стану), дає посилання
  на untappd.com (повернутися в акаунт власника) і пропонує **Clear and sync**: натискання (жест
  іде на дозвіл untappd.com) питає, чи видалити; «так» чистить базу, потім стартує синк, невдале
  очищення синк не стартує. «Скасувати» базу не чіпає й лише синкає — це вихід для того, хто
  повернувся в акаунт власника (власник: popup **питає**, людина не втрачає базу).
- **Options** без Telegram-токена показують блок «Local check-ins»: кількість чекінів і пив, дата
  останнього синку, кнопка «Clear local check-ins» з підтвердженням. Очищення зупиняє синк,
  видаляє базу (запізніла сторінка старого покоління відкидається) і починає стан з нуля.
  Історія local нікуди не надсилається; видаляється цією кнопкою або разом з розширенням.

#### `POST /fest/feed` / `POST /fest/menu` — прийом від фестивальних «очей» (v42)

Дизайн: `docs/superpowers/specs/2026-09/2026-09-29-wfp-team-assistant-design.md`. Auth — Bearer-токен, як у
`/checkins/*`. Ліміт тіла `/fest/feed` той самий (`CHECKINS_SYNC_BODY_LIMIT_BYTES`, `html` ≤ 768 Ki символів);
`/fest/menu` — лише глобальний 4 MiB і `html` ≤ 4 Mi символів (`FEST_MENU_HTML_LIMIT_CHARS`), бо повна
сторінка меню фесту втричі більша за сторінку чекінів (див. «Ліміти розміру запитів»). Писати може лише учасник команди
фесту (`fest_team_members`), інакше `403 not_team_member`; блок-сторінка → `502 blocked`, нічого не пишеться.

- `POST /fest/feed` `{ venueId, html, cursor?, fetchedAt }` — лише у вікні опитування (сесія ± 30 хв,
  інакше `404 no_active_fest`), `venueId` — одна з `fest_venues` (інакше `400 unknown_venue`). Єдиний шлях
  запису для всіх очей — `ingestCheckinRows` (HTML-сторінки приходять через обгортку `ingestFeedPage`,
  MCP-око локацій віддає рядки напряму): чекіни в `venue_checkins` (дедуп за Untappd `checkin_id`, перше
  око зберігає `first_eye`; порожній `untappd_user` пізніше око дописує, лише якщо локація, bid і час збігаються) і доведений проміжок у
  `fest_coverage`. Відповідь `{ inserted, seen, dropped, mismatched, stitched, nextCursor }`. Рядок,
  чиє посилання `/v/<slug>/<id>` веде на іншу локацію (або якого немає), не зберігається
  (`mismatched`); сторінка, де всі рядки такі, дає `400 venue_mismatch`. Якщо вікна кількох фестів
  перекриваються, фест обирається серед тих, де автор запиту в команді й до яких належить `venueId`.
- **Покриття доводить сама сторінка** (неперервний зріз стрічки від нових до старих): головна —
  `[найстаріший на сторінці, min(fetchedAt, now)]`, курсорна — `[найстаріший, час чекіну-курсора]`, де
  курсор мусить бути збереженим чекіном **тієї самої локації**. Нічого не доводять: порожня сторінка
  (так виглядає незалогінений `more_feed`), курсор, якого немає в БД для цієї локації, і сторінка, на
  якій бодай один рядок не має часу до секунди (`dropped > 0`) або належить іншій локації
  (`mismatched > 0`). Верхня межа обрізається до серверного `now` і для курсорної сторінки. Час до
  секунди — лише RFC 2822 (формат Untappd) або ISO 8601 із секундами й зсувом; дата без часу чи час
  до хвилини відкидаються, щоб `Date.parse` не домислював відсутнє. `stitched` — проміжок сторінки
  перетинає або торкається наявного покриття; `false` просить око дочитати наступну сторінку.
- `POST /fest/menu` `{ html }` — від початку підготовки до кінця останнього вікна (`currentOrNextFests`,
  інакше `404 no_fest`). Фест визначає сама сторінка: її `link[rel=canonical]` має вказувати на
  `menu_venue_id` фесту, у команді якого автор запиту, інакше `400 unknown_menu_venue`. `parseVenueMenu` → `upsertBeerByBid` з провенансом `checkin` (bid узято зі
  сторінки самого Untappd) → `fest_menu`, рядок на пару (пиво, секція): те саме пиво в двох експонентів
  лишається в обох (`first_seen_at` незмінний, `last_seen_at` оновлюється; зникла позиція не
  видаляється). Сторінка з міткою «updated» старшою за вже застосовану (`job_state
  fest_menu_updated_at:<fest_id>`) нічого не пише — `stale: true`. Відповідь `{ items, updatedAt, stale }`.

Чисті функції ядра (без I/O, `src/domain/fest/`): `computeTargets` (непите **кожним** учасником ∧
(`rating_global ≥ target_min_rating` ∨ підрядок `target_style_patterns` у сирому стилі Untappd,
регістронезалежно ∨ `abv ≥ target_min_abv`, коли поріг задано: `fests.target_min_abv` — `NULL` означає
«правила немає», а невідома міцність (`NULL` чи `0`) не проходить за жодного порога ∨ підрядок
`fests.target_name_patterns` у назві пива, регістронезалежно — так фест позначає зварене для нього
(`WFP`); порожній список означає «правила немає», а порожній шаблон ігнорується); ручні `add`/`remove`; непите
без рейтингу й без жодної автоматичної причини — окремим списком `unrated`; порожня команда → нічого), `tapStatus` (тристанний: `on_tap` — чекін у `(now − 60 хв, now]` на
будь-якій локації фесту; `not_seen` — лише коли покриття **кожної** локації безперервне за цю годину;
інакше `unknown`), `rankSections` (секції меню за `on_tap` ↓, `unknown` ↓, усього ↓, назвою).
`canonicalStyleFamily` для Target свідомо не вживається: її родини надто грубі й живлять `/filters`
для всіх користувачів.

#### Фестивальний режим — очі й бот (план 2)

- **`GET /fest/config`** (Bearer, учасник команди): поточний або наступний фест —
  `{ slug, pollMarginMs, sessions, menuVenueId, menuPath, venues: [{ venueId, feedPath }] }`; інакше
  `404 no_fest`. Джерело для ока ноута, щоб воно не хардкодило локації й вікна.
- **Серверне око** (`runFestPoll`, крон `* * * * *`, no-op поза фестом): у вікні опитування (сесія ±
  30 хв) раз на 10 хв **лише сторінка 1** `feed_path` локації меню через куковий клієнт →
  `ingestFeedPage(eye: 'server')`. Пагінацію сервер не робить: `createHttp` не шле `X-Requested-With`,
  а з Webshare-IP вона однаково ловить Cloudflare (ДК §3.1.3). Якщо Untappd відповідає 3xx-редиректом на новий slug для того самого `venue_id` (як-от перейменування WFP22, #809), клієнт іде за редиректом і оновлює `fest_venues.feed_path` у SQLite, щоб наступні опитування й `/fest/config` використовували канонічний шлях.
- **Читач меню** (`runFestMenu` / `refreshFestMenu`): головна сторінка локації меню (`feed_path` без
  `/activity`) → `parseVenueMenu` → лише якщо canonical-локація сторінки = `menu_venue_id`, інакше
  `wrong_page` і нічого не пишеться → `applyMenu`. При 3xx-редиректі на новий slug локації меню оновлює `fest_venues.feed_path` на канонічний `${basePath}/activity`. Розклад (`dueMenuRefresh`): раз на 6 год до першого
  вікна, на відкритті кожного вікна й далі раз на 2 год, після останнього вікна — ніколи.
  Розклад рахує лише **успішне** читання (`job_state.fest_menu_last_at`); блок, протухла кука чи чужа
  сторінка його не зсувають, а повторна спроба — не раніше ніж за 10 хв (`fest_menu_attempt_at`).
  Алерт про протухлу куку — не частіше разу на 6 год; тишу запускає лише **доставлений** алерт (слот займається в
  IMMEDIATE-транзакції; невдале надсилання повертає його, лише якщо слот досі тримає ця ж заявка).
- **Breaker фесту** — `job_state.fest_poll_open_until`, поріг 2 блоки поспіль, пауза 30 хв; спільний
  для обох джоб і **окремий** від `untappd_profile_http_open_until`, хоча кука й проксі ті самі:
  фестивальний блок не глушить нічний `refreshAllUntappd`, і навпаки. `CookieExpiredError` — алерт
  адміну, не блок. У куковому клієнті (`createHttp` з `redirect: 'manual'`, #809, спільному для фестивального ока/меню та `refreshAllUntappd`) `CookieExpiredError` кидається **лише** коли `Location` HTTPS-редиректу на той самий origin веде на `/login`; безпечні same-origin HTTPS-редиректи (зміна slug) прозоро проходять до 3 хопів зі збереженням куки й проксі. Редиректи без `Location`, на інші origin або через незахищений HTTP кидають `HttpError`. Перехід trip/recover — алерт адміну.
- **Око ноута** (`scripts/fest-eye`, окремий `package.json` з `playwright-core`; у проді не працює):
  persistent-профіль справжнього Chrome (тека `scripts/fest-eye/profile/` у `.gitignore` — там сесія
  Untappd), у вікні: локація меню раз на 3 хв, інші раз на 6 хв (`eyeTasks`); якщо `stitched=false` —
  «Show More» через `fetch` зсередини сторінки (сесія браузера) і `POST /fest/feed` з курсором, ≤ 3
  сторінки, ≤ 5 на першому читанні локації у вікні; меню раз на 2 год; `502 blocked` (стрічка чи меню) →
  пауза 10 хв і звуковий сигнал (так само на «Show More»: 403/429 або сторінка-челендж Cloudflare за будь-якого статусу; простий 503 — збій, повтор за хвилину). Каденс рахує лише успішні читання — читання успішне, лише коли **кожна** його сторінка дійшла; невдала задача повторюється не
  раніше ніж за хвилину.
- **Модель читання** `buildFestView` — єдине місце, де БД зустрічається з чистими функціями ядра:
  статуси з'єднуються через `beers.untappd_id` (чекіни локацій несуть bid), пиво меню без bid —
  завжди `unknown`; повнота історії учасника — `countCheckins` / `checkin_sync_state.profile_total`,
  без синку — `null` («невідомо»), не `0`.
- **Бот `/fest`** (працює в групі й у приватному чаті; не в каталозі команд і не гейтиться містом):
  у групі без команди — створює команду для `chat_id` + кнопки «🟢 Почати день» / «🔴 Закінчити день»
  (див. «Присутність»; «Почати день» від не-учасника — вступ, вимагає прив'язаний Untappd; відмова —
  спливним вікном лише тому, хто натиснув, у чат нічого не пишеться, #844; кнопка «Я в команді» старих
  повідомлень, `fest:j`, працює як раніше); інакше — рейтинг секцій із кнопками деталей і тими самими
  двома кнопками дня (деталі секції: під пивом рядок статусу лише для `on_tap`/`not_seen`; пиво з `unknown` іде без нього, а під заголовком секції — один рядок `❔ без статусу: N`, де N — те саме `❔` рейтингу; callback несе 10-символьний sha1 секції:
  ліміт Telegram — 64 байти). `/fest targets` (причини, «без рейтингу» окремо, повнота історії, `➖`),
  `/fest add <текст>` (пошук у меню, `➕`), `/fest stands` (CSV-документ з підписом `/fest stands`,
  `секція;поверх;стенд`, заголовок лише в першому рядку, лапки не підтримуються — рядок з `"` відхиляється),
  `/fest menu` (ручне перечитування через breaker фесту). Змінювати Target-и може лише учасник команди.
  Кожна відповідь обрізається до ліміту Telegram (4096) рядок за рядком із рядком «не вмістилося: N»
  (якщо не вміщаються навіть заголовок і підсумок — лишаються цілі рядки без розмітки й «…»: тег
  може відкритися до зрізу й закритися після);
  кнопок рейтингу — щонайбільше 60. Вибір команди в приватному чаті повторює початкову підкоманду
  (`fest:t:<team>:<sub>:<запит>`, запит обрізано до 64 байтів callback).

#### Фестивальний режим — черга, «випито», алерти (план 3)

- **Черга келихів** (`fest_queue`): «🍺 Взяв» під деталями секції (до 20 кнопок, `fest:q:<team>:<beer>`)
  або `/fest take <текст>` (пошук у меню; збігів більше за 8 — показано перші 8 і рядок «Показано 8
  з N — уточніть запит», #873), або `/fest take <посилання на пиво в Untappd>` (дизайн
  `2026-10-15-fest-queue-reality-design.md`). Посилання — повне `https://untappd.com/b/<slug>/<bid>`
  або коротке `https://untp.beer/<код>` з кнопки «Поділитися»: коротке розгортається одним `GET` без
  переходу за редиректом (5 с), bid береться з `Location` на `untappd.com/b/…`; сторінка Untappd не
  відкривається, інших хостів бот не запитує. Пиво за посиланням береться одразу й **не мусить бути
  в меню**: шукається в `beers` за `untappd_id`, а якщо його там нема — читається MCP `get_beer` (той
  самий клієнт, що й у фест-кронів; без breaker і поза бюджетом ока локацій) і пишеться
  `upsertBeerByBid` з `untappd_id_source = 'checkin'`. `untp.beer` відповів редиректом не на
  пиво або `404`/`410` — «це посилання не на пиво»; будь-що інше (таймаут, мережа, `429`, `5xx`,
  сторінка замість редиректу), або пива нема в БД, а MCP
  не налаштований чи не відповів — «не вдалося дізнатися, спробуйте ще раз». У черзі й
  на етикетці пиво поза меню — без секції. Одна IMMEDIATE-транзакція: `glass_no = MAX + 1` у межах
  команди по черзі **й** скасованих номерах (`fest_glass_removed`) — номери не перевикористовуються й
  збігаються з наперед надрукованими наліпками — + рядок
  `fest_print_jobs` зі статусом `queued`. Лише учасник команди; кнопка «Взяв» і пошук — лише пиво з меню фесту команди.
  Повторне «Взяв» того ж учасника на те саме пиво протягом 30 с (`REPEAT_TAP_MS`) повертає той самий
  келих, а не новий: подвійний тап у натовпі ймовірніший за два однакові келихи за пів хвилини.
  Вікно повтору обмежене з обох боків (`[at − 30 с, at]`): келих, датований пізніше за цей тап, повтором не є.
  Кнопка, натиснута після того, як закрилося останнє вікно фесту, нічого не ставить у чергу.
  Відповідь на «Взяв» несе кнопку `↩️ Скасувати №N`.
- **Скасування келиха**: кнопка `↩️ Скасувати №N` (`fest:u:<team>:<glass>`) під відповіддю «Взяв» або
  `/fest drop <№>`; будь-який учасник команди. Обидва діють, поки фест поточний або попереду (як
  «Взяв» і всі `/fest …`, до 30 хв після останньої сесії): черга фесту, що минув, — його запис. `removeGlass` в одній
  IMMEDIATE-транзакції видаляє рядок `fest_queue` (його `fest_print_jobs` іде каскадом) і пише номер
  та `id` рядка в `fest_glass_removed`. Номер у обіг не повертається, а `takeBeer` вставляє `id` явно
  (`MAX` по черзі й надгробках + 1): `fest_queue.id` без `AUTOINCREMENT`, і SQLite віддав би видалений
  верхній `id` новому келиху, а пізній звіт станції про скасоване завдання позначив би надрукованою
  його наліпку. Повтор «Взяв» шукає лише в черзі, тож тап після скасування дає новий келих. Келих, який уже закрив чекін (`closeQueue`) або відмітка `☑️`, не скасовується:
  без нього чекін перейшов би на інший келих того ж пива, а відмітка — слово людини, що келих був. Відповідь у чат називає пиво і, якщо
  наліпку вже надруковано, просить її викинути; інакше — «не друкуватимемо; якщо вийде — викиньте»
  (станція могла вже взяти завдання; її пізній `printed` дістає 404). Кнопка знімається з повідомлення.
  Хто скасував — не зберігається.
- **«Випито»** не зберігається: `closeQueue` рахує його з чекінів учасника з тим самим пивом,
  зробленим не раніше ніж за 10 хв до `added_at`, і показує `checkin_id`, що це довів. Джерела —
  історія учасника (`checkins` активного власника історії) і авторські рядки `venue_checkins`
  (`lower(untappd_user) = lower(untappd_username)`); рядок без автора не закриває нічого. Час з обох
  таблиць нормалізується до ISO `Z` (`checkins.checkin_at` — `YYYY-MM-DD HH:MM:SS` без зони).
  Один чекін доводить один келих: для кожного учасника келихи в порядку черги зіставляються з
  найранішим ще не використаним чекіном (за `checkin_id`: той самий чекін з історії й з рядка локації — один), тож два келихи одного пива потребують двох чекінів.
  Без чекіну — `⏳`, не «не пив». Закриття рахується лише для учасників, на яких келих **чекає**
  (присутність, нижче): келих, що не чекає на учасника, його чекінів не забирає, і в рядку його нема.
  Учасник, який відмітив келих сам (`☑️`, `fest_glass_marks`), закрив його без чекіну, і його чекін
  цього пива дістається наступному келиху (дизайн `2026-10-15-fest-queue-reality-design.md`).
- **Присутність** (`fest_presence`, міграція 51): явні `/fest start` / `/fest end` (і кнопки «🟢 Почати
  день» `fest:ps:<team>` / «🔴 Закінчити день» `fest:pe:<team>`; «Почати» від не-учасника з Untappd —
  вступ і старт, «Закінчити» від не-учасника — спливне «це для учасників», нічого не пишеться) пишуться; неявний старт — свій «Взяв»
  (`fest_queue.added_by`) і свій авторський чекін на локації фесту — читається з наявних таблиць, не
  копіюється. Інтервали: старт відкриває (якщо закрито), `end` закриває. Старт належить сесії, в яку
  потрапляє (від години до її відкриття, `SESSION_LEAD_MS`, до її кінця), і незакритий інтервал
  закінчується з нею; старт поза всіма сесіями триває мить. Після явного `end` день у тій самій сесії
  знову відкривають лише явний `start` або свій «Взяв», а не чекін на локації.
  Келих **чекає** учасників, чий інтервал перетинає `[added_at, added_at + 40 хв]` (межі включно,
  `TABLE_MS`); келих, що не чекає нікого, закритий.
- **Відмітка** `☑️`: `/fest drank` — кнопки `☑️ №N <пиво>` (`fest:d:<team>:<glass>`, до 20, решта —
  рядок «і ще N») на келихи фесту, які чекають на мене і які я не закрив; `/fest drank N` — одразу.
  Відповідь із кнопкою `↩️ Зняти відмітку №N` (`fest:du`, лише своя). Келих, що на мене не чекає, —
  відмова; закритий моїм чекіном — «уже закрив твій чекін». Кнопки — лише учасник і лише поки фест
  поточний або попереду.
- **Дубль**: «Взяв» / `/fest take` того самого пива, поки його відкритий келих ще на столі (`added_at ≥
  now − 40 хв` і хтось очікуваний не закрив), нового келиха не дає — «Уже в черзі: №N». Перевірка —
  у тій самій IMMEDIATE-транзакції, після повтору тапу (`REPEAT_TAP_MS` повертає той самий келих, як
  і раніше).
- **`/fest queue`** — **стіл**: відкриті келихи, взяті за останні 40 хв; **`/fest queue all`** — усі
  відкриті келихи фесту. Унизу рядки схованого: «Сховано, бо всі вже закрили (✅/☑️): N» (дизайн
  `2026-10-15-fest-queue-hide-done-design.md`) і на столі «Старші за 40 хв і ще не закриті: N —
  /fest queue all». Рядок `№7 <пиво> (секція) · взяв <ініціали>` і `✅` чекін / `☑️` відмітка / `⏳`
  на кожного учасника, на якого келих чекає; URL-кнопки на сторінку пива в Untappd для перших 20
  показаних із bid. Черга читає пиво через `fest_queue.beer_id`, а не через Target-и: пиво перестає
  бути Target, щойно його хтось випив, а в черзі лишається.
- **Алерти в групу** (`runFestAlerts`, власний крон `* * * * *`, **незалежно від кукового клієнта** —
  око ноута може бути єдиним джерелом; no-op поза вікнами опитування): для кожної команди активного
  фесту Target-и зі статусом `on_tap`, ще не оголошені в цій сесії (`fest_alerts_sent (team, session_no,
  beer)`). «Перший чекін» — найраніший чекін цього bid на локаціях фесту від початку вікна опитування
  сесії. Не старший за 15 хв (`ALERT_FRESH_MS`) → блок «🆕 З'явилося на крані», інакше → «🍺 Уже
  наливають» того самого повідомлення: так перший тік сесії, простій бота й запізніле око дають
  зведення без окремого детектора дірок. Рядок: `• <пиво> — <броварня> · <секція · стенд> · перший
  чекін HH:MM` (Europe/Warsaw). Рядки `fest_alerts_sent` пишуться **після** того, як Telegram прийняв
  повідомлення: збій надсилання повторюється наступним тіком. Мова — мова першого учасника, інакше uk.
  Команди обробляються по черзі й незалежно: збій однієї (бота вигнали з чату) не глушить інших, а
  надсилання, що не завершилося за 20 с (`ALERT_SEND_TIMEOUT_MS`), вважається невдалим і повторюється
  наступним тіком (якщо воно все ж дійшло — група побачить алерт двічі, це дешевше за завислу джобу).
  По черзі — щоб не впертися в ліміт частоти Telegram.
  Повідомлення набирається рядками, доки вміщається в ліміт Telegram; оголошеними записуються лише
  пива, що в нього потрапили, решта йде наступним тіком. Кожне текстове поле рядка (назва, броварня,
  місце) обрізається до 120 UTF-16 code units (`ALERT_FIELD_MAX`; саме їх рахує ліміт Telegram), лише між
  графемами — прапор чи емодзі не розрізаються, тож будь-який рядок вміщається в порожнє
  повідомлення й не може назавжди заблокувати чергу оголошень. Перший чекін із часом, який не розбирається
  або випереджає годинник бота більш ніж на 5 хв (`CLOCK_SKEW_MS`), не оголошується.

#### Фестивальний режим — MCP: стрічки команди (план 4)

- **Джерело:** сторонній Untappd MCP (`FEST_MCP_URL`) під OAuth-токеном власника; без `FEST_MCP_URL`
  модуль вимкнено, і закриття черги тримається лише на авторських рядках локацій.
- **Вхід** — разово на ноуті, `npx tsx scripts/fest-mcp-login.ts --out <файл>`: DCR, PKCE, редирект на
  `localhost:8765`, scope звужено до `untappd:read`; ім'я власника (`get_my_profile` → `user.user_name`)
  пишеться в той самий файл; перевірка — один `get_untappd_api_usage` і один запис friend feed
  через парсер бота. Токени не друкуються ніколи. Файл переносить людина в `FEST_MCP_OAUTH_FILE`
  (за замовчуванням `/var/lib/warsaw-beer-bot/fest-mcp-oauth.json`, `600`).
- **Файл токена** (`FileOAuthProvider`) переписується атомарно (`.tmp` з `0600` → `rename`) при кожному
  збереженні: сервер може видати новий refresh token. На сервері провайдер ніколи не починає вхід —
  `McpLoginRequired`; `invalidateCredentials` не реалізовано свідомо: мертвий токен лишається у файлі,
  і алерт каже людині перелогінитись, а не тихо стирає стан.
- **`runFestFriendFeed`** (хвилинний крон, незалежний від кукового клієнта; у вікні опитування раз на
  5 хв): `get_my_friend_feed` і `get_user_checkins(<власник>)`, кожна від свого курсора
  (`job_state.fest_friend_feed_min_id`, `fest_owner_feed_min_id`). З `minId` Untappd ігнорує `limit` і
  віддає найновіші 25 (проба 2026-09-30), тож повна сторінка догортається `maxId` під тим самим
  `minId`, щонайбільше 4 сторінки; після цього — дірка: курсор однаково йде на найновіший запис, дірка
  логується й дає алерт (раз на 6 год). Перший тік без курсора читає одну сторінку. Запис: чекін на
  локації фесту → `venue_checkins` (`friend_feed`, з автором); чекін учасника будь-якої команди фесту
  (без регістру; якщо той самий Untappd прив'язали кілька учасників — кожному) → `upsertBeerByBid` +
  `mergeCheckin` під ключем історії учасника — це закриває черги
  й знімає пиво з Target-ів. Рядки й курсор пишуться однією транзакцією. Покриття (`fest_coverage`)
  з MCP не пишеться: стрічка друзів — не вся стрічка локації. Відповідь розбирається з `content[0].text`
  (JSON тіла Untappd); `rating_score: 0` — без оцінки.
- **Breaker** `job_state.fest_mcp_open_until` (2 збої поспіль → 30 хв), окремий від HTML-очей.
  Збій — лише недоступність MCP: транспорт, тайм-аут, помилка інструмента (`isError`). Відповідь
  незрозумілої форми (`bad_shape`, `McpShapeError`) означає, що MCP відповів: для breaker це успіх.
  Таку стрічку пропущено, інші стрічки того самого прогону читаються, а адміну раз на добу приходить
  «MCP <інструмент> відповідає у формі, яку бот не розуміє» (`fest_mcp_shape_alert_at`; дизайн
  `2026-10-19-fest-mcp-shape-breaker-design.md`, #883). Порожня відповідь без новіших за `minId`
  — голий `{"count":0,"items":[]}` — це порожня сторінка, а не `bad_shape` (#884).
  Відхилений токен → алерт «запусти fest-mcp-login» (раз на 6 год, `sendThrottledAlert`).
  З'єднання (discovery, refresh, handshake) і кожен виклик обмежені 30 с; невдале з'єднання закривається.
  Скрипт входу завершується з помилкою й не радить переносити файл, якщо перевірка не пройшла.
- **Keepalive** (`runFestMcpKeepalive`): раз на добу і поза фестом — `get_untappd_api_usage`; невдача —
  повтор щогодини й алерт одразу. Мета — дізнатися про смерть refresh token до фесту, а не на ньому.

#### Фестивальний режим — MCP: стрічки локацій (дизайн `2026-10-02-wfp-mcp-venue-eye-design.md`)

- **`runFestMcpVenues`** — у тому ж MCP-кроні, після стрічки друзів; лише у вікні опитування. Читає
  стрічки всіх трьох локацій фесту через `get_venue_checkins`: локацію меню — раз на 3 хв і першою, дві
  інші — раз на 6 хв. Без браузера, Cloudflare і куки; ноут і серверне око лишаються запасними.
- **Читання** — від головної сторінки вниз через `maxId`, ніколи через `minId`: Untappd відмовляє на
  `minId`, старший за 10 днів, а з `minId` віддає ті самі найновіші 25 (проба 2026-10-02). Зупинка — на
  сторінці, що містить курсор локації (`job_state.fest_mcp_venue_cursor:<festId>:<sessionNo>:<venueId>`,
  найновіший чекін, який це око там бачило в цій сесії); без курсора (перше читання сесії) — на
  сторінці, що сягає `start_at сесії − 60 хв`; сторінка, де Untappd надіслав менше 25 записів, — дно
  (рахується надіслане, не розібране); повна сторінка без жодного розібраного запису — дірка. Щонайбільше 4 сторінки, далі дірка: курсор однаково йде на найновіший чекін, а дірка
  лишається видимою в покритті як `❔`.
- **Запис** — кожна сторінка через `ingestCheckinRows` з оком `mcp_venue`: ті самі правила покриття,
  що й для HTML (головна сторінка доводить `[найстаріший, fetchedAt]`, сторінка під `maxId` — до часу
  чекіну `maxId`). Покриття пишеться лише коли Untappd позначив сторінку `mem: false` і парсер розібрав
  усі її записи; кешована сторінка (`mem: true` або без поля) чи сторінка з відкинутим записом дає
  чекіни, але не покриття.
- **Бюджет** — щонайбільше 60 викликів `get_venue_checkins` за ковзну годину
  (`job_state.fest_mcp_venue_calls`). Коли годину витрачено, читання відкладається: записане лишається,
  курсор не рухається, решта локацій тіку чекає; у breaker це не йде.
- **Збої** — breaker спільний зі стрічкою друзів (`fest_mcp_open_until`): той самий сервер і той
  самий ліміт 100 викликів/год **на акаунт** (ділиться з конектором власника). Результат у breaker
  пишеться лише в тік, де було читання; відповідь незрозумілої форми — не збій (див. breaker стрічки).
  Збійна локація не рухає курсор і повторюється у своєму
  каденсі (`fest_mcp_venue_attempt_at:<venueId>`), а не щохвилини; інші локації тіку читаються далі.

#### Фестивальний режим — нагляд за очима (дизайн `2026-10-19-fest-status-eyes-design.md`, #885)

- **Ранковий статус, підсистема «Фест».** Фест у статусі, поки йде або попереду, і ще 24 год після
  останньої сесії (`recentOrNextFests`; фест у сесії має перевагу); після кінця вік меню не судиться. Судиться сесія на зараз
  (`[start_at, now]`) або остання, що скінчилася в межах 24 год (цілком). Для кожного **увімкненого**
  ока — найдовший відрізок сесії, не покритий його власними спанами `fest_coverage` на головній
  локації (`menu_venue_id`); понад поріг — 🟡 `<око> не покривало головну локацію N хв (з HH:MM)`.
  Пороги: MCP 15 хв, сервер 30 хв, ноутбук 15 хв (`EYE_GAP_MS`). Увімкненість — з конфігурації: MCP —
  `FEST_MCP_URL`, сервер — `UNTAPPD_SESSION_COOKIE`; налаштоване, але жодного разу не прочитане око —
  рядок на всю сесію. Ноутбук рахується, лише якщо в цій сесії вже покривав будь-яку локацію фесту. Коли увімкнені
  і MCP, і ноутбук, — ще 🟡 `головну локацію N хв не покривали ні MCP, ні ноутбук`, якщо їхня спільна
  дірка понад 30 хв. Сума покриття всіх очей не судиться: на WFP22 вона була 99–100% при мертвому MCP.
- **Живий алерт адміну — лише «бот сліпий»** (`src/jobs/fest-blind.ts`, у щохвилинному кроні алертів
  фесту): у межах **реальної** сесії (без ±30 хв), коли жодне око не покривало головну понад 10 хв —
  `now − max(start_at, останній to_at)`; відлік не раніше початку сесії. Не частіше разу на годину
  (`fest_blind_alert_at`).
- **Тиша в сесії** (`src/jobs/fest-notice.ts`): у реальній сесії решта фестових сповіщень адміну —
  протухла кука, trip/recover обох фестових breaker-ів, відхилений MCP-токен, незрозуміла відповідь,
  пропущені чекіни — не шлеться, а пише `job_state.fest_notice_at:<ключ>` (час останньої). Перевірка
  йде **до** слота тротлінгу, тож проблема, що пережила сесію, після неї шлеться як раніше. Збій запису
  — сповіщення йде. Статус показує кожну таку подію в судженій сесії: 🟡 `у сесії: <що> (востаннє о
  HH:MM)`. Поза сесією все шлеться, як і раніше.

#### Фестивальний режим — станція друку (план 5)

- **`/fest printer`** — лише в приватному чаті й лише учаснику команди: створює станцію
  (`fest_print_stations`, міграція 43: SHA-256 токена, команда, термін — кінець останньої сесії фесту
  + 1 доба) і шле посилання `<FEST_PRINT_BASE_URL>/fest-print#t=<токен>` (за замовчуванням
  `https://beer-api.ysilvestrov-ai.uk`). Будь-де, крім приватного чату, посилання не шлеться ніколи. Токен станції окремий від токена розширення (той один на людину).
- **`GET /fest-print`** — сторінка станції; **`GET /fest-print/niimbluelib.min.js`** — вендорена
  NiimBlue 0.47.0 (MIT, без змін, sha256 у `src/api/fest-print/vendor/README.md`); обидва без
  авторизації. Префікс `/fest-print` лежить поза `/fest/*`, тож токен людини до станції не доходить.
- **`GET /fest-print/jobs`** (Bearer станції) → `queued` і `failed` етикетки її команди (номер, виробник, пиво,
  ініціали, статус, спроби, помилка); **`POST /fest-print/jobs/:id/printed | failed {error} |
  requeue`** — лише рядок своєї команди (інакше `404`); помилка обов'язкова й непорожня (інакше `400`),
  обрізається до 200 символів. Список черги віддається з `Cache-Control: no-store`.
  Невідомий, чужий або прострочений токен → `401`.
- **Сторінка** (Chrome на Android): токен із фрагмента → `localStorage`; «Підключити принтер» (жест);
  опитування раз на 5 с; «Друкувати все» — `queued` по одному через NiimBlue, кожна звітується;
  «PNG» (`canvas.toBlob`) — для застосунку Niimbot; «Ще раз» для `failed`. Етикетка: `№N` великим
  зліва; праворуч три рядки — виробник, назва пива (кожен в один рядок із «…»), ініціали; розмір у мм
  (40×12 за замовчуванням), 8 точок/мм. Після підключення висота друку не більша за голівку моделі
  (`printheadPixels`; D11 — 96 точок, 12 мм): вищу етикетку станція друкує смугою висоти голівки й
  каже про це в статусі. Поле «Відступ, мм» (0–4, за замовчуванням 0,5) лишає порожню смугу зверху й
  знизу; розмір і відступ зберігаються в `localStorage`. Дизайн: `2026-10-14-fest-label-brewery-design.md`.

#### `POST /admin/enrich-failures/review` — тріажна розмітка провалу

Авторизація: `Authorization: Bearer <ADMIN_API_TOKEN>` — окремий адмін-токен на
маршрутах `/admin/*` (не per-user токен з `api_tokens`); constant-time порівняння
(захист від timing-атак). Якщо `ADMIN_API_TOKEN` не задано в `.env` — ендпоінт
повертає `503 { error: "admin disabled" }`.

**Запит** (`Content-Type: application/json`):
```json
{ "beer_id": 123, "review_class": "parser_bug", "note": "optional note" }
```
`beer_id` — обов'язкове; `review_class` — один з: `parser_bug`, `matcher_bug`,
`not_on_untappd`, `unidentifiable`, `not_a_beer`; `note` — опційний рядок. `not_on_untappd` цей роут ствердити не може (`422 refused_unproved_absence`) — доказ відсутності дає лише проба.

**Відповіді:** `200 { status: "reviewed", beer_id, review_class }` — розмітка збережена; `400` — невалідний або
відсутній `review_class`; `401` — токен невалідний або відсутній;
`404` — `beer_id` не знайдено в `enrich_failures`; `503` — `ADMIN_API_TOKEN` не задано.

Повторний `recordEnrichFailure` на тому самому пиві скидає `review_class`/`review_note`/
`reviewed_at` до `NULL` **лише коли `candidates_count` перетинає межу `0 ↔ >0`** — тоді рядок
знову з'являється в тріажі; інакше класифікація зберігається (§3.13). Рядок із `decision_id` зберігає її завжди.

### Data-agent — окремий процес (A2A, лише читання; юніт ставить людина)

Дизайн: `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md`. Процедури
(розгортання, конфігурація, контракт CLI з таблицею рішень, доказ реплею, застосування вердиктів,
експлуатація, обмеження): **`docs/data-agent.md`**. Тут — інваріанти.

- **Призначення.** Вузький детермінований сервіс біля БД, без LLM, для агента, що чинить
  `orphan-triage` issue ззовні прод-ноди. Виконує лише іменовані операції (skills) `snapshot`,
  `search`, `adjudicate`, `closeout`, `apply`, `decide`, `run-start`; список складається лише в `src/data-agent/start.ts`. Довільного
  SQL і виконання коду викликача немає.
- **Процес і юніт.** Точка входу `src/data-agent/index.ts` (`dist/data-agent/index.js`), **не**
  частина процесу бота. Юніт `deploy/wbb-data-agent.service`: користувач ОС `wbb-data-agent`,
  `ProtectSystem=strict`, `ReadWritePaths=/var/lib/warsaw-beer-bot` (право запису дає не цей рядок, а
  ACL — див. «БД»), `StateDirectory=wbb-data-agent`
  (0700), `Restart=on-failure` з межею 5 стартів за 300 с, `ConditionPathExists` на точку входу (після
  відкату коду за коміт, що її приніс, старт пропускається, а не циклиться). Між юнітами бота й
  data-agent немає `Requires=`/`PartOf=`/`BindsTo=`. **Рівно один екземпляр** на теку стану: на
  цьому стоїть правильність бюджету. Юніт, `sudoers` і env-файл ставить людина
  (`deploy/install-data-agent.sh`, кроки — `docs/data-agent.md` §2; PR, що їх міняє, —
  `[deploy:hold]`). `deploy.sh` після рестарту бота перезапускає встановлений юніт через
  `sudo -n`; збій — попередження, код виходу деплою не змінюється.
- **БД.** Усе, крім `apply`, `decide` і `run-start`, працює через `openReadOnlyDb` (`readonly: true`). У `bot.db` пишуть рівно
  три операції — `apply` (стадія 3а), `decide` (рішення за мерджем) і `run-start` (один рядок `agent_runs` на
  старт прогону агента, `{ agent: 'claude' | 'agy' }`, час — годинник сервісу; ім'я агента — слово викликача,
  токен у агентів спільний): через власний опенер `openWritableDb`
  (`src/data-agent/write-db.ts`), який відкривається на один виклик, не виконує міграцій і не міняє
  `journal_mode`; записують лише наявні `applyVerdicts`, `pinMatch` і `recordAgentRun`. Тест графа імпортів тримає, що опенер
  досяжний лише з `start.ts` і передається лише в `apply`, `decide` і `run-start`. Право на хості — POSIX ACL для
  `wbb-data-agent` на три файли (`bot.db`, `bot.db-wal`, `bot.db-shm`) і типовий ACL теки, щоб нові
  `-wal`/`-shm` його успадкували; тека для сервісу незаписна (створити чи видалити файл він не
  може). Ставить і перевіряє це `deploy/install-data-agent.sh`; він відмовляє до будь-якої зміни, якщо
  теку може писати ще хтось (`other` чи група теки з `w`) або на теці чи файлах БД є інший іменований запис ACL.
  Після гранту «лише маркери» тримає код, а не ОС. Без гранту сервіс стартує як раніше, а `apply` відмовляє `db_not_writable`;
  `adjudicate` у кожній відповіді каже `applyWritable`.
- **Skill `apply`.** Приймає лише `verdictId`, який видав цей сервер. До відкриття БД на запис
  відмовляє: `unknown_verdict` (id не видано чи файл прибрано), `stale_verdict` (проба старша за 4
  години або з майбутнього), `revision_mismatch` (ревізія сервісу невідома, або `code_revision` у
  файлі відсутня, `null` чи інша), `db_not_writable`, якщо файл за шляхом БД — уже не той (пристрій та
  inode), який сервіс відкрив при старті (БД відновили чи замінили: до рестарту `apply` відмовляє, а
  `applyWritable` — `false`); файл звіряється до й після відкриття хендла на запис, а при старті — до
  й після відкриття довгоживучого хендла (розбіжність зупиняє старт). Рівність ревізій доводить лише, що пробу й запис робив той самий
  зібраний код; що фікс у ньому є, доводить `deployed` у викликача. Відповідь називає записане
  (`marked`, `rescuedMarked`), уже наявне, кожен пропущений рядок із причиною і `tally` файла —
  `inconclusive` та `already_marked` не пишуться ніколи (`already_marked` проба з #1087 не видає; поле лишилось для старих файлів). Повторний виклик нічого не міняє.
  Сервіс пише в теку стану: денний бюджет, файли вердиктів (0600, 7 днів), зліпки (не більше 10);
  теки, які створює, — 0700, файли — 0600. Файловий маршрут віддає лише звичайний файл, не симлінк.
- **Рішення за мерджем і skill `decide`** (дизайн:
  `docs/superpowers/specs/2026-12/2026-12-05-agent-decisions-pin-design.md`). Людина приймає рішення
  мерджем PR, операцію виконує сервіс. Рішення — файл `decisions/<id>.json` (сувора схема
  `src/domain/decision-file.ts`, `<id>` = `<дата>-pin-<beer_id>`); PR, що додає чи міняє файл у
  `decisions/`, не міняє нічого іншого, а в `decisions/` не більше одного файла на рядок (лінтер
  `npm run decisions:lint` у CI). `decide` викликає агент triage-fixer — лише для власних змерджених
  PR з рішенням; файл, покладений на `main` інакше, сервіс виконав би, але ніхто його не викликає.
  Каталог на хост не їде: мердж такого PR нічого не деплоїть. `decide` приймає лише `decisionId`, а зміст бере сам із
  публічного API GitHub без токена, за одним sha голови `refs/heads/main`: файл є, останній коміт
  файла належить змердженим у `main` PR, кожен із них міняв лише `decisions/`, і вміст дорівнює
  тому, що приніс найновіший із них (`src/data-agent/merge-proof.ts`). Далі звіряє з поточним
  станом усе, що називає файл: рядок-сирота той самий (броварня, назва, ABV) і досі без іншого bid,
  набір написань на кранах той самий, чинної диспозиції немає, власник bid той самий (`set` чи
  `merged` у той самий запис), а цільове пиво, прочитане з Untappd за bid, має ті самі броварню й
  назву. Звірки стану повторюються всередині транзакції запису `IMMEDIATE` перед `pinMatch`;
  розбіжність відкочує все. Відмови: `decision_not_merged`, `decision_invalid`, `decision_stale`,
  `pin_would_not_hold` (злиття для рядка без лінків кранів не тримається) — кінцеві;
  `github_unavailable`, `target_unavailable` — «ще не виконано». Журналу немає: «вже виконано»
  виводиться зі стану, тож **змерджений файл — чинна згода, доки він лежить на `main`**; щоб
  відкликати, пін знімають руками, а файл видаляють окремим PR. Чи мерджила саме людина, дані
  GitHub не доводять: це тримає правило «агент не мерджить», як і для «мердж = деплой».
  **Другий вид — перемап** (дизайн: `docs/superpowers/specs/2026-12/2026-12-08-agent-decisions-remap-design.md`):
  файл `<дата>-remap-<from>-<to>` переносить названі рядки (1–20) з `orphan-triage` issue `from` на
  `to`. `decide` переносить лише тоді, коли кожен рядок досі на `from` з тими самими броварнею, назвою
  (`beers`) і маркером `unrescued`, без доказу порятунку під `from` (або вже на `to`), а `to`, прочитане з
  публічного API GitHub, — відкрите issue (не PR) з міткою `orphan-triage` і блоком `triage-scope`,
  якому рядок не суперечить (`rowSatisfiesScope` — у транзакції запису, на рядках, якими вони є під замком). Перенос —
  усе або нічого; він знімає маркер `unrescued`, `review_class` не чіпає; маркер чужого issue на рядку,
  що вже на `to`, теж знімається. Untappd не викликається. «Вже виконано» — усі рядки на `to` без
  маркера чужого issue. Лінтер не пропускає два перемапи одного рядка з того самого issue й цикл
  перемапів рядка: зворотний перемап видаляє файл прямого. `from` = `0` — рядки без issue (лише класи
  `matcher_bug`/`parser_bug`).
  **Третій вид — звільнення** (дизайн: `docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md`): файл
  `<дата>-release-<from>` називає рядки (1–20), які виходять з issue `from` (`0` — без issue), і відповідь
  власника на кожен: `not_on_untappd` («ні» — рядок лишається сиротою, лукап раз на ~30 днів), `keep`
  («відкласти» — дефект справжній, клас лишається) або, лише з `0`, `retry` (один безкоштовний лукап,
  прив'язаний до `rearm_count` рядка). `decide` звіряє issue, броварню, назву, клас, маркер, `outcome`, списання,
  bid і відсутність чинного доказу порятунку — усе або нічого; «ні» й «відкласти» очищають issue й маркер, дописують
  нотатку й ставлять `enrich_failures.decision_id`; лічильник лукапів не міняється. Вердикт `not_on_untappd` тут
  спирається на згоду власника, а не на пробу. «Вже виконано» — `decision_id` рядка дорівнює id файла (для
  `retry` — лічильник ре-армів більший за названий або запису провалу немає). Untappd і GitHub-issue не
  читаються. Лінтер: рядок виходить з одного `from` не більше ніж одним файлом `release`; звільнення з issue —
  перехід на `0` у спільній із перемапами перевірці циклів, звільнення з `0` переходом не є.
- **Оточення.** Власна вузька схема (`src/data-agent/env.ts`, 14 ключів, таблиця з типовими
  значеннями й межами — `docs/data-agent.md` §3) у файлі `/etc/wbb-data-agent/data-agent.env`
  (власник `wbb-data-agent`, 600; не в `/etc/warsaw-beer-bot/`). `loadEnv` бота не викликається:
  Telegram-токена й ключів бота в цього процесу немає. `DATA_AGENT_PUBLIC_URL` — та сама адреса, яку
  клієнти беруть за `DATA_AGENT_URL`; це голий http(s)-origin (без логіна й пароля, шляху, запиту,
  фрагмента), бо картка публікує його без автентифікації. `DATA_AGENT_ADJUDICATE_RESERVE` мусить бути менше за
  `DATA_AGENT_SEARCH_DAILY_LIMIT`, інакше сервіс не стартує.
- **Транспорт.** A2A v1.0 (`@a2a-js/sdk`, Express), биндинги JSON-RPC (`/a2a/jsonrpc`) і HTTP+JSON
  (`/a2a/rest`); слухає `127.0.0.1`. Без токена відповідають лише `/healthz` і
  `/.well-known/agent-card.json`; будь-який інший шлях і метод без чинного
  `Authorization: Bearer <DATA_AGENT_TOKEN>` — `401 {"error":"unauthorized"}`. Порівняння токена — за
  сталий час. Помилки віддаються фіксованим JSON без стека й шляхів. Задачі живуть у пам'яті
  (завершена — 15 хв, не більше 500); після рестарту задача невідома, перезапуску немає.
- **Тексти статусів** задач — лише фіксовані: `started`, `done`, `unknown skill`,
  `skill failed: <id>`, `refused: <причина>` із закритого списку `invalid_input`, `busy`,
  `circuit_open`, `budget_exhausted`, `canary_failed`, `unknown_verdict`, `stale_verdict`,
  `revision_mismatch`, `db_not_writable`, `decision_not_merged`, `decision_invalid`,
  `decision_stale`, `pin_would_not_hold`, `github_unavailable`, `target_unavailable`; тексту запиту й повідомлень винятків у
  відповіді немає.
- **Skill `snapshot`.** Будує SQLite-зліпок **конструктивно з allowlist** таблиць і колонок
  (`src/data-agent/snapshot-allowlist.ts`): `beers`, `beer_aliases`, `enrich_failures`, `match_links`,
  `taps`, `tap_snapshots`, `pubs`, `legacy_orphan_dispositions`, `schema_version`. Колонка джерела,
  якої немає в allowlist, — помилка побудови, не мовчазний пропуск: нова міграція на цих таблицях
  мусить оновити allowlist у тому ж PR. Політика `replace` зберігає `NULL` і підставляє константу
  замість непорожнього значення: `beers.untappd_id_source` → завжди `NULL`;
  `legacy_orphan_dispositions.operator`/`reopening_operator` → `'redacted'`. Зліпок несе лише таблиці
  й індекси (без тригерів) і не призначений для `migrate()`. Результат — gzip у
  `<DATA_AGENT_STATE_DIR>/snapshots/<uuid>.db.gz`, який віддає `GET /files/snapshots/<uuid>`;
  артефакт несе URL, `sha256`, розмір, версію схеми, кількість рядків по таблицях, `builtAt` (коли
  прочитано дані) і `reused`. Найновіший зліпок, молодший за `DATA_AGENT_SNAPSHOT_REUSE_SECONDS`,
  віддається повторно замість нової побудови; примусово свіжого немає.
- **Untappd gate і бюджет.** Єдиний вихід сервісу до пошуку Untappd — `untappd-gate.ts`: одна
  послідовна черга; перед кожним gate-викликом — спільний запобіжник бота (лише читання, не пише в
  нього), власний запобіжник (3 провали поспіль → 15 хв), наявність слоту, пауза, ще раз спільний
  запобіжник, списання слоту у файл **до** запиту. Одиниця бюджету — gate-виклик за добу UTC (до
  двох HTTP-запитів: напряму, на 401/403 — через проксі; кожен з дедлайном 15 с). Стеля одна, класи
  два: `search` не бере останніх `DATA_AGENT_ADJUDICATE_RESERVE` слотів, `adjudicate` може взяти всю
  добу. Лічильник переживає рестарт; пошкоджений або майбутній файл — бюджет вичерпано до кінця доби.
- **Skill `search`.** `op: search` (запит 1…200 символів) або `op: hydrate` (1…50 різних bid), клас
  `search`; відповідь несе `budgetRemaining`. Відсутній bid і bid із `null` у `hydrate` розрізняються
  (#616).
- **Skill `adjudicate`.** `probeIssueRows` **задеплоєним** кодом з канаркою з обох боків, клас
  `adjudicate`; вхід `issue`, `limit` ≤ 200, курсор `afterBeerId`. Розмірює себе наперед за
  залишком класу (`DATA_AGENT_ADJUDICATE_CALLS_PER_ROW` на рядок плюс дві канарки) і перед кожним
  рядком; останній слот лишається закривній канарці. Рядок, під час якого gate відмовив, не
  зберігається, і курсор стоїть перед ним — тож вичерпаний бюджет чи розімкнений запобіжник ніколи не
  дають `unrescued` і не дають «готово» для непробуваного рядка. Порожня сторінка нічого не коштує.
  Файл вердиктів лишається на сервері (`<тека стану>/verdicts/<verdictId>.json`, 0600); викликач
  отримує `verdictId`, підсумок, `rowsRemaining`, `nextAfterBeerId` (`null` лише коли рядків не
  лишилося) і `callsPerRow` сервісу. До стадії 3 вердикти застосовує людина наявним `npm run adjudicate -- --apply`
  (вікно свіжості 4 год), скопіювавши файл (`docs/data-agent.md` §7).
- **Skill `closeout`.** Звіт `inspectOrphanIssue` без змін (плюс `codeRevision`); лише читає, GitHub не
  викликає.
- **Ревізія коду.** `deploy/deploy.sh` після збірки пише в `dist/REVISION` sha коміту (`dirty` для
  брудного дерева, для `HEAD`, що змінився чи не читається між допуском і записом; невдалий запис — попередження, деплой не падає; у тих самих випадках і при збої `git status` очищається й база автодеплою). Сервіс читає файл один раз при
  старті (`src/release/deployed-revision.ts`) і називає його в `/healthz` (`revision`) та в `codeRevision`
  відповідей `adjudicate` і `closeout`; відсутній, порожній, `dirty` чи не 40-hex файл — `null`.
  Це заявка сервісу про себе: що байти `dist/` відповідають sha, не доведено. Закривати issue, яке
  чинить фікс, можна лише після `deployed --contains <merge-коміт>` з кодом 0 (коміт мусить бути на `origin/main`, інакше 21). `/healthz` ще дає
  `uptimeSeconds` (ціле, монотонний годинник сервера від створення HTTP-застосунку, після відкриття бази)
  і йде з `Cache-Control: no-store`. `deployed --contains` приймає лише повний 40-значний hex у нижньому регістрі,
  читає `/healthz` лише з `ok: true`, викликає `git --no-replace-objects` із лімітом 60 с на виклик; збій або вичерпання часу — код 21.
  `deploy.sh` судить про `dirty` за деревом, яке ішло в rsync (знімок перед rsync і в момент запису).
- **Журнал.** На кожен виклик зареєстрованого skill-а — один рядок `data-agent: skill call`
  (`skill`, `outcome`, `reason`, `ms`) без вмісту запиту.
- **Локальний MCP-міст** (`scripts/agent-mcp/`): Stdio MCP-сервер (`server.ts`, ядро `core.ts`) для
  локальних агентів (Antigravity); тримає `DATA_AGENT_TOKEN` і приватний ключ GitHub App поза
  промптом і оточенням термінала (у `~/.config/wbb/`), маскує токени як `[REDACTED]`, обмежує
  запис GitHub App маршрутами `/issues*` і `/pulls*` (без `/pulls/*/merge` і `/git/*`) та
  гілками `^(agy|claude)/issue-[0-9]+-[a-z0-9-]+$`. Інструмент `run_start` викликає скіл
  `run-start` із `agent: "agy"` (ім'я задає сервер, модель `agent` не передає).
- **Клієнт** (`scripts/data-agent-client/`): `npm run -s data-agent -- snapshot|search|hydrate|
  adjudicate|closeout|deployed --contains <commit>`; stdout — рівно один рядок JSON; коди виходу 0,
  1 (збій), 2 (виклик), 10–14 (відмова за причиною), 15 (невідома клієнтові причина). `deployed`
  читає публічний `/healthz` без токена й порівнює через `git merge-base --is-ancestor`: 0 — працюючий
  код містить коміт і працює ≥ 1200 с, 20 — не містить (фікс ще не задеплоєно), 21 — не доведено (сервіс не назвав
  ревізії, неглибокий клон, `git` не може порівняти, `/healthz` без придатного `uptimeSeconds`; збій
  `git` ніколи не читається як «ні»), 22 — код містить коміт, але процес працює менше 1200 с (подвійне
  вікно відкату автодеплою): чекати й повторити. Stdout — `{revision,contains,settled,uptimeSeconds}`.
  `deployed --same-code <commit>` відповідає, чи сервіс виконує той самий код, що коміт `M`, хоч його
  ревізія `R` інша: одна з них предок іншої і `git diff --no-renames --no-relative --ignore-submodules=none --name-only R M --` не
  має жодного шляху, який `deploy/ships.sh` коміту `M` позначає `SHIP` під `deploy/rsync-filter` хоч
  одного з двох комітів (усе — з git-об'єктів, не з робочого дерева; відповідь предиката не про ті самі
  шляхи в тому самому порядку — 21, як guard I2 merge-deploy); 0 — той самий код і устоявся, 20 — інший код, 21 — не доведено (будь-який збій
  `git` чи предиката), 22 — той самий, але ще не устоявся. Stdout —
  `{revision,sameCode,settled,uptimeSeconds,shipping}` (+ `shippingTruncated: true` понад 20 шляхів).
  Ним агент перевіряє, що вердикти без фіксу виміряно кодом проби
  (`docs/superpowers/specs/2026-12/2026-12-08-no-fix-verdicts-same-code-design.md`).
  npm-скрипти `data-agent` і `replay:*` самі задають `NODE_USE_ENV_PROXY=1`: у хмарному середовищі
  зовнішні хости досяжні лише через його проксі. Шле токен лише на origin з
  `DATA_AGENT_URL` (адреса з картки агента чи з артефакта на іншому origin — відмова до запиту) і
  лише по https або по http на loopback (`127.0.0.1`, `::1`, `localhost`),
  редиректів не слідує ні в запитах із токеном, ні під час пошуку картки агента (картка йде без
  токена), кожен запит обмежений дедлайном задачі (15 хв), результат після дедлайну — відмова,
  перевіряє `sha256` і заявлений розмір зліпка **до** запису, розпаковує не більше 1 GiB і
  пише файл атомарно (власна тимчасова назва, створена ексклюзивно, режим 0600). У хмарному середовищі справжній токен підставляє проксі, тож без
  `DATA_AGENT_TOKEN` клієнт шле заглушку.
- **Реплей** (`scripts/replay/`, біжить на боці клієнта кодом свого дерева, зліпок лише читає):
  `replay:links` / `replay:diff` — відповідь матчера каталогу `origin/main` проти гілки на одному
  зліпку; `replay:issue` / `replay:issue-diff` — проба рядків issue кодом дерева на робочій копії
  зліпка (маркери `unrescued` цього issue знято, пошук через skill `search`, розмір — за
  `budgetRemaining`; `--max-rows <n>` зупиняє пробу після `n` пробуваних рядків — `stoppedBy: "max-rows"`, решта в `unreached` — щоб прогони `main` і гілки вкладалися в один бюджет — за умови, що жоден рядок не потребує більше за K пошуків і клас `search` ніхто інший не витрачає; той самий префікс рядків — лише якщо гілка не міняє відбір і порядок рядків проби (`src/jobs/adjudicate-issue-rows.ts`); файл і вивід називають `maxRows`). Кожен файл несе `codeRevision` (коміт і `dirty`: змінено відстежуваний файл або
  є невідстежуваний під `src/` чи `scripts/`); два файли одного чистого коміту не порівнюються. Файли
  називають зліпок `snapshotSha256` — хешем розпакованого файлу, який клієнт `snapshot` друкує як
  `fileSha256`; файли `replay:issue` пишуть `bid` кожного врятованого рядка. Кожне число має поруч знаменник і лічильники непробуваного. Що кожен
  результат доводить і чого ні — формулювання в `docs/data-agent.md` §6.
- **Хмарний гейт** (`scripts/cloud-agent/`): `setup.sh` (скрипт середовища; відмовляє на хості бота)
  ставить `sqlite3`, `rsync`, Node 24 в `/opt/node24` (лише на x86_64; неповну наявну інсталяцію не перезаписує) і користувача `wbbagent` (із наявним домом) та теку `/opt/wbb-gate` (root:root 0755); Python він не ставить, лише
  лінкує наявний `/usr/bin/python3.13` або `/usr/bin/python3.12` і завершується помилкою, якщо немає жодного;
  `gate.sh` біжить як цей користувач (від root робить незалежну копію — `git clone` + робоче дерево поверх
  через `rsync --delete`, без `/.env`, `/.env.*` і `/tmp` — у нову теку `/opt/wbb-gate/gate.XXXXXX`, недоступну для запису користувачеві гейта; видаляє лише в цій новій теці) і друкує останнім рядком `GATE: PASS` або `GATE: FAIL <крок>`
  (`ci`, `test`, `typecheck`, `build`, `preflight`), попередньо в stderr `gate tree: <sha> clean|dirty` (від root — про копію, на якій біжать кроки, прочитану після копіювання й до передачі `wbbagent`; невдале читання — `GATE: FAIL preflight`, код 3); від root маркер дитини мусить збігатися з її кодом виходу, інакше `GATE: FAIL preflight` і код 3; відмова за версією Node чи Python — код 3.
- **Агент-виконавець** (стадія 2): уся його поведінка — вибір роботи, доказ реплею, закриття, зупинки —
  описана в одному місці, `docs/agent/triage-fixer.md`; цей розділ її не повторює, а дизайн —
  `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md`. Стан між прогонами
  несуть чотири мітки issue: `agent:spec-review` — відкрито PR зі спекою (знімає агент, коли PR змерджено
  чи закрито); `agent:in-progress` — спеку змерджено, пишеться код або фікс чекає на закриття (знімає
  агент, коли issue закрито); `agent:needs-human` — агент зупинився (знімає власник, а агент — лише у випадках, які називає інструкція);
  `agent:decision-review` — агент запропонував рішення щодо рядків цього issue, і воно ще не виконане до кінця
  (знімає агент, коли кожне рішення PR має кінцеву відповідь; може стояти поруч з будь-якою іншою).
  Пін агент лише пропонує: згода — мердж власника, виконує `decide`, і лише для власних PR з
  рішенням агента; файл рішення, покладений на `main` інакше, ніхто не викликає (його виконує
  `decide --id` з токеном сервісу). Мітку може змінити
  будь-хто, тож агент звіряє її зі станом PR через REST і діє за станом PR.
  **Тижневий пакет** (дизайн: `docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md`): не частіше
  ніж раз на 7 днів Claude відкриває один PR із гілки `claude/decisions-<дата>` — до 20 рядків, у кожного
  відповідь (пін, «ні», «відкласти», «повторити» або перемап); мердж — згода на кожну. Рядки — пиво на свіжих
  кранах без issue, рядки, на яких агенти зупинились без дефекту в коді, і єдині мертві рядки дочірніх issue.
  Поки пакет не виконано, issue його рядків несуть `agent:decision-review`, і обидва агенти їх обминають.
  Щоденний статус рахує такий PR як рішення Claude.
- **Smoke-тест хоста** (`scripts/data-agent-smoke.sh`): без користувача `wbb-data-agent` або без
  можливості sudo (пароль, а stdin не термінал) завершується кодом 2 з поясненням замість каскаду
  `FAIL`; без `node_modules` перевірка `snapshot` називає `npm ci`.

### Фонові джоби (node-cron, у процесі)
| Джоба | Розклад | Призначення |
|-------|---------|-------------|
| `refreshOntap` | `0 */12 * * *` | обхід ontap.pl → tap-exclusion gate → snapshots → match |
| `refreshAllUntappd` | `0 3 * * *` | скрейп профілів → checkins/untappd_had (лише якщо є cookie) |
| `enrichOrphans` | `30 */3 * * *` | lookup orphan-beers у Untappd (LIMIT 20/запуск, сумарно на on-tap + relay пули, див. «Два пули кандидатів, один бюджет (#368)» нижче) |
| `hydrateRatings` | `30 1,4,7,10,13,16,19,22 * * *` | звірка рейтингів злінкованого пива з Untappd через Algolia `getObjects` за bid (#616): до 1000 bid одним запитом; черга — без рейтингу → ніколи не звірені → найдавніше звірені, повторно не частіше ніж раз на 30 днів; гейт — Algolia-breaker; offset 1 год від enrich |
| `cleanupOldSnapshots` | `0 5 * * *` | видалення `tap_snapshots` старших за `SNAPSHOT_RETENTION_DAYS` (default 14); latest-per-pub завжди зберігається |
| `dailyStatus` | `*/15 * * * *` | health-дайджест адміну. UTC-тік; джоба сама шле раз на варшавську добу у вікні `[09:00, 12:00)` Europe/Warsaw, ідемпотентно за `job_state.daily_status_last_sent` (лише якщо є `ADMIN_TELEGRAM_ID`). Раніше `0 9 * * * {tz}` — timezone-тік node-cron виявився ненадійним. Звіт — світлофор (спека `docs/superpowers/specs/2026-10/2026-10-06-daily-status-traffic-light-design.md`): загальний колір і колір кожної підсистеми — Крани, Untappd, Сироти (стеля 🟡), Канали, Фест (лише коли `currentOrNextFests` не порожній), Агенти, Деплой, Інфраструктура (диск, патчі хоста й апстрім-версії, #469). «Агенти» (спека `docs/superpowers/specs/2026-12/2026-12-12-agent-daily-metrics-design.md`) — за попередню варшавську календарну добу: 🟡 `<Агент>: 0 runs за добу` для відстежуваного агента (`TRACKED_AGENTS`: `claude`, `agy`) без жодного рядка `agent_runs`; 🟡 `нема даних: GitHub — …` чи `нема даних: прогони — …`, коли джерело не прочитано (GitHub читається лише з `GITHUB_TOKEN`, перед збіркою звіту, і одна збірка на варшавську дату в процесі — щоб стартовий тік і крон не надіслали двічі); червоного немає. «Деплой» (спека `docs/superpowers/specs/2026-12/2026-12-23-daily-status-deploy-row-design.md`) — чи виконує прод те, що є для нього на `main`: бот порівнює коміт, з якого стартував (`release.json`, інакше `dist/REVISION`), з `main` через публічний API GitHub без токена. Рахуються лише шляхи, що їдуть на прод (`src/domain/status/ships.ts`, звірено тестом із `deploy/rsync-filter`). 🔴 — такі зміни чекають, а прогін CI голови `main` впав, або вони чекають понад 24 години (`[deploy:hold]` не виняток); 🟡 — `main` червоний, а для прода нічого не чекає; новий коміт перевіряється після червоного; зміни чекають понад 2 години або невідомо відколи; прод виконує коміт, якого немає на `main`; відкрите issue з міткою `prod-audit`; будь-що з цього не прочитано (`нема даних: …`). 🟢 означає «жодна зміна для прода не чекає понад 2 години»; свіжіше відставання звіт не показує. Вік рахується від найдавнішого коміту, що торкався файлу, який досі відрізняється; межа прочитаного — «щонайменше з», і це ніколи не 🟢. «Канали» дістають 🟡 `збої команд за добу: N — <що> ×<скільки> (<помилка>)…` (#836), якщо за останні 24 години в `handler_failures` є хоч один рядок (рядки з міткою часу пізніше за мить звіту не рахуються): до трьох найчастіших груп, решта — ` +N інших`, текст помилки до 60 символів. Це збої, що **дійшли до запису**; місця, які свідомо ковтають помилку редагування прогрес-повідомлення, сюди не потрапляють, тож 🟢 не означає «жодна команда не зламалася». Нечитабельна таблиця — `нема даних: збої команд — …`. Той самий прогін видаляє рядки, старші за 90 днів. 🟢 без пояснень; 🟡/🔴 з причинами; «нема даних» — 🟡 з причиною `нема даних: …`; зіпсований або датований майбутнім (понад хвилину) збережений стан — канарка, breaker'и, результати тріажу й замка, пауза скарг — теж «нема даних», ніколи не 🟢. Загальний колір — найгірший. Далі розділи «Події» (зараз — рядок тріажу), «Агенти» (рядок на агента: `Claude: <n> специфікацій, <n> PR, <n> рішень, <n> issue closed (<n> runs)` — PR агента на GitHub за видом гілки після `issue-<N>-` (`spec[-2|-3]` — специфікація, `decision[-k]` — рішення, решта — PR), розпізнані за гілкою, першим рядком тіла, автором і, для Claude, маркером застосунку `claude`; закриття — за власним коментарем агента `**triage-fixer: закриття**`, issue раз; GitHub не прочитано — `PR — нема даних`; невідстежуваний агент — `runs не відстежуються`), «Фабрика» (спека `docs/superpowers/specs/2026-12/2026-12-26-factory-outcome-status-design.md`: розпізнані й нерозпізнані пива на останніх знімках пабів до 3 діб — без `not_a_beer`, списаних і рядків із чинним рішенням #695; відкриті `orphan-triage` issue; рядки issue, що дістали лінк, за добу й 7 днів — з `orphan_exits`; скільки issue чекають власника з міткою `agent:needs-human` і найдавніше; непрочитане джерело — `нема даних`, а GitHub — ще й 🟡 під «Агенти»), «Живі користувачі» (розширення, установки без Telegram і їхні ліміти (#923: `установки (вчора): <активні> активних · <нові> нових · <промахи> промахів · <лінки> лінків з enrich` і `ліміти установок (вчора): <реєстр.>/2 000 реєстрацій · <відмов> відмов · enrich: <n> установок уперлись у 200`; «нові» — `install_registrations_daily.registrations`, «активні» — установки, не люди), MCP, скарги — лише ненульові рядки) і «Тренди» (запаси — проти знімка тиждень тому, потоки — сума 7 днів проти попередніх 7, обидва пороги — відносний і абсолютний). Перед відправкою джоба пише знімок дня в `status_snapshots` (90 днів) і прибирає журнали установок (#923: `install_usage_daily`, `install_registrations_daily`, `match_misses` — 90 днів; установка, не бачена 180 днів, видаляється разом зі своїм обліком); правила, що порівнюють з історією, неактивні, доки її нема, і звіт це каже рядком `історія: N/7 днів`. Поки журнал подій не підключено, звіт каже `події: ще не підключені`; поки не підключено лічильники помилок `/match` і MCP (етап 2), він також каже `не виміряно: помилки /match і MCP — ще не підключені (етап 2)`, щоб 🟢 Канали не стверджували непрочитаного. Якщо зібрати звіт не вдалося, адмін отримує один раз на добу `🔴 … звіт не зібрано: <помилка>`, а маркер доставки не ставиться. Пороги — `src/domain/status/rules.ts`. |
| `orphanSeverity` | `5,20,35,50 * * * *` | раз на варшавську добу після тріажу, а якщо він не закрив добу — з 8:50: `Severity-3`/`Severity-4` відкритих `orphan-triage` issue за живим пивом, крім поставлених власником. Збій GitHub лишає добу відкритою; результат — у рядку тріажу звіту |
| `hostUpstream` | `50 * * * *` (і одразу при старті) | #469: апстрім-факти для правил патчів хоста — найновіший безпековий реліз Node 24 (`nodejs.org/dist/index.json`), кінець підтримки Node 24 (`nodejs/Release` `schedule.json`), останній реліз litestream (GitHub API) — у `job_state.host_upstream`. Кожне джерело оновлюється, коли його останній успіх старший за 20 год; провал лишає попереднє значення й повторюється наступного тіку; старше 48 год звіт показує як `нема даних`. |
| `rebootAlert` | `10 * * * *` (лише з `ADMIN_TELEGRAM_ID`) | #469: якщо в підсумку збирача є `reboot_required`, шле адміну одне повідомлення на це перезавантаження (ключ — його `since`) з кнопками; повтор — лише після закінчення відкладання на 3 дні. Стан у `job_state.reboot_alert` пишеться лише після успішної відправки; запуск, поки попередній ще шле, пропускається. |
| `announceRelease` | `40 * * * *` | анонс нової версії розширення власникам токена (#379). Сигнал — **ендпоінт оновлення Chrome** (`clients2.google.com/service/update2/crx`), тобто версія, яку браузери реально отримують; `npm run release:store` таким сигналом не є, бо лише подає на рев'ю. UTC-тік; джоба сама перевіряє варшавське вікно `[09:00, 22:00)` і маркер `job_state.extension_announced_version`. Перший прогін після деплою **засіває** маркер і не шле нічого; зниження версії записується, але теж не анонсується; нечитабельна відповідь — це `unavailable`, а не «без змін». Доставка послідовна з паузою 50 мс, збої класифікуються (`blocked`/`rate_limited`/`other`, один повтор лише на 429 із `retry_after`), підсумок іде адміну. Маркер пишеться **після** розсилки, щоб смерть процесу посеред неї не з'їла анонс. Зміст — лише версія і лінк на `https://ysilvestrov.github.io/warsaw-beer-bot/changelog/`: `extension/CHANGELOG.md` у прод не їде |
| `bugReportWorker` | `*/15 * * * *` + одразу після подання | обробка `queued` скарг від найстарших, до 20 за варшавську добу; запускається лише коли всі ключі й каталог медіа задані |
| `pruneBugReportMedia` | `0 3 * * *` | видалення приватних медіа скарг, старших за 180 днів; окрема джоба, незалежна від Untappd cookie, реєструється коли `/report` доступний |

Командний запуск `refreshAllUntappd` може фільтрувати профілі за Telegram ID;
cron-запуск лишається нефільтрованим і оновлює всі прив'язані профілі.

**Startup-джоби** (`src/index.ts`, до launch): `dedupeBreweryAliases`
(злиття дублів каталогу), `cleanupPollutedOntap` (чистка «брудних» назв) і
`cleanupOldSnapshots` (прунінг старих snapshot'ів — той самий код, що й
щоденний крон) — усі ідемпотентні (no-op на чистій БД).
Додатково після `bot.launch()` один раз викликається `dailyStatus` (catch-up:
якщо бот був недоступний о 09:00, але піднявся в межах ранкового вікна — звіт
виходить одразу; ідемпотентний за `job_state`).

**Два пули кандидатів, один бюджет (#368).** `enrichOrphans` добирає кандидатів із двох
диз'юнктних пулів. **On-tap пул** (`listLookupCandidates`) — orphan'и, чий `beer_id` є на
останньому снапшоті хоча б одного паба (`match_links → taps → tap_snapshots`, лінк з'єднується з краном за парою
броварні й назви, #632). **Relay-пул**
(`listRelayLookupCandidates`) — orphan'и, які зараз не на крані: їх намінтив
`/enrich/candidates` (`ensureBeerRow` біжить по кожній картці сторінки крамниці), а лінки
пише лише on-tap ingest, тож до #486 on-tap join виключав їх **структурно**, а не
через схід із кранів (на 2026-08-08 це 846 із 1427 orphan'ів, 532 з них не шукані жодного
разу; сьогоднішній склад пулу ширший — нижче).

Пули — **розбиття**, а не дві незалежні умови: єдиний предикат `onLatestTapPredicate`
(«беер на крані на останньому снапшоті хоча б одного паба») вживається в `listLookupCandidates`
позитивно, а в спільній константі `orphanNotOnTapPredicate` — під `NOT`. Тому orphan, який не
`not_a_beer`, не `retired`, без активного рішення #695 і не під замком, потрапляє **рівно в один** пул: обидва предикати
не можуть бути істинними разом і не можуть бути хибними разом.

До #486 relay-пул перевіряв `NOT EXISTS(match_links)` — строго вужче за заперечення. Orphan із
рядком у `match_links`, чий кран зійшов з останнього снапшоту, не потрапляв у жоден пул і ставав
недосяжним для будь-якого крона. Причина — retention: `refresh-ontap` пише лінк на кожен
розпарсений кран, `cleanup-old-snapshots` видаляє снапшоти старші за `SNAPSHOT_RETENTION_DAYS`
(дефолт 14) з каскадом на `taps`, а `match_links` живуть вічно, тож лінк «помирає» приблизно
через два тижні після того, як пиво зійшло з крана. Ця спека раніше називала таку діру навмисним
виключенням; вимір 2026-08-23 показав **462 з 911 orphan'ів у ній, 376 із них не запитані
жодного разу**, і рішення скасовано (#486).

`LIMIT 20` — **сумарний** бюджет запуску: on-tap вичерпується першим і не може бути витіснений,
relay добирає лише невикористані слоти. Обидва пули однаково виключають
`review_class = 'not_a_beer'`, `retired_at IS NOT NULL` і активне рішення #695 та однаково фільтруються backoff'ом.
Спільна умова живе в експортованій константі `orphanNotOnTapPredicate` (`src/storage/beers.ts`)
і переюзається лічильником `orphansRelayQueue` у щоденному знімку звіту — щоб пул і лічильник не розійшлись.
Лічильник називається «у relay-черзі», бо саме її й міряє. «Рівно в один пул» вище —
властивість самої партиції: після #486 немає orphan'а поза `not_a_beer`/`retired`/замком, який
не влучив би в жоден з двох пулів. Замок (`lockedRowPredicate`, «Замок за фіксом», #421) —
окреме, свідоме виключення поверх партиції: доки issue відкритий, рядок лишається поза обома
активними запитами (`listLookupCandidates`, `listRelayLookupCandidates`), хоч і входить у
партицію. `orphansRelayQueue` цей фільтр не застосовує — він рахує чергу, а не слот, готовий до
запиту просто зараз, — тож замкнені рядки в лічильнику лишаються видимими.

**Багатомісто (#146).** `refreshOntap` проходить по курованому списку міст
(`src/domain/cities.ts`, `CITIES`) — для кожного `GET https://ontap.pl/<slug>/` (кінцевий слеш обов'язковий: без нього
ontap.pl віддає 500 з порожнім тілом, #1065),
парсить індекс (`parseOntapCityIndex`, спільний DOM) і проставляє паба `pubs.city =
<slug>`. Невдале завантаження індексу міста логується й пропускається (інші міста
скрейпляться далі). Псевдо-місто `OUTSIDE_CITY` (`'outside-pl'`, #399) навмисно
відсутнє в `CITIES`, тож `refreshOntap` ніколи його не бачить і не намагається
зробити для нього `GET https://ontap.pl/outside-pl`. Інлайн-енрич свіжих орфанів
обмежений **бюджетом на запуск** (`inlineEnrichBudget`, дефолт 20) — решта
добирається rate-limited `enrich-orphans` кроном (захист від Untappd-бану).
schema_version **14** додає `pubs.city` (`NOT NULL DEFAULT 'warszawa'`) та
`user_profiles.city` (nullable; `NULL` або невідомий slug → `OUTSIDE_CITY`, #399).

**Підготовка каталогу раз на запуск (#278).** `refreshOntap` готує prepared-каталог
**один раз на запуск** чанк-білдером із поступкою event-loop (`prepareCatalogChunked`),
а не заново на кожен паб. Свіжі orphan'и, створені під час запуску, інкрементально
додаються в пам'ять (`PreparedCatalog.add`), тож наступні паби матчаться на них
(exact/bucket-шлях) без дубль-вставки; memoized full-searcher при цьому НЕ перебудовується
(свіжий orphan завжди досяжний через власний бакет пивоварні). Прибирає ~114×1.3 с
синхронних блокувань event-loop на запуск. Startup-джоба `cleanupPollutedOntap` використовує
той самий чанк-білд (одноразовий, без інкрементального add).

**Сирота при промаху матчера (#617).** Промах іде в `ensureOrphan`: вона шукає за нормалізованою парою
**лише серед сиріт із сумісними цифрами назви** — порівняння рівних, жоден бік не `different` (#636,
`digitsCompatibleAsPeers`) — і злінкованого рядка не торкається ніколи — кран іншого вінтажу, якого матчер свідомо не
зматчив, дає нову сироту, а не перейменування злінкованого рядка чи приліплення до сироти іншого року.
Факти наявної сироти не переписуються. Відоме обмеження: сироти з однаковою нормалізованою назвою й
сумісними цифрами злипаються (напр. різниця лише в ABV).

**Гідратація рейтингів (#616).** Рейтинги злінкованого пива звіряє `hydrateRatings` через Algolia
`getObjects` за bid: запис перезаписує `rating_global` (зокрема `NULL`), стиль і ABV лише заповнює,
ставить `rating_checked_at`; bid, якого Algolia не знає (`null` на його позиції), отримує лише бекоф.
Запис на позиції, що не розібрався або належить іншому bid, нічого не доводить: цей bid пропускається без
записів, решта пачки звіряється. Відповідь без `results` або з іншою кількістю результатів — транзієнт:
нічого не пишеться. Провенанс гідратор не змінює. `refreshAllUntappd` на рядку, знайденому
за bid, розрізняє три стани картки: блок «Global Rating» з числом — перезапис і штамп; «N/A» — `NULL` і
штамп; блоку немає — рейтинг і штамп не чіпаються. Підпис «Global Rating» без читабельного `data-rating`
(і не «(N/A)») нічого не доводить і рахується як відсутній блок. Штамп профілю скидає бекоф гідратора:
сторінка довела, що bid живий. Там само провенанс лінка посилюється до `checkin`
(`curated` лишається). Повторна звірка йде піками, а не рівномірно: бекфіл ставить штампи всього
каталогу за кілька днів, і через 30 днів той самий блок знову стає до черги.

**Untappd circuit breakers (persistent via `job_state`).** VPS-originated
Untappd-звернення гейтяться **двома незалежними** circuit breaker'ами за різними
транспортами (які блокуються з різних причин, #298), тож блок одного шляху не
спиняє інший:
- **Algolia-пошук** (ключ `job_state.untappd_circuit_open_until`) гейтить
  `refreshOntap` inline enrich, `enrichOrphans` і `hydrateRatings` (#616) — шлях Untappd
  через Algolia. `stats.untappdSearchHealthy` читає саме цей ключ.
- **HTML-скрейп** (ключ `job_state.untappd_profile_http_open_until`) гейтить
  `refreshAllUntappd` (had-list профілю) — HTML через WebShare/cookie'd-сесію.

Сигнали блокування — HTTP 403/429 **або** captcha/login-сторінка (Cloudflare-маркери).
При блокуванні відповідний breaker відкривається на 6 год (потім half-open probe) і
пише absolute ISO timestamp у свій `*_open_until` ключ; його jobs у цей час
пропускаються навіть після restart/deploy, тоді як другий breaker працює далі. Ontap
scraping продовжується, але без inline enrich, коли відкритий Algolia-breaker. Алерти
адміну лише на переходах: trip (`closed→open`) і recovery (`open→closed`), з міткою
шляху («Untappd Algolia» / «Untappd профіль-скрейп»); restart під час активного
`open_until` не шле повторний trip alert. `CookieExpiredError` у `refreshAllUntappd`
(кидається лише на same-origin HTTPS редирект до `/login`, #809) лишається окремим session/cookie шляхом і сам по собі не є IP-ban сигналом.
Browser/extension relay не гейтиться цими breaker-ами: блок у браузері користувача не
впливає на VPS cooldown.

---

## 5. Constraints & Rules

> Жорсткі правила розробки. Порушення = блокер на ревʼю.

### 5.1 Процес (Superpowers, з CLAUDE.md)
- **Кожна фіча проходить повний цикл:** brainstorming → spec → plan → worktree.
  Жодних рішень по реалізації без письмового spec.
- **Workflow** автономний: brainstorming → writing-plans → worktrees.
- Артефакти spec/plan живуть у `docs/superpowers/{specs,plans}/<date>-<slug>.md`.

### 5.2 Бізнес-інваріанти (не порушувати)
- **Two-source drunk model.** Пиво «випите», якщо воно в **`checkins` АБО
  `untappd_had`**. Єдиний хелпер-об'єднання — `triedBeerIds`
  (`src/storage/untappd_had.ts`). Читати лише `checkins` — баг.
- **Реальний статус матчингу** = `beers.untappd_id IS NOT NULL`,
  **не** наявність `match_links`. `match_links.untappd_beer_id` — локальний
  `beers.id`, заповнений і для orphan'ів.
- **Ontap tap-exclusion gate.** `refreshOntap` ПОВИНЕН відкидати **до** створення
  snapshot/tap рядків: (а) очевидні не-пивні крани
  (wine/prosecco/frizzante/spritz/cocktails/nalewka/szprycer, brewery_ref-сміття
  парсера — schedule/nav рядки на кшталт `-> … od 18.00`) і (б) крамничні плейсхолдери
  «нема в наливі» (`chwilowy brak`, `wypite`, `kran w serwisie`, `czeka na lepsze czasy`).
  Сигнали (а) — `taps.style` і `taps.brewery_ref`; сигнал (б) — **підрядок** у `beer_ref`
  АБО `brewery_ref` із курованого списку фраз (`Guinness Chwilowy brak:(` — це «Guinness
  закінчився», а не пиво). Курований список фраз — єдиний дозволений substring-фільтр;
  регексп-евристик і fuzzy тут немає, щоб не провокувати широкі Untappd-запити на кшталт
  `wino`/`merlot`. Cider, kvass/`Kwas chlebowy`/`квас`, mead/melomel і kombucha лишаються eligible.
- **Ontap identity policy (#306).** Шар ontap-ідентичності (`sources/ontap/identity.ts`)
  НЕ МАЄ права викидати кран за формою рядка: єдина причина дропу — **порожня назва**
  після очистки. Назва, що дорівнює бренду броварні (`Guinness / Guinness`), проходить
  далі; сміттєве значення `brewery_ref` (локація, список інгредієнтів, лише пунктуація)
  **обнуляє поле броварні**, а не викидає пиво. Причина: дроп невидимий (нема ані рядка
  каталогу, ані orphan-а), orphan — видимий і пінований (#343/#361). Кожен відкинутий кран
  ПОВИНЕН потрапляти в лічильник за причиною (`ontap taps discarded`).
- **°Plato-градус — частина назви.** Трейлінг `12°` у CZ/PL-лістингах зберігається у
  `beers.name` (`Konrad 10°` ≠ `Konrad 12°`); ріжеться ABV-хвіст, а разом з ним — стильова
  мітка одразу після spec-блоку, якщо вона є (`Oxymel 14°·4,5% — Sour Ale` → `Oxymel 14°`,
  так само, як робив старий парсер). Пошук працює в обидві сторони:
  `cleanSearchQuery`/`normalizeName` градус прибирають, а стадія czech-grade (#321) читає
  його з сирої назви через `extractGrade`. Для ідентичності (#636/#665) градус **м'який** поза підтвердженим чеським лагерним контекстом: сам пиво не розводить
  (`Pils 12°` ↔ `Pils`, `Białe IPA 16°` ↔ `14°`), лише покриває число з іншого боку (`Otakar 11°` ↔ `Otakar 11`). За умовами #665 різні явні цілі градуси
  7–20 розводять чеські лагери; після такого veto fuzzy потребує підтвердження градуса кандидата.
- **Одна ідентичність цифр назви (#636).** Будь-яке місце, що читає нормалізований ключ як ідентичність пива
  (матчер, `/enrich/*`, сироти, `lookupBeer`), питає `digitIdentity(input, candidate)`, а не порівнює цифри саме:
  жорстке число входу без пари в кандидата — інше пиво; число лише кандидата — запасний рівень; тексти двох кранів
  порівнюються як рівні. Латка цифр в окремому місці — порушення (так правило вже опинялось лише в одному з п'яти,
  #617). Для ювілейних випусків (#953) `readOrdinaryNameDigits` після вирізання ABV/градусів
  розгортає `<N>Y` (`1…99`) у `<N> years` і витягує `anniversaryYears` (`<N>Y` / `<N> Year(s)`),
  які `digitIdentity` звіряє через `differentNonEmptySets` ще до порівняння градусів і
  звичайних чисел (`3Y Recovery 5°` ≠ `5 Years: Recovery 3°`).
- **Ідентичність, здобута merge-ом, переживає повторний інжест, але поступається матчеру
  (#366).** `merged_at` ставить лише `mergeIntoCanonical`; будь-який запис матчера
  (`upsertMatch`) його скидає. Довіряти штампу лише поки ціль існує і має `beers.untappd_id` —
  інакше кран іде звичайним шляхом і стає сиротою. `mergeIntoCanonical` ПОВИНЕН перед
  видаленням сироти переспрямувати не лише `match_links`, а й `checkins` (немає ON DELETE
  CASCADE при `foreign_keys=ON`).
- **Лінк крана ключується парою точного тексту броварні й назви крана (#632).** Кран однієї броварні ніколи не
  переписує лінк і не скидає штамп злиття крана іншої броварні з тією самою назвою; показ крана й «на крані» (#486)
  з'єднують кран із лінком за цією парою. Виняток — дві пари, чий текст нормалізатор зводить до одного ключа сироти
  (`ensureOrphan`): вони ділять сироту, і її злиття штампує обидві (клас #636).
- **Ідентичність, здобута злиттям, переживає повторну ту саму картку крамниці (#614).** Ключ аліасу — усе, що
  надсилає розширення (`cardText` броварні й назви, `cardAbv`), і НІКОЛИ не проходить через нормалізатор
  кандидатів (`normalizeName`/`normalizeBrewery` гублять цифри, дужки, стиль — це ключ пошуку, не
  ідентичність). Аліас доводить лише той bid, під яким записаний, і лише картку, яка і є злитою сиротою, — або картку, чий
  опублікований bid прийнято (доказ узято з її полів).
  Конфлікт доказів для тієї самої картки розв'язує запис (новіший доказ переносить аліас), а не читання;
  `/enrich/*` для картки з аліасом сироти не створюють і рядка близнюка її пари не перелінковують.
- **Голий бренд — тільки exact.** Якщо `normalizeName(name)` дорівнює нормалізованому
  бренду броварні, `matchPrepared` НЕ МАЄ права падати у fuzzy-fallback: краще orphan,
  ніж довільний продукт цієї броварні з чужим рейтингом і статусом «випите».
- **Назва лише зі стилю — тільки суворий exact або orphan (#663).** Якщо `normalizeName(name) === ''`
  (назва містила лише стиль, градус чи шум), fuzzy-стадія категорично заборонена, точний збіг
  вимагає повної рівності `styleNameIdentity` і сумісності за ABV, а сироти й рядки крамниці
  ізолюються за стилем.
- **Фільтр токенів не має права лишити назву без ідентичності (#505).** `normalizeName`
  прибирає стильові слова, спец-мітки (`alc`/`abv`/`ibu`) і чисті цифри. Якщо разом вони
  з'їдають **усі** токени, не пов'язані з брендом, ідентичність береться з нефільтрованих
  токенів (`nameIdentity`, `src/domain/name-identity.ts`). Правило самообмежувальне: воно
  спрацьовує лише там, де відфільтрована форма не має що втрачати, тож
  `Buzdygan Rozkoszy IPA` → `Buzdygan Rozkoszy` не змінюється. **Сам `normalizeName` НЕ
  змінюється** — він годує ще й побудову запиту, а повернення `2024`/`10°` туди відкотило б
  #295 і #321; перед фільтрацією `nameIdentity` додатково зрізає з вхідного рядка немарковані автономні римські календарні роки `MMX`–`MMXXIX` (`stripUnmarkedRomanCalendarYears`, зберігаючи `#`/`no.`/`nr.`; #961), не змінюючи `normalizeName` і збережених ключів БД. Відновлена ідентичність — доказ **другого сорту**: точний збіг приймається,
  наближений вимагає збігу ABV у межах `ABV_TOLERANCE`, а голий чеський градус — лише точний.
  Правило застосовується симетрично до вхідної назви і до кандидатів пошуку (`lookupBeer`);
  одностороннє застосування — виміряна регресія. **Відмінкова форма броварні на початку назви
  (#1225).** Якщо перше слово вхідної назви `lookupBeer` — відмінкова форма токена броварні входу
  (`Kamienne NEIPA 15°` у `Kamienna Brewery`: обидва токени — лише літери, щонайменше 5, спільний початок
  щонайменше 4 літери й коротший за токен броварні щонайбільше на одну літеру, далі в слові назви —
  закінчення з `a e y i o u ej ego emu ich ych im ym ie iej iego` або нічого, у токені броварні —
  `a e y i o` або нічого; рівні токени не форма), вхід дістає **додаткову** ціль —
  `nameIdentity` назви без цього слова, зі своїм `restored`. Назва без форми може стати голим стильовим
  словом (`neipa`), тому ціль є лише для входу з відомим ABV, і кандидат збігається з нею лише з ABV у
  межах `ABV_TOLERANCE` від вхідного. Лише перше слово цілої назви, ніколи
  не бік колаборації. Ціль читають лише стадії, що шукають кандидата, який збігся з **якоюсь**
  ціллю; відмови рятувальних стадій і ознаки всього входу (чи назва restored, чи вона — голий бренд)
  читають лише власні цілі назви, а ідентичності кандидатів не змінюються. Тож наявні збіги лишаються,
  за одним названим винятком: стадія, що вимагає рівно одного кандидата, утримається, якщо додаткова
  ціль збіглася з іншим `bid`, ніж власна (безпечний бік — відмова); а вхід, що знаходив пиво пізнішою
  стадією, може знайти його раніше — додатковою ціллю. Курована пара в `ALIAS_PAIRS` тут не допомагає: ідентичність
  читає лише нормалізовану назву броварні. Обсяг: `nameIdentity`/`candidateIdentity`
  споживає лише `lookupBeer` (пошук Untappd) — `matchPrepared` і гарячий шлях `/match` цього
  поля не бачать. Резервний шлях свідомо обходить `stripSearchNoise` (на відміну від
  `normalizeName`): пропустивши сирy назву крізь нього теж, `Żywiec 0,0%` згорнувся б назад
  у голий бренд `żywiec` і зняв би шість відмов від хибного лінку безалкогольного пива на
  його ж хмільного тезку — бонус, який цей дизайн собі зараховує.
- `/newbeers` без beer-фільтрів може показувати orphan-и, але завжди відкидає
  порожні `N/A`; з активним style/rating/ABV-фільтром показує лише пива з
  реальним `untappd_id`. Маршрут завжди відкидає orphan-и.
- `/beers` — навпаки, показує **все сире** без фільтрів і ніколи не відсіює за
  had-списком, але використовує його для персональної анотації (діагностика).
- Маршрут — **open-TSP без жорстких лімітів**; дистанцію завжди показувати явно.
- **Блок ≠ not_found.** Виявлений блок Untappd (403/429/captcha) **ніколи** не
  записується як `not_found`/`transient` і не змінює backoff-стан beer'а — він
  лише трипить circuit breaker. Інакше captcha-вікно тихо «ховає» реальні пива.

### 5.3 Тестування (CLAUDE.md)
- **Кожен новий модуль логіки покривається базовими Vitest-тестами перед злиттям.**
- **Тимчасові ресурси запуску.** Звичайні `npm test` у root та extension
  запускають Linux/Python 3.12+ supervisor до Vitest. Кожен запуск має приватний
  temp-root 0700; TMPDIR/TMP/TEMP, кеш трансформацій і Node/Vite-кеші дочірніх
  процесів залишаються всередині нього. Після завершення всіх descendants root
  прибирається зі збереженням exit code; hooks #744 залишаються per-file cleanup.
  Після SIGKILL supervisor або reboot інвентаризація лише повідомляє про залишки:
  вік чи відсутній PID не дозволяють їх видаляти. Паралельні запуски незалежні.
  Конфігурації Vitest у root та extension відхиляють відсутній або порожній
  `WBB_TEST_TMPDIR` до запуску workers: тести запускаються через `npm test -- <arguments>`
  або встановлену на операторському хості `wbb-test <arguments>`.
  Marker передає supervisor своїй команді та descendants; вручну його не задають.
  Це правило входу через repository configs, не автентифікація: довільні зовнішні
  configs та старі checkout без guard не охоплені ним.
- `domain/*` — повне unit-покриття (чисті функції).
- `sources/*` — **контрактні тести на фікстурах** (`tests/fixtures/**`,
  HTML/CSV-снепшоти), що падають при зміні верстки джерела.
- Handler-логіку виносити в чисті `*-build`/`*-format` і тестувати окремо.

### 5.4 Обробка помилок і стійкість
- Глобальний `bot.catch` логує `{ err, update }` під тегом `bot error`;
  жоден handler не повинен «ронити» процес.

**Збій обробника (#836).** Усе, що обробник не зловив сам, потрапляє в `bot.catch`
(`onHandlerFailure`, `src/bot/handler-failure.ts`): запис у журнал `bot error`, рядок у
`handler_failures` і відповідь людині `app.handler_failed` її локаллю («Не вдалося виконати
команду. Спробуйте пізніше.»). У рядку — мить, назва того, що впало (`/beers` без аргументів,
`callback`, `text` або тип оновлення), і перші 200 символів помилки; ідентифікатор людини й текст
її повідомлення не зберігаються (текст помилки зберігається як є, тож обробник, чия помилка може цитувати дані людини, записує лише вид помилки — так робить `/import`). Назва команди — єдине з набраного людиною, що потрапляє в рядок:
малими літерами й не довша за 32 символи (межа Telegram для команд); довша «команда» — це `text`. Таймаут обробника Telegraf (90 с) записується, але людині не
відповідають: обробник далі працює у фоні й може ще відповісти сам. Якщо такий обробник згодом усе ж упаде, цю пізню помилку Telegraf відкидає: вона не логується й не записується — лишається лише рядок про таймаут. Збій запису або відповіді
лише логується — `bot.catch` не кидає.

- **Fire-and-forget** для будь-якого handler'а, що чекає на довгу зовнішню
  роботу (refresh, route): миттєва відповідь + захоплені `ctx.telegram`/`chatId`/
  `messageId` + throttled `editMessageText`. Обхід `handlerTimeout = 90 с`.
- Зовнішні падіння — **graceful fallback**, не краш: OSRM → haversine;
  приватний Untappd-профіль → повідомлення + файловий експорт; зміна HTML →
  ловлять контрактні тести.
- **Graceful shutdown** (`createShutdown`): SIGINT/SIGTERM → стоп cron → стоп бот
  → зупинка HTTP-сервера → закриття БД → `process.exit(0)`, щоб не SIGKILL'нутись
  на чистому WAL-flush. HTTP-крок пропускається, якщо `httpServer` не передано.

### 5.5 Логування
- Виключно **`pino`** (структуровані JSON-рядки → stdout → journald).
- Рівень з `env.LOG_LEVEL` (`trace|debug|info|warn|error`, default `info`).
- Помилки джоб логуються з тегом-контекстом (`'ontap cron'`, `'enrich-orphans cron'`…).
- На хості: `sudo journalctl -u warsaw-beer-bot -f`.

### 5.6 Конфігурація і секрети
- **Усі ключі доступу читаються з `.env`** (CLAUDE.md), валідація `zod` у
  `config/env.ts`, читання **один раз** у composition root.
- Обовʼязкові: `TELEGRAM_BOT_TOKEN`, `DATABASE_PATH`, `OSRM_BASE_URL`,
  `NOMINATIM_USER_AGENT`. Опційні: `LOG_LEVEL`, `DEFAULT_ROUTE_N` (=5),
  `API_PORT` (=3000), `UNTAPPD_LOOKUP_ENABLED` (=true), `UNTAPPD_SESSION_COOKIE`,
  `ADMIN_TELEGRAM_ID`, `ADMIN_API_TOKEN` (Bearer-токен для `/admin/*`; якщо не задано —
  адмін-ендпоінти повертають `503`), `WEBSHARE_PROXY` (рядок підключення
  `user:pass@host:port` Webshare rotating-residential proxy; маршрутизує серверний
  Untappd-трафік через проксі; якщо не задано — прямий доступ),
  `UNTAPPD_BLOCK_THRESHOLD` (кількість послідовних блоків до спрацювання circuit
  breaker; default 3).
- Для `/report`: `OPENROUTER_API_KEY` (Jev), наявні `OPENAI_API_KEY` і
  `GITHUB_TOKEN`, `BUG_REPORT_MEDIA_DIR` (у проді
  `/var/lib/warsaw-beer-bot/bug-reports`) потрібні всі чотири. Без будь-якого
  з них діалог недоступний, воркер і прибирання медіа не запускаються.
  `BUG_REPORT_SELECT_MODEL` за замовчуванням `typesafe/jev-1.13`,
  `BUG_REPORT_VERDICT_MODEL` — `gpt-5.6-luna`; `GITHUB_REPO` визначає посилання
  в повідомленнях і звіті.
- `WBB_RELEASE_REQUIRED` (`true|false`, =false) — `true`: без валідного `release.json` у корені
  застосунку бот не стартує (див. «HTTP API → `GET /health`»). До переходу на artifact-layout не
  вмикається: flat-деплой `release.json` не має; вмикає його інсталятор етапу В.
- `WBB_OPERATOR_UID` (ціле ≥ 0, необовʼязковий; порожній = не задано) — UID власника знімка
  ресурсного монітора, якому довіряє щоденний статус, замість `id -u ysi`. На flat-хості не потрібен
  і до очікуваних прод-ключів не входить; задає його перехід на образ.
- **Env-валідація і безпечне редагування.** Обовʼязкові ключі валить `zod` на
  старті, якщо відсутні. Опційні-але-очікувані-в-проді (`UNTAPPD_SESSION_COOKIE`,
  `WEBSHARE_PROXY`, `ADMIN_TELEGRAM_ID`, `ADMIN_API_TOKEN`,
  `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `BUG_REPORT_MEDIA_DIR`) НЕ валять старт — бот
  лише пише `warn` на старті (`missingExpectedKeys` у `config/env.ts`), бо кожен лише
  вимикає фічу (інакше тихий збій — як 2026-06-27, коли загублений `ADMIN_TELEGRAM_ID`
  мовчки вимкнув daily-status). Прод-`.env` редагувати тільки **additively** через
  `scripts/set-env.sh KEY VALUE FILE` (бекап + upsert одного ключа, інші рядки
  зберігаються) — ніколи не переписувати файл вручну. `.env.example` — перелік ключів.
- `CWS_CLIENT_ID` / `CWS_CLIENT_SECRET` / `CWS_REFRESH_TOKEN` — OAuth-креденшели Chrome
  Web Store API (#266), тільки для `npm run release:store`; видаються Desktop-клієнтом у
  Google Cloud, consent screen МУСИТЬ бути **In production** (у *Testing* refresh-токен
  живе 7 днів). Отримання: `npm run cws:auth`.
- `CWS_ITEM_ID` — id store-item (за замовчуванням `fdelmnhijeiojadcaihfdpecfcldbndg`).
- Секрети **ніколи** не хардкодяться і не потрапляють у логи. На проді `.env`
  у `/etc/warsaw-beer-bot/.env` (`chmod 600`). `.env.example` тримати в синку.

### 5.7 Стиль і структура коду (CLAUDE.md)
- **Функціональне програмування, модульна структура.** I/O відокремлено від
  чистої логіки.
- TypeScript **strict**; типізовані залежності (`AppDeps`).
- Один репозиторій-модуль на таблицю в `storage/`.
- Match-density / іменування / ідіоми — як у сусідньому коді.

### 5.8 Чемність до зовнішніх джерел
- Єдина черга **`p-queue`** на всі зовнішні HTTP + кеш; консервативний rate-limit
  (~1 req/2s до ontap; Nominatim ~1 rps).
- **User-Agent з контактом** (`NOMINATIM_USER_AGENT`).
- Untappd-enrich батчиться (LIMIT 20/запуск) з offset'ами cron, щоб два джоби
  не били Untappd одночасно; LIMIT 20 — бюджет на запуск, спільний для on-tap і
  relay пулів кандидатів (#368), тож стеля навантаження на Untappd лишається
  незмінною — 160/добу; lookup має експоненційний backoff
  (`domain/lookup-backoff.ts`, `BACKOFF_HOURS = [0, 72, 168, 728]`): 4 спроби,
  після чого orphan **термінально dormant** (`isEligible` → false назавжди,
  поки `untappd_lookup_count` не скинуто). Орфани з `enrich_failures.review_class
  = 'not_a_beer'` повністю виключені з обох пулів кандидатів (`listLookupCandidates` і
  `listRelayLookupCandidates`).
- Після matcher-виправлення оператор запускає
  `npm run rearm-matcher-bug-orphans` (dry-run), перевіряє список і повторює з
  `npm run rearm-matcher-bug-orphans -- --apply`. Команда скидає backoff лише для
  незматчених, уже випробуваних `enrich_failures` з `review_class='matcher_bug'` і
  `candidates_count > 0`; вона не робить Untappd-запитів, а лише повертає рядки у
  звичайну enrich-чергу. У проді команда запускається з `/opt/warsaw-beer-bot`
  від `warsaw-beer-bot`, автоматично читає `/etc/warsaw-beer-bot/.env`, а `tsx`
  лишається runtime-залежністю після `npm prune --omit=dev`. Escape-hatch
  **`--ids <csv>`**: явно задані `beer_id` re-arm-яться напряму, минаючи фільтри
  `review_class`/`candidates_count` (єдина умова — рядок ще orphan,
  `untappd_id IS NULL`) — для zero-candidate класів (напр. #326 query-noise), яких
  дефолтний фільтр `candidates_count > 0` не ловить; неіснуючі чи вже зматчені id
  пропускаються з попередженням.
  **Історична пастка (#368, виправлено).** `selectRearmTargets` не вимагає рядка в
  `match_links`, тож до появи relay-пулу ре-арм для cron-недосяжних рядків був no-op:
  `untappd_lookup_count` чесно скидався, але крон їх однаково не бачив (45 із 93
  ре-армлених `matcher_bug`-рядків станом на 2026-08-08). Відтворення цифри: `applyRearm`
  виставляє `untappd_lookup_count = 0`, тож **уже ре-армлені** рядки — це
  `untappd_lookup_count = 0 AND review_class = 'matcher_bug' AND candidates_count > 0`
  (дзеркало фільтра `selectRearmTargets`, який бере ще-не-ре-армлені, тобто `> 0`).
  Тепер relay-пул їх підбирає.
- **Ops-тули: конвенція аргументів.** Список `beer_id` передається через
  `--ids <csv>` (кома-розділений, пробіл після прапорця), запис вмикається
  `--apply` (dry-run за замовчуванням) — однаково для `rearm-matcher-bug-orphans`
  і `retire-resolved-orphans`.
- Серверний Untappd-трафік (search + had-list) йде через **Webshare rotating
  residential proxy** (`WEBSHARE_PROXY`, undici `ProxyAgent`); скрейп магазинів і
  Nominatim — напряму. Circuit breaker тригериться лише після
  `UNTAPPD_BLOCK_THRESHOLD` (default 3) **послідовних** блоків (rotation: один 403
  = один флагнутий exit-IP); будь-який успіх скидає лічильник.
- **`fetch` — з пакета `undici`, не глобальний (#581).** `createHttp` і
  `createAlgoliaSearch` беруть `fetch` з npm-пакета `undici`, а не з глобального
  Node `fetch`: глобальний `fetch` — це вбудована копія undici з іншим контрактом
  хендлерів, і переданий їй `dispatcher` (з npm-`ProxyAgent`) кидає
  `InvalidArgumentError: invalid onRequestStart method`. Два HTTP-стеки в одному
  запиті — і є цей дефект; тримати `fetch` і `ProxyAgent` з одного пакета обов'язково.
  Стосується обох інстансів `createHttp` — і проксованого, і прямого (скрейп магазинів): фабрика одна на двох.
- **Стратегія ротації exit-IP (#222).** `p.webshare.io` не ротує в межах однієї
  HTTPS CONNECT тунелі, тому довготривалий `ProxyAgent` фіксує 1–2 IP на весь
  процес. Виправлення: безкукова клієнт (search-key fetch; до #616 — ще й `refresh-tap-ratings`)
  використовує режим `per-request` — новий `ProxyAgent` на кожен запит, гарантована
  ротація; кукований клієнт (`refresh-untappd`) використовує режим `on-block` —
  sticky IP, ротація лише при блокуванні (швидка ротація cookie'd-сесії виглядає
  як захват акаунту). Обидва клієнти виконують **до `UNTAPPD_BLOCK_RETRIES` ротацій на свіжих IP** (дефолт 6, б'є Cloudflare Managed Challenge на `/b`/`/user`) до
  того, як блок досягне circuit breaker. Метрика `rotated` в результаті джоба
  рахує блоки, поглинуті ротацією; `blocked` — лише ті, що пережили ретрай і
  дійшли до breaker'а.
- **Гейтований smoke справжнього Webshare (#581).** `http.webshare-smoke.test.ts`
  проганяє CONNECT-тунель крізь реальний Webshare на реальних креденшлах; вмикається
  двома змінними — `UNTAPPD_PROXY_SMOKE=1` і `WEBSHARE_PROXY` — інакше skip і в CI
  не запускається ніколи.
- Snapshot-модель замість перезапису — джерела не опитуються частіше, ніж треба.

### 5.9 Інфраструктура / деплой
- Runtime: **Node 24** (nodesource `node_24.x`) під systemd (`warsaw-beer-bot.service`).
- **Патчі хоста (#469, спека `docs/superpowers/specs/2026-10/2026-10-06-469-host-patching-design.md`).**
  unattended-upgrades ставить безпекові оновлення Ubuntu (з Ubuntu Pro — і ESM), а також Node
  з nodesource (лише лінія 24.x) і cloudflared з репозиторію Cloudflare
  (`deploy/install-host-patching.sh`). needrestart сам перезапускає сервіси на старих
  бібліотеках; інсталятор відмовляється працювати, якщо правило needrestart виключає бот,
  cloudflared, litestream або ssh. Ядро — Canonical Livepatch (вмикається кроком на хості; що він покриває поточне ядро, доводить проба P1); автоматичного
  перезавантаження немає — воно вбило б code-server і робочі сесії. litestream оновлюється
  лише вручну, бо пише бекап.
  Щогодинний root-збирач (`wbb-host-patch.timer`, `deploy/install-host-patch-collector.sh`)
  пише `/var/tmp/wbb-host-patch/summary.json`; рядок «Інфраструктура» щоденного статусу читає
  його (очікування перезавантаження, Livepatch, не перезапущені після оновлення бот/cloudflared/
  litestream/ssh, безпекові оновлення при мовчазному unattended-upgrades) і апстрім-факти, які
  бот завантажує раз на добу (`host-upstream`: безпекові релізи Node 24, кінець підтримки Node 24,
  релізи litestream). Кінець підтримки Ubuntu 24.04 — константа. Підсумок старший за 3 год —
  `нема даних: збирач патчів мовчить`. З безпековим релізом Node порівнюється версія **процесу бота**
  (`process.versions.node`), а не пакет `nodejs` із підсумку хоста: на flat-хості це те саме число,
  у контейнері — лише вона правильна (дизайн 2026-10-11 §10). Тому рядок Node не залежить від
  підсумку хоста й лишається у звіті, коли той недоступний; litestream і далі порівнюється з пакетом
  із підсумку.
  Коли хост чекає перезавантаження, бот раз на це перезавантаження (і ще раз після кожного
  «Нагадати через 3 дні») пише адміну з кнопками «Зараз» / «О 04:00» / «Нагадати через 3 дні».
  Кнопки несуть `since` свого перезавантаження; кнопка старого повідомлення нічого не робить (у перші хвилини після
  перезавантаження, поки збирач не оновив підсумок, бот ще може прийняти натискання й надіслати
  запит — тоді його відхиляє root, бо `/run/reboot-required` уже немає).
  Бот не перезавантажує хост сам: він пише запит у `/var/lib/wbb-host-patch/reboot-request`, а
  root-юніт `wbb-reboot-request.path` (`deploy/install-reboot-request.sh`) виконує його лише поки
  існує `/run/reboot-required`. «О 04:00» — за Варшавою; повторне натискання не планує другого.
- SQLite у `/var/lib/warsaw-beer-bot/bot.db` (WAL).
- Деплой — **merge-deploy** (`deploy/autodeploy.sh`, таймер кожні 5 хв, спека
  `docs/superpowers/specs/2026-09/2026-09-30-merge-deploy-design.md`): хост сам деплоїть голову
  `main`, коли вона 10 хв не рухалась, CI зелений саме на цьому SHA і в діапазоні немає hold.
  Мердж — це дозвіл: право писати в `main` означає прод. Перед деплоєм: збірка й `npm audit` у
  клоні (вердикт — з JSON-звіту, не з коду виходу: high/critical → відмова, звіту нема → повтор
  на наступному тіку, #795), знімок БД `VACUUM INTO` і пробна міграція на копії.
  Протягом 10 хв після рестарту збій (3 невдалі `/health` поспіль, старт довше 120 с, зміна
  `NRestarts`) відкочує **код і БД** до знімка, зберігаючи `post` для людини. Hold: шлях, що
  потребує root (sudoers, юніти, litestream, `install-*.sh`, `rsync-filter`, встановлені копії
  деплоєра), або PR з міткою `deploy:hold` і маркером `[deploy:hold]` на початку заголовка. Hold
  знімає ручний `bash deploy/deploy.sh`.
  Сам `deploy.sh`: rsync allowlist build/runtime-файлів → `/opt` → `npm ci` → `npm run build` →
  `npm prune --omit=dev` → `systemctl enable` + явний **`restart`**.
  (`enable --now` на запущеному unit'і не перезапускає).
- **Runtime-образ (деплой образом і відкат лише коду, спека
  `docs/superpowers/specs/2026-10/2026-10-11-wbb-image-deployment-design.md`; зараз — ядро, лише
  CI, хост образ не використовує).** Job `image` у `.github/workflows/ci.yml` на кожному push і на
  кожному PR, крім PR, що міняє лише файли рішень (нижче), збирає образ `deploy/image/Dockerfile` (`linux/amd64`, один маніфест; build-stage
  `node:24-bookworm`, runtime `node:24-bookworm-slim`, обидва за digest із `mirror.gcr.io`;
  runtime-digest — літерал у `FROM`, щоб його бампав Dependabot `docker`). У `/app` — payload
  `package_runtime.py` (як нижче, плюс `scripts/autodeploy/audit-verdict*.ts`), `trial-migrate.cjs`,
  `start-check.cjs` і `.content-digest`. Production `node_modules` ставляться в окремій теці, куди
  build-stage поруч із `package.json` і lockfile копіює `deploy/vendor/domutils-4.1.2.tgz`: без архіву
  `npm ci` падає. Копія зникне разом із прокладкою (#1168). Мітка `wbb.content` — sha256 маніфесту payload-у без
  `release.json` разом із digest-ом runtime-бази: однакова мітка означає той самий runtime
  (майбутній noop на хості). Smoke у CI, усе з `--read-only --network=none` і підставним оточенням:
  старт до `api listening` і `/health` з правильним `releaseSha` (`start-check` запускає бота з
  передзавантаженим `offline-telegram.cjs`: без мережі `bot.launch()` відхиляється й інакше вбиває процес; терпиться лише ця відмова, будь-яка інша необроблена — провал перевірки; з `--leave-running` вона після вердикту виходить, не сигналячи ботові — під AppArmor хоста процес у контейнері не може сигналити іншому, і бота вбиває кінець контейнера; таймаут старту — `START TIMEOUT`, а смерть бота від SIGKILL (OOM-кілер ядра) — `START KILLED`: обидва вихід 75, «не вдалося перевірити»),
  trial на свіжій БД, проби payload-у (SQLite, міграція, assets, ops), вердикти аудиту на фікстурах,
  відмова запису в `/app`. На push у `main` образ іде в
  `ghcr.io/ysilvestrov/warsaw-beer-bot:<sha>` з атестацією `attest-build-provenance`; рядок
  `IMAGE-DIGEST sha=… digest=… content=…` — у summary run-у. Аудит production-залежностей —
  останнім кроком, з образу, тим самим `audit-verdict-cli`, що й на хості: на push у `main` він
  іде після публікації й high/critical (чи аудит, що не відбувся) валить job — `ci` червоний,
  merge-deploy цей SHA не деплоїть; на PR — лише анотація `::error::`, job не падає (advisory,
  опублікований апстрімом, не блокує мердж). Check `ci` вимагає `image=success`
  на будь-якій події, з одним винятком: PR, що міняє **лише** файли рішень
  (`decisions/<дата>-pin-….json`, `-remap-….json`, `-release-….json`), дизайн-документи
  (`docs/superpowers/**/*.md`) і `PLAN.md`, коду не зачіпає, тож job `scope`
  (`scripts/decisions/pr-scope.sh`, класифікує власний диф PR) позначає його, typecheck, тести й
  `image` для нього пропускаються, лишається лінтер рішень, а `ci` вимагає, щоб `image` був саме
  `skipped`, а `scope` — `success`. Інші документи (`docs/agent/`, `docs/extension-install-uk.md`, `spec.md`,
  `CLAUDE.md`) ідуть повним CI: частину з них читають тести або сайт. Це економія, а не замок: «лише `decisions/`» перед виконанням
  рішення доводить сам data-agent. Кожен push у `main` проходить повний CI. Артефакт Actions `wbb-release-*` більше не публікується.
- **PR із форка дозволяє правки мейнтейнера (спека
  `docs/superpowers/specs/2026-12/2026-12-12-fork-maintainer-edits-design.md`).** Job
  `maintainer-edits` у `ci.yml` входить в агрегат `ci`: на `pull_request` він мусить бути `success`,
  на `push` — саме `skipped`. PR, чия голова в самому репо (власник, Dependabot), проходить без
  перевірки; PR із форка особистого акаунта проходить, лише коли `maintainer_can_modify` — `true`.
  Значення читається живим запитом `GET pulls/{n}` під час запуску, а не з payload події: перезапуск
  бачить старий payload, а перемикання прапорця не породжує задокументованої події, тож після
  ввімкнення прапорця потрібен «Re-run failed jobs» або новий пуш. Форк організації, де GitHub
  прапорця не пропонує, проходить із `::notice::`; видалений форк або непрочитане значення — червоні.
  Зелений результат стверджує прапорець лише на момент запуску. Рішення приймає
  `scripts/ci/maintainer-edits.ts` (ESM без залежностей, запускається голим `node` 24).
- **Runtime artifact (історія; спека
  `docs/superpowers/specs/2026-10/2026-10-08-wbb-artifact-deployment-design.md`, замінена спекою
  2026-10-11; код `deploy/release/` лишається до плану переходу).** Колись на кожен push у `main` job `package` у `.github/workflows/ci.yml`
  (`ubuntu-24.04`, Node 24, тільки після зеленого `build`) збирає payload саме цього SHA:
  `dist` без тестів (`tsconfig.release.json`), production `node_modules` (`npm ci --omit=dev`),
  `src/api/fest-print/**` (сторінку й бібліотеку роут читає з диска) і TS-джерела десяти ops-команд
  (`alias-key`, `rearm-aliased-orphans`, `rearm-matcher-bug-orphans`, `adjudicate`,
  `close-orphan-issue`, `pin-match`, `repair-legacy-card`, `dispose-legacy-orphan`,
  `retire-resolved-orphans`, `cluster-triage`) з їхніми імпортами — `tsx` лишається production-залежністю.
  `release.json` називає SHA, run/attempt, Node/ABI і glibc; `tree-manifest.json` перелічує кожен
  файл (mode, розмір, SHA256), теку й symlink. Перед публікацією CI розпаковує архів у нову теку,
  звіряє дерево з маніфестом і запускає payload з порожнім оточенням: SQLite, двічі міграцію,
  сторінку fest-print через її роут, завантаження кожної ops-команди та старт `dist/index.js` до
  першої перевірки env. Тоді ж `npm audit --omit=dev` по дереву, яке їде (high/critical — червоно).
  Артефакт `wbb-release-<sha>-<run_id>-<attempt>` (`runtime.tar.gz` + `.sha256`) живе 30 днів.
  На `main` стабільний check `ci` зелений лише з успішним `package`; на PR `package` пропускається.
  **Прийняття релізу на хості (Ядро-2а, код без установки).** `deploy/release/wbb_release.py publish`
  приймає SHA лише з довіреного run: завершений успішний push-run `.github/workflows/ci.yml` на `main`
  цього репо саме для цього SHA, `package` і `ci` успішні в тому самому attempt, artifact з ім'ям цього
  attempt, знайдений серед артефактів цього run, не прострочений і з `digest`. «Останнього зеленого»
  не буває: нуль або два кандидати — відмова. SHA256 ZIP має дорівнювати `digest`; у ZIP рівно два
  звичайні файли; tar перевіряється тими самими правилами, що в CI. Усі перевірки йдуть над приватною
  копією архіву; дерево стає `releases/<sha>` одним rename, і лише потім з'являється receipt
  (`receipts/<sha>.json`, 0600: run, attempt, artifact, ZIP-, tar- і tree-digest). Прийнятий SHA не
  змінюється: ті самі байти вдруге — no-op, інші — відмова. `verify` звіряє дерево з receipt без мережі.
  Токен іде лише на `api.github.com`; підписаний URL сховища запитується без нього й ніде не друкується.
  **Перевірка прийнятого релізу до активації (Ядро-2б, код без установки).** `wbb_release.py audit`
  (від оператора, ніколи від root) заново питає registry про lockfile саме цього релізу. Receipt
  оператору недоступний (root, 0600), тож аудит доводить свої входи інакше: `releases/` і дерево
  належать root і нікому більше не доступні на запис, а байти `package.json` і `package-lock.json`
  хешуються під час читання й мають збігтися з root-owned `tree-manifest.json`; digest маніфесту аудит
  друкує, і контролер звіряє його з receipt через root-крок `verify`. У свіжу теку йдуть лише ці два
  файли (поруч покладений `.npmrc` npm читає), registry
  вказано явно, обидва конфіги npm — власні порожні файли, оточення — лише `PATH` і `HOME`, без install і
  lifecycle-скриптів. Вердикт — з JSON за правилами #795 (той самий текст, що в `audit-verdict.ts`, це
  перевіряє тест): high/critical → відмова, звіту нема → «повторити», не провал SHA. Лише після чистого
  аудиту код релізу вперше виконується — у фіксованому sandbox `wbb-trial` (`systemd-run`: користувач
  `wbb-trial`, без мережі, без `/home`, без env і даних бота та стану деплою, система read-only, писати
  можна лише у власний scratch, без capabilities, 768M / 1 CPU / 64 задачі, 30 с для проби і 120 с для
  trial з вбивством усієї cgroup). `probe` звіряє Node/ABI/glibc хоста з `release.json` і відкриває
  SQLite коду релізу; `trial` двічі мігрує приватну копію `pre`-знімка (хешується тим самим проходом, що
  копіюється) кодом релізу й перевіряє `foreign_key_check`/`integrity_check`. Знімок задається лише ім'ям
  (`<ім'я>-pre.db`) у фіксованій теці `/var/lib/warsaw-beer-bot/deploy-snapshots`, не шляхом; і знімок, і
  його `.sha256` відкриваються від однієї відкритої теки й не через symlink. Міграція проходить, лише якщо
  після неї є версія схеми, вона не менша за початкову і БД не новіша за найновішу схему, яку знає сам
  реліз. Перед кожним запуском дерево ще раз звіряється з receipt, а в systemd не має бути жодного іншого
  unit `wbb-trial-*` — інакше «повторити». Результат запуску береться з останнього рядка systemd
  `Finished with result:`, а не лише з коду виходу: якщо systemd не запустив unit (немає зв'язку з шиною)
  або створив його, але не дійшов до запуску Node (статуси systemd 200–243, як `226/NAMESPACE`, чи
  `resources`) і рядка результату нема, це «повторити», а не провал кандидата; Node, що стартував і впав
  без рядка результату, і вбитий за лімітом часу чи пам'яті кандидат — провал. Після кожного запуску —
  і коли очікування перервано — unit зупиняється й підтверджується зупиненим (`TimeoutStopSec=10s`); без
  підтвердження тимчасова тека не видаляється, а відповідь — «повторити» з її шляхом. Кожна команда
  друкує один рядок вердикту; `probe`/`trial` додають другий `NODE <шлях> <sha256> <версія> <ABI>` —
  саме той бінарник, яким запускали, щоб контролер звірив його з Node бота; `audit` — деталі з другого
  рядка. Коди виходу: 0 — ок; 1 — **лише** поганий кандидат і лише разом із рядком `PROBE FAILED`,
  `TRIAL FAILED` чи `AUDIT ADVISORY`; 2 — відмова (немає receipt, дерево змінилося, неправильне ім'я
  знімка; `REFUSED:` у stderr) — це не вердикт про кандидата; 64 — неправильний виклик; 70 — внутрішня
  помилка (traceback у stderr); 75 — зараз не вдалося оцінити, повторити (немає користувача `wbb-trial`,
  не створилась тимчасова тека, unit не стартував, аудит без звіту). Провалом SHA контролер вважає
  лише 1 разом із рядком вердикту: збій хоста ніколи не записується як поганий кандидат.
  **Перемикання релізу і відкат (Ядро-2в, код без установки).** Стан контролера — один файл
  `deploy-state.json` (версія 2), що пишеться атомарно з fsync: фаза (`settled`, `activating`,
  `observing`, `rolling-back`, `unverified`, `recovery-failed`) і **намір** — дія, яку заплановано.
  Намір записується **до** дії, а наступний — лише після того, як результат прочитано з хоста (стан
  unit, куди вказує `current`, `releaseSha` з `/health`), а не припущено. Кожна дія ідемпотентна, тож
  після падіння контролера в будь-якій точці наступний запуск просто повторює записаний намір і доводить
  справу до кінця. Активація починається лише зі спокою, де є settled-реліз (на нього й відкочуємось), і
  ніколи для SHA, що провалився останнім; **до** зупинки бота перевіряються обидва дерева — кандидата й
  попереднього settled-релізу — і кожне має збігтися з записаним digest, інакше активація не починається
  й нічого не записується. Далі: зупинити бот, перемкнути `current`, запустити, вікно. Кожне перемикання
  (і до кандидата, і назад) повертає digest дерева з receipt, і рушій звіряє його із записаним: розбіжність
  на шляху до кандидата — повернення без БД і без вироку, на шляху назад — `recovery-failed`. Вікно — як
  у merge-deploy: за 120 с кандидат має відповісти healthy **своїм** SHA (старий процес, що відповідає ok,
  — провал), далі до 600 с від старту перевірка кожні 10 с; три невдачі поспіль або зміна `NRestarts` —
  відкат. Кожна перевірка записується. Якщо між двома минуло понад 30 с, годинник пішов назад від
  попередньої перевірки, стався reboot або `NRestarts` жодного разу не прочитався, вікно не доведене —
  `unverified`: кандидат працює далі, нічого не відкочується, але settled він не стає, і нова автоматична
  активація чекає рішення людини. Відкат: кандидат записується як провалений; бот і Litestream
  зупиняються й це підтверджується; БД після кандидата зберігається в повний post (повтор його не
  переписує); `bot.db` відновлюється з pre лише після повного post; `current` повертається на попередній
  settled-реліз; стартують Litestream і бот, і попередній SHA має відповісти healthy за 120 с. Якщо
  зупинені writers знову працюють (reboot підняв unit-и, а бот стартує з `current` — можливо, кандидат, і
  він пише), їх зупиняють ще раз, і **кожна така зупинка знімає новий post у власну теку**
  (`…-rollback-post-2`, `-3`, …): готовий post ніколи не видається за БД, яка змінилася після нього. Записи
  між pre і **останньою** зупинкою writers лишаються тільки в post-ах — подія відкату називає їх усі, і
  зводить їх людина. Якщо кандидат не стартував зовсім (перемикання відмовило), повертається попередній
  реліз без жодного дотику до БД і без вироку кандидату. Reboot під час активації, коли `current` уже
  вказує на кандидата, такого доказу не лишає: unit бота стартує з `current`, тож кандидат міг уже
  запрацювати й писати в БД. Тоді активація йде далі до старту (працюючий процес не перезапускається) і
  звичайного вікна, ніколи назад до перемикання чи повернення без БД; сам reboot вироком кандидату не є —
  провал його власного вікна, як завжди, означає повний відкат коду й БД. Те саме, коли вже почалося
  повернення без БД, а після reboot `current` вказує не на попередній реліз, або бот працює й не
  відповідає як попередній реліз: те, що стартувало, могло писати — навіть якщо вже зупинилось, —
  тож БД повертається до `pre` з власним post, як при відкаті, але без вироку кандидату. Так само
  під час самого відкату: будь-який reboot після готового post чи відновленої `pre` означає нову
  зупинку writers, новий post і повторне відновлення — до перемикання на попередній реліз `current`
  за записом рушія ще кандидат, тож вказівник нічого не доводить; лише на кроці перемикання
  `current` на попередньому релізі означає, що після reboot працював саме він, і його записи лишаються. Пауза між пробами
  вікна — окремий крок: після неї reboot, крок годинника й розрив понад 30 с перевіряються знову,
  до проби. Відновлена БД зберігає точний режим доступу, незалежно від umask. Збій хоста (sudo, systemctl,
  I/O) не стає вироком кандидату — крок лишається наступному запуску; єдиний свідомий виняток, як у
  merge-deploy: проба `/health`, яка не отримала відповіді, рахується проваленою пробою (тож `/health`,
  недоступний усе вікно, з будь-якої причини відкочує кандидата), а непрочитаний `NRestarts` — ні зміна,
  ні успіх. `current`, якого `publish` не розуміє (тека, чужа ціль), до старту кандидата — повернення без
  БД, на старті — блокування до рішення людини, у відкаті — `recovery-failed`, у спокої — `drift`. Крок
  відкату, який повтор не вилікує (немає повного post, pre не збігається з контрольною сумою, попередній
  реліз не проходить перевірку), — `recovery-failed`: доказ лишається, нічого нового не стартує. Якщо ж
  попередній реліз не відповів healthy, відкат лишається незавершеним на кроці старту (наступний запуск
  повторює його, запускаючи лише неактивний unit і ніколи не перезапускаючи активний), а результат —
  `recovery-failed` для критичного сповіщення. Кожна подія доказу несе ідентифікатор своєї транзакції, а
  стан після завершення (settled, відкат, повернення без БД) зберігає `lastTxn` — щоб сповіщення про
  результат надсилалось рівно раз на транзакцію, навіть коли запуск, що до нього дійшов, упав до
  сповіщення. Якщо в спокої `current` або запущений процес — не settled-реліз, це `drift`: лише
  повідомлення, без дій. Тест перериває рушій перед і після кожного виклику хоста й кожного запису стану
  і перевіряє за станом світу (який реліз обслуговує процес, куди вказує `current`, файли БД і post), що
  наступний запуск доходить до того самого результату — коли він приходить раніше, ніж розрив у 30 с
  обірвав би вікно; пізніший запуск посеред вікна дає `unverified`, а не той самий результат.
  **Tick — хто вирішує, чи і що активувати (обв'язка 2в, етап А, код без установки).** `tick.py` замінить
  bash-овий merge-deploy: таймер викликає `tick.py timer`, людина — `tick.py deploy [--force] [--ack-holds …]`
  (з-під root — відмова). Кожен крок іде під тим самим lock, що й у merge-deploy: таймер, заставши його
  зайнятим, тихо виходить і раз на добу каже, якщо lock тримають довше 35 хв; ручний запуск чекає до 30 с.
  Порядок: спершу рушій доводить до кінця те, що лишив попередній запуск (і під PAUSED теж, і за
  зіпсованого стану tick-а — той зупиняє запуск кодом 70 лише після цього); далі PAUSED
  зупиняє таймер, але не людину; далі drift, `unverified` і `recovery-failed` — нагадування раз на добу.
  Drift — коли settled-реліз не той, що вказує `current` чи відповідає процес; якщо ж `/health` мовчить
  три проби по 10 с, це «бот недоступний», а не інцидент про реліз. Таймер на них зупиняється, а ручний
  запуск (`deploy`, `--force`) іде далі, лише надрукувавши їх: людині спека забороняє обходити тільки
  незавершене відновлення й lock (merge-deploy так само пропускав), а перед зупинкою бота рушій однаково
  перевіряє обидва дерева — кандидата й settled. Свіжий `main` тягнеться до того, як захист від регресії
  дивиться на settled (коміт, якого клон ще не має, ні від чого не походить і читався б як регресія); git,
  що не зміг відповісти, і перевірка встановлених копій, що впала, — «не можу оцінити»: чекати й нагадувати
  раз на добу, а не код 70. Потім гейти таблиці §5 GATE-001: є
  settled-реліз (інакше перше встановлення — крок оператора), свіжий `main`, предок і захист від регресії,
  останній провалений SHA, пауза після `aborted` (1 год, далі вдвічі довше за кожне повторне, не більше
  24 год, лише таймер), пауза після транзієнтної підготовки (див. етап Б нижче), 10 хв тиші `main` (лише таймер), актуальні встановлені копії, holds, CI саме цього
  SHA. Провалом CI вважається лише вердикт самого CI (run чи обов'язкова job цього SHA завершилися
  неуспішно); збій GitHub, відсутній токен чи неповний список — «не можу прочитати CI»: чекати, раз на добу
  нагадування. Holds — **кожна встановлена копія з одного списку** (`deploy/release/**`, юніти, sudoers, конфіги
  Litestream, скрипти, що їх запускає root, копії merge-deploy) плюс інсталятори, `ci.yml` і мітка
  `deploy:hold`; той самий список перевіряє й installed-current. Таймер на hold лише нагадує; людина
  проходить, назвавши в `--ack-holds` рівно показані ключі (`path:<шлях>`, `pr:<номер>`) — `--force`
  обходить тільки предка, не holds і не захист від регресії. Підтвердження діє до цього SHA (`ackThrough`):
  holds рахуються від найновішого з settled і `ackThrough`, який ціль містить, тож діапазон, що виявився
  noop, не тримає таймер на кожному наступному злитті; кожен settle теж підтверджує по собі. «Нічого не їде» визначає payload, а не
  rsync-filter: кандидата завантажують і публікують (якщо його ще не прийнято; уже прийнятий реліз того самого SHA активується з раніше прийнятих байтів, навіть якщо новий trusted run має інший digest), і якщо його `tree-manifest.json` без `release.json`
  збігається з settled, активації нема, а SHA запам'ятовується як `noop` разом із settled, з яким його
  порівняли, і більше не готується, доки settled той самий —
  документація й тести так і не стають релізом. Інакше аудит, проба, pre-знімок і trial; безпосередньо
  перед стартом гейти перевіряються ще раз (`main` не зрушив, PAUSED нема, holds ті самі), і лише тоді
  рушій зупиняє бот. Поганим кандидат стає тільки від вироку (код 1 разом із рядком вердикту) або від
  власного відкату рушія; збій хелпера чи хоста, будь-яка внутрішня помилка — ні: вона дає критичне
  повідомлення з типом і текстом і код 70. Повідомлення: підсумок транзакції (settled, відкат,
  повернення без БД, `unverified`, `recovery-failed`) — **рівно раз на транзакцію**, за станом рушія, тож
  падіння між завершенням і повідомленням дає повідомлення наступним запуском, а не втрату; блокування з
  лежачим ботом — критичне одразу і ще раз через 15 хв; стійкі стани — раз на добу; довжина обрізається за
  символами. Коди виходу: 0 — нічого, чекаю, settled, noop; 1 — відмова або hold; 2 — відкат; 3 —
  `recovery-failed` або блок із лежачим ботом; 4 — стан не записано; 70 — внутрішня помилка.
  **Справжні адаптери хоста (обв'язка 2в, етап Б-ядро, код без установки).** `tick.py` збирає своє
  оточення сам (`make_env`): `Host` рушія й `Helpers` tick-а виконують кожну команду з таймаутом і
  точним argv, без shell. Від імені оператора — стан юнітів і `NRestarts` (`systemctl show`), одна проба
  `/health` (3 с; порт — `API_PORT` бота, читаний раз на tick), git у приватному клоні merge-deploy, `gh`
  (мітки PR і токен для перевірки CI та завантаження artifact у приватну теку оператора), аудит релізу,
  читання `current` і маніфесту. Від root — лише через `sudo -n`: `systemctl stop|start` бота й Litestream
  (наявне правило) і root-хелпер `wbb-release` (`publish`, `verify`, `switch`, `probe`, `trial`). Від
  користувача бота (наявне правило merge-deploy) — pre-знімок і його видалення, post і відновлення БД,
  читання `.env` (порт, токен і чат Telegram). Код 1 від хелпера є вироком лише разом із його рядком
  вердикту для цього SHA: sudo теж виходить з 1, тож 1 без рядка — збій хоста, не вирок. Повідомлення йдуть
  у Telegram напряму, не через бота: деплой, що його поклав, однаково має про це сказати; токени ніколи не
  потрапляють у вивід, текст помилки чи argv. Рушій і tick міряють час одним годинником. **Обмеження
  порядку:** відкат чекає, що попередній реліз відповість `/health` власним `releaseSha`; застосунок віддає
  його лише з `release.json`, якого нинішній flat-деплой не має, — тож перший artifact-реліз і будь-який
  попередній, на який відкочуються, мусять бути artifact-релізами, а до того будь-яка проба кандидата чи
  базового релізу вважається невдалою.
  **Обв'язка 2в, етап Б (периферія-1, код без установки).** Застосунок віддає `/health.releaseSha`
  (див. «HTTP API → `GET /health`»; `WBB_RELEASE_REQUIRED` вмикає інсталятор етапу В разом із переходом на
  artifact-layout). Дві ручні команди оператора — таймер їх ніколи не викликає — під тим самим lock (зайнятий
  — відмова з кодом 1 після 30 с): `tick.py rearm --sha <sha>` знімає `lastFailedSha`, лише коли він дорівнює
  цьому SHA, і паузу після `aborted` для цього SHA (повідомлення з вироком, що ще чекає доставки, лишається
  в черзі, але позначене записаним, тож жоден tick не запише SHA назад; знята пауза не рахується повторно);
  `tick.py ack-baseline --from <sha>` знімає захист від регресії, лише коли його `from` — цей SHA. Обидві
  відмовляють без змін (код 1), коли нічого записаного цей SHA не називає або поки відкрита транзакція,
  друкують, що змінили, і пишуть подію `rearm` / `ack-baseline` у доказ `deploy-state.json`. Підготовка
  спершу питає `wbb-release verify`: кандидат, чиє дерево вже звіряється з receipt (його опублікував
  попередній tick), не завантажується й не публікується вдруге. Транзієнтна підготовка (не вирок) рахується
  в tick-стані `prepareRetry {sha, count, at}`: таймер повторює той самий SHA через 5 хв × 2^(n−1), не
  рідше ніж раз на годину; інший SHA починає лік заново, будь-яке інше завершення підготовки його знімає;
  людину пауза не тримає. Команда хоста, що перевищила таймаут, отримує спершу SIGTERM і лише через 10 с —
  SIGKILL: `sudo` передає SIGTERM процесу, який запустив від root, а SIGKILL — ні, і той лишився б сиротою.
  **Встановлення control plane (етап В, ядро) нічого не перемикає.** `sudo bash deploy/install-release.sh`
  з чистого checkout-у кладе бібліотеку в `/usr/local/lib/wbb-release`, root-хелпер
  `/usr/local/libexec/wbb-release`, `wbb-tick` для оператора, окремий sudoers-файл `wbb-release` (правило на
  кожне дієслово хелпера, яке адаптери викликають через sudo, — `audit` іде без root, — плюс `systemctl
  stop|start` бота й Litestream; `visudo -cf` до заміни), системного користувача `wbb-trial`, каталоги
  `/var/lib/wbb-trial` (root, 0755 — батьківський для 0700-каталогів кожного прогону), root-приватні
  `/var/lib/wbb-deploy` з `receipts` і `/etc/wbb-deploy` (0700) та юніти tick-а — **вимкненими**; `--check`
  нічого не пише й показує розбіжності. Код 1 — розбіжність (`--check` або та, що лишилася після
  встановлення) чи відмова передумови; 70 — внутрішня помилка, зокрема модуль інсталятора, що не імпортується.
  Встановлені копії, яких оператор не може прочитати (sudoers 0440), звіряє root: `wbb-release digest --path`
  друкує їхній sha256, власника й режим. `publish` бере ZIP лише зі stdin (`--archive -`, інше — відмова):
  root не відкриває жодного шляху, названого оператором; ZIP відкриває сам оператор і передає хелперу. Зламана бібліотека не маскується під вердикт: обгортки (відсутня бібліотека, вхідний
  скрипт, що не компілюється) й модулі (збій імпорту) виходять з 70 (хелпер) і 71 (tick), а не з 1. Збій юніта tick-а, про який він не сказав сам (таймаут,
  сигнал, 64, 71), повідомляє адміну `wbb-tick-failed` — раз на UTC-добу на текст.
  **Хост артефакт поки не використовує**: `/opt` лишається flat-деревом, таймер tick-а вимкнений, а
  `deploy.sh` і merge-deploy збирають код як описано вище — перехід на artifact-layout, міграція стану,
  звуження старих правил sudo, retention і обгортка `deploy.sh` — наступний етап.
- **Захист від регресії деплою (#767/#768).** Дизайн:
  `docs/superpowers/specs/2026-10/2026-10-01-767-768-deploy-regression-design.md`.
  Ручний `deploy.sh` під спільним lock, до першого `sudo`, дозволяє лише HEAD,
  що містить записаний `DEPLOYED_SHA`; невідомий SHA, відкат чи розбіжна історія
  блокуються. Порожній baseline дозволяє перший деплой/повторне встановлення
  baseline. Явний `--force` обходить лише перевірку ancestry й записує старий та
  новий SHA у журнал; root/lock залишаються обов'язковими. Мережевої перевірки
  свіжості `main` у ручному скрипті немає.
  Tick зберігає `LAST_SEEN_DEPLOYED_SHA` як спостережений запис деплою, не як
  доказ здоров'я production. Перша поява лише встановлює точку відліку.
  Підтверджений рух назад або розбіжна історія викликає окреме попередження:
  SHA, кількість утрачених reachable-комітів та унікальних PR (невдале API →
  кількість PR невідома). До сповіщення записується `REGRESSION_FROM_SHA` /
  `REGRESSION_TO_SHA`; цей hold блокує автодеплой навіть після нових мерджів
  і пояснюється в HELD разом зі звичайними причинами hold. Часткове відновлення
  вперед його не знімає: запис production має знову містити початковий FROM.
  Збій сповіщення залишає подію для повторної доставки; відсутній Git-коміт
  блокує оцінку, не стираючи попереднє спостереження. Власний автоматичний
  rollback застосовує `--force` і записує нове спостереження, тому не створює
  другого попередження про ручну регресію. Старі копії deploy.sh не захищені;
  зміни між ticks або до першого спостереження можуть бути невидимі.
  Якщо початковий коміт не входить у main (наприклад, після squash merge) або
  попереднє спостереження більше не доступне в Git, людина після діагностики,
  ручного деплою та перевірки здоров'я може явно прийняти поточний baseline:
  процедура `deploy/README.md` → Operator acknowledgement зберігає копію state
  й під спільним lock очищає лише спостереження, regression fence та його
  notice. Наступний tick встановлює нове спостереження; LAST_FAILED_SHA і
  стан rollback/window не скидаються. Dirty tree як і раніше очищає baseline;
  ancestry-перевірка HEAD не доводить походження незакомічених файлів.
- Бекап: **Litestream** → Cloudflare R2 (стрім WAL), креденшели лише з env/конфіга.
- Cron — у процесі через `node-cron` (зміна частоти = окремий PR).
- **Операційний монітор root FS.** Окремий `scripts/ops/resource_monitor.py`
  перевіряє statvfs(`/`) через operator cron кожні 5 хвилин, без перезапуску бота.
  Inode warning: >=80% протягом 15 хвилин; critical: >=90% або <100000 вільних.
  Disk warning: <=10 GiB протягом 15 хвилин; critical: <=5 GiB негайно.
  Історія обмежена 864 samples; прогноз потребує >=13 безперервних вимірювань
  за >=1 годину без cleanup-зростання free counters. Наявний Telegram admin-канал
  отримує лише переходи inode/disk та їх відновлення, з acknowledgement після
  ok:true. Зміни інвентарю тестових каталогів та їх зникнення окремих повідомлень
  не викликають і не додаються до ресурсних алертів, зокрема після оновлення
  старого state.
  `deploy/install-resource-monitor.sh` ставить копії в operator `.local/lib`,
  зберігає чужі cron jobs і надає `wbb-test` для старих checkout. Виявлені
  аварійні каталоги автоматично не видаляються; busy inventory не означає recovery.
  Монітор публікує окремий атомарний діагностичний знімок
  `/var/tmp/wbb-resource-monitor/summary.json` (каталог оператора 0755, файл
  0644); приватний state залишається 0700/0600. Знімок не містить імен
  каталогів, PID, команд або секретів. Ранковий `dailyStatus` читає знімок як вхід підсистеми «Інфраструктура»: вільний диск
  (🟡 ≤ 10 GiB, 🔴 ≤ 5 GiB), вільні inode (🔴 < 100 000), кількість каталогів на
  перевірку (🟡 > 0). Це лише інвентар
  managed test runs, не всі тимчасові файли хоста; кількість не доводить,
  що каталог покинутий або безпечний для видалення. Неповний/зайнятий/невдалий
  інвентар — 🟡 «нема даних: інвентар тестових каталогів», не нуль. Читач приймає лише
  валідний version-1 JSON до 16 KiB з безпечними типом, правами та власником
  файлу/каталогу: обидва UID мають збігатися з незалежно отриманим UID
  оператора `ysi` (той самий акаунт, що у sudoers; `/usr/bin/id -u ysi`,
  timeout 1 с, cap 64 bytes) — або з ключем `.env` `WBB_OPERATOR_UID`, коли його задано: тоді
  `id` не викликається (у контейнері акаунта `ysi` немає). Власник знімка не є джерелом довіри до себе.
  Вік до 15 хв включно є свіжим; старший знімок дає
  🟡 «нема даних: дані монітора застарілі», майбутній timestamp або відсутні/нечитабельні/некоректні
  дані — 🟡 «нема даних: дані монітора недоступні». Це не блокує решту звіту. Публікація знімка
  незалежна від Telegram-доставки; збій експорту не блокує ресурсні алерти.
  Збій пошуку operator UID або закриття file descriptor також дає недоступні
  дані, не зриваючи ранковий репорт; читач пробує закрити обидва дескриптори.
- **HTTP API** (Hono): слухає `127.0.0.1:API_PORT` (default 3000) — нових
  вхідних портів не відкриваємо. Доступний зовні через **наявний
  Cloudflare-тунель**; для публічного hostname додати роут
  `beer-api.ysilvestrov-ai.uk → http://localhost:3000` у Cloudflare Zero Trust
  дашборді (тунель token-managed → роути в дашборді, **не** в локальному файлі).

### 5.10 Автоматичне рев'ю PR (Adversarial Review)
Кожен Pull Request автоматично рев'юється AI-агентом через GitHub Actions —
доповнення до людського рев'ю, не заміна. Оригінальну заміну сторонньої дії
`anc95/ChatGPT-CodeReview` власним скриптом здійснено 2026-06-19 (#143 → PR #174);
той однопрохідний дизайн застарів і **переписаний на двоетапний пайплайн 2026-07-28
(#175)** через слабку якість зауважень `gpt-4o-mini` (5 зауважень на #174, 0 реальних
багів, включно з галюцинованим P0). Дизайн/план/вимір:
`docs/superpowers/specs/2026-07/2026-07-28-ai-review-quality-design.md`,
`docs/superpowers/plans/2026-07/2026-07-28-ai-review-quality.md`,
`docs/superpowers/specs/2026-07/2026-07-28-ai-review-measurement.md`.

- **Двоетапний пайплайн.** `detent pr-review` (пакет `@ysilvestrov/detent`, настройки в `prReview` у `detent.json`, промпти в `.detent/prompts/`) оркеструє чотири чисті
  кроки: `find` — жадібний прохід, що просить модель
  віддати **все** підозріле як structured JSON (кожне зауваження несе дослівну
  `quote` з коду, не переказ); `gate` — механічний фільтр без мережі; `verify` —
  окремий adversarial-прохід, що виносить вердикт по кожному зауваженню, яке
  пройшло gate, звіряючи його з повним вмістом файлу; `render` — формує тіло
  рев'ю. Публікуються **лише** зауваження зі статусом `confirmed`.
- **Режими рев'ю (з 2026-07-30, #364).** Кожен PR має рівно одне маркер-рев'ю бота,
  і в його тілі живе **прихований блок стану** `<!-- ai-pr-review-state {…} -->`:
  версія, SHA голови, на якій рахувалося минуле рев'ю, відкриті зауваження
  (`file`/`quote`≤400 симв./рядки/`claim`/`why_it_breaks`/`severity`/`evidence`) і
  накопичені витрати PR. Стан і текст пише один і той самий PUT, тож розійтися вони
  не можуть. Перед рев'ю скрипт читає це тіло (той самий list-виклик, який потім
  використає upsert) і вибирає режим:
  - немає рев'ю / блок не парситься / формат іншої версії → **full** (як раніше);
  - збереженої голови немає в клоні → **full** + `::notice` з причиною;
  - збережена голова **дорівнює** HEAD (перезапуск workflow) → **republish**:
    попереднє тіло публікується байт-у-байт, **нуль** викликів OpenAI;
  - збережена голова **не є предком** HEAD (rebase/force-push) → **full** + `::notice`;
  - інакше → **incremental**: діф і повні тіла файлів беруться з `<stored>..HEAD`,
    тобто модель судить лише те, що змінив цей push. `changedLineRanges` для gate
    рахується з того самого інкрементального діфу. Скоуп звужено до файлів, які
    змінює **сам PR** (`files(<stored>..HEAD) ∩ files(origin/<base>...HEAD)`, #742):
    мердж бази в гілку (GitHub «Update branch») лишає збережену голову предком, тож
    `<stored>..HEAD` несе й усе, що набрала база; такі файли (як і файл, який автор
    повернув до стану бази) в скоуп не входять, їх кількість іде в `::notice`. Відома межа: файл, який змінюють і PR, і база,
    рев'юїться з діфом `<stored>..HEAD`, що містить і правки бази. Якщо push не
    зачепив жодного файлу в скоупі, find-прохід **пропускається** повністю.
  Будь-яка невпевненість розв'язується на користь **full** — це поведінка й ціна,
  які були до #364, тож найгірший наслідок хибного вибору — не зекономити.
- **Долі раніше опублікованих зауважень (`incremental.ts`).** Кожне зауваження зі
  стану переанкорюється в **поточному** вмісті файлу тим самим матчером, що й gate
  (`locateQuoteAll`, whitespace-normalised): цитата знайшлася → **carried** (рядки
  оновлюються, **0** викликів); файл зник/нечитний → **closed (obsolete)**; цитати
  немає, бо код правили → **re-adjudicate** (1 виклик на *файл*). Вердикт
  `refuted`/`out_of_scope` на переперевірці = **закрито, виправлено**; `confirmed` =
  лишається відкритим із поміткою «the fix did not close this». **Fail-семантика на
  переперевірці навмисно обернена**: помилка виклику **лишає** зауваження відкритим
  («unverified this run»), бо воно вже було опубліковане на доказах, — тоді як
  свіже зауваження з помилкою верифікації, навпаки, не публікується. Свіжі
  зауваження дедуплікуються проти carried за (файл + нормалізована цитата +
  нормалізований claim), тож інкрементальний прохід не друкує те саме двічі.
  **Відома межа (свідома ціна дешевого carry):** зауваження переоцінюється лише
  тоді, коли змінився **його власний** процитований код. Виправлення в **іншому**
  файлі лишає його відкритим (це видно на PR #365: правку зробили в `usage.ts`,
  а цитата жила в `ai-pr-review.ts`) — такі зауваження закриває або наступна
  правка тієї ділянки, або людина.
- **Verify батчиться по файлу.** Один виклик на **файл**, а не на зауваження: тіло
  файлу їде в промпті один раз, разом із усіма пронумерованими зауваженнями до
  нього, відповідь — масив `{index, verdict, evidence}`. Свіжі зауваження і
  переперевірки того самого файлу йдуть **одним** викликом (питання ідентичне,
  різна лише fail-семантика відповіді). Індекс поза діапазоном або відсутній
  вердикт = `error` **лише** для того зауваження; збій виклику = `error` для
  зауважень **того** файлу, ніколи не валить job.
- **Рев'ювер друкує власний рахунок.** `callStructured` повертає `usage` разом із
  контентом; `usage.ts` (чистий) накопичує `prompt`/`cached`/`completion`/
  `reasoning` токени по стадіях і переводить у долари через таблицю цін із **датою
  останньої перевірки** (перевірено 2026-09-22: `gpt-5.5` = $5 / $0.50 / $30,
  `gpt-5.6-sol` = $4 / $0.40 / $20, `gpt-5.6-terra` = $2 / $0.20 / $12,
  `gpt-5.6-luna` = $0.20 / $0.02 / $1.20 за 1M). Ціна `gpt-5.6-sol` —
  **промоційна, гарантована лише до 2026-11-21**, далі може вернутись до
  $5 / $30, тобто зрівнятися з `gpt-5.5`; коли це станеться, таблиця почне
  **занижувати** рахунок мовчки, тож перевірити її треба не пізніше тієї дати.
  Модель без перевіреної ціни друкує токени **без** доларів, а сума PR
  позначається `+` (нижня межа) — вигадана цифра гірша за визнану прогалину.
  Стадія **без викликів** коштує $0 за будь-якої моделі (інакше пропущений
  find-прохід на неоціненій моделі знеціновував би весь запуск), а виклик, що
  завершився, але повернув непридатний контент, **однаково рахується в usage** —
  недорахований рахунок такий самий обман, як вигадана ціна.
  Виведення йде і в `::notice` лога, і в футер рев'ю; сума по PR накопичується в
  блоці стану. Токени — істина, долари — похідне: якщо футер розійдеться з
  дашбордом, помилкова **таблиця**, не пайплайн.
- **Кумулятивне тіло рев'ю.** Секції «Open findings» (carried + свіжо підтверджені,
  сортування P0→P1→P2, далі порядок публікації) і «Closed by this push» (по рядку:
  claim + чому закрито). Футер: `N raised → M gated → K confirmed · C carried ·
  F closed` + рядок вартості + прихований блок стану. Обмеження: ≤20 відкритих
  зауважень і ≤60 000 символів тіла; ріжеться **з кінця порядку показу** (спершу
  closed, потім найменш серйозні відкриті), і тіло **прямо каже**, скільки
  зауважень приховано. Без кумулятивності інкрементальний прогін стирав би ще
  відкриті зауваження минулого.
- **Контекст:** `src/pr-review/context.ts` пакета detent шле моделі і діф, і повний HEAD-вміст
  змінених файлів (кожного, чий `readFile` не повернув `null` — див. виняток для
  тестових файлів нижче), у порядку спадання churn (додані+видалені рядки), поки не
  вичерпається бюджет `CONTEXT_BUDGET` (240 000 символів). Бюджет рахує **все
  зібране повідомлення** — заголовки секцій, огорожі коду, обидва попередження і
  роздільники, — а не лише тіла файлів; єдина підлога, нижче якої не опускаємось,
  це самі попередження (модель, якій не сказали, чого вона не бачить, вигадує
  твердження про це). Сам діф теж
  обмежений бюджетом: він може зайняти щонайбільше `DIFF_BUDGET_SHARE` (75 %)
  бюджету, решта лишається під тіла файлів; завеликий діф ріжеться по межі рядка
  і повідомлення **явно** каже, що діф урізано (мовчазне урізання гірше за
  жодне). Файли, що не влізли, явно перелічуються під «Files where you see only
  the diff» з інструкцією не робити тверджень про непоказаний код.

  Тіло тестового файлу не потрапляє у зібраний **find-контекст**: у нього йде лише діф,
  знахідки в тестовому файлі лишаються легальними, і сам файл потрапляє у список «Files
  where you see only the diff» (`prReview.bodyExclude` і `prReview.bodyInclude` у `detent.json`,
  застосовуються обома викликачами `buildReviewContext`: запуском у CI і
  `detent pr-review --replay`). Патерни суворо анкеровані (`**/*.test.ts`,
  `tests/**/*.ts`, `extension/tests/**/*.ts`, `deploy/release/test_*.py`, `deploy/release/release_testkit.py`,
  `scripts/ops/test_*.py`), щоб уникнути хибного збігу з нетестовими файлами.
  Функція `isBodyExcluded` містить **явний захист** для `scripts/ops/test_run.py`: це
  продакшн-супервізор тестів на хості, а не тест, і його тіло ніколи не виключається з контексту.
  Це не «тіло не шлеться ніколи» — `verify.ts` інлайнить повне тіло будь-якого файлу з зауваженням, що пережило
  гейт, тестові файли не виняток. Причина обмеження саме find-контексту — вимір
  2026-09-22: тіла тестів займали 41 % зібраного контексту, а що порядок спадання churn
  ставить тест поперед його ж сорсу, то при впертому бюджеті витіснявся саме
  **вихідний** код (на #670 — 31 файл у diff-only, на #669 контекст містив 168k символів
  тестів проти 2k сорсів; на #815 7 тестових файлів займали 52 980 символів). Ціна нульова:
  з 38 опублікованих зауважень живих рев'ю лише одне припадало на тестовий файл, і його цитата
  була на **доданому** рядку — що не випадковість, а наслідок гейта, який відкидає все
  `outside_changed_lines`, тож будь-яке публіковане зауваження анкерується на рядок, який діф
  і так несе. Виняток діє **лише**
  на збірку find-контексту: гейт і verify читають справжній файл, інакше кожне
  зауваження в тесті стало б `quote_not_found`.
- **Скоуп рев'ю (`prReview.include`, оновлено в #816, #526).** Охоплює TS (`src`, `tests`,
  `scripts`, `extension`), Python (`scripts`, `deploy`, `extension`), Shell (`scripts`, `deploy`),
  CJS (`deploy`), та UI HTML/CSS (`extension/src`, `src/api`). Файли `deploy/*.service`,
  `deploy/*.path`, конфіги, `site/` та `deploy/sudoers.d/*` залишаються поза межами рев'ю.
- **Чесність висновків та skip-коментарі (#816, #526).**
  - **PR без файлів у скоупі (0 reviewable):** замість мовчазного пропуску з оманливою зеленою
    галочкою публікується явний коментар рев'ювера. Якщо змінено код/конфіги поза скоупом
    (`unreviewed > 0`, напр. `deploy/*.service`), коментар чесно перелічує їх:
    `N changed file(s) not reviewed (outside reviewer scope)`. Якщо змінено лише документацію
    чи lock-файли, коментар зазначає, що змінено лише документацію чи ігноровані ресурси.
    Коментар не містить блоку `ai-pr-review-state`, тому наступний пуш із кодом бачить
    `state === null`, виконує full-рев'ю й редагує цей самий коментар.
  - **Змішані PR:** якщо в PR є як файли у скоупі, так і код поза скоупом (`unreviewed > 0`),
    підсумок рев'ю несе підпис `<sub>N changed file(s) outside reviewer scope.</sub>`.
    Підрахунок ведеться по `decision.prSpec` (за весь PR) і не включає свідомо
    ігноровану документацію (`docs/**`, `*.md`).
- **Механічний gate (`gate.ts`, чистий, без мережі).** Відкидає зауваження, якщо:
  файл поза скоупом (`prReview.include`/`prReview.ignore`, той самий
  `globToRegExp`, що й раніше); `quote` не знаходиться дослівно (whitespace-
  normalised) у HEAD-вмісті файлу (`quote_not_found`); **жодне** входження цитати
  не перетинається зі зміненими рядками діфу (`outside_changed_lines`, з
  урахуванням context-рядків хунка — цитата шукається у **всіх** позиціях, бо той
  самий фрагмент може траплятися і поза дифом); або воно дублює вже прийняте
  зауваження за файлом+нормалізованою цитатою+нормалізованим `claim`
  (`duplicate` — різні баги на одному рядку не зливаються). Gate також
  **виправляє** заявлений моделлю номер рядка на реальну позицію збігу (і початок,
  і кінець беруться з матчера, не з форматування цитати); якщо ту саму цитату
  видно в **кількох** змінених місцях, вибирається найближче до заявленого
  моделлю рядка (номер рядка не годиться як пошук, але годиться як тайбрейкер;
  без придатного номера лишається перше входження) — це його найнадійніший внесок
  (див. нижче про виміряну слабкість `quote_not_found`).
- **Лічильники.** Кожне рев'ю несе футер `N raised → M gated → K confirmed ·
  C carried · F closed` (форму задає «Кумулятивне тіло рев'ю» вище); якщо жодне
  зауваження не лишилося відкритим — явний текст
  «**No verified findings.**». Відкинуті (`gate`) і знявлені (`verify`) зауваження
  йдуть у `::notice::` логу workflow, не в PR.
- **Моделі:** `AI_REVIEW_MODEL` (find) дефолтиться на **`gpt-5.6-sol`**,
  `AI_REVIEW_VERIFY_MODEL` (verify) — на **`gpt-5.5`**. Обидва вибрані виміром
  replay, ніколи вподобанням; протокол і всі числа —
  `docs/ai-review-model-evaluation.md`. Базово (2026-07-28) `gpt-5.5`-find дав
  0 фабрикацій на precision-сеті проти 5 із 10 у `gpt-5.4-mini`. Заміна find на
  `gpt-5.6-sol` (2026-09-22) — **строге покращення**, тому ставки на якість не
  несе: дешевша і по входу ($4 проти $5 за 1M), і по виходу ($20 проти $30), а
  на пробі покриття дає 5 із 5 відомих дефектів плюс кілька понад, 8 і 6
  підтверджених за прогін проти 5/5/3 у `gpt-5.5`. Дешевші рівні зміряні й
  відхилені: `gpt-5.6-terra` бере 3–4 з 5, `gpt-5.6-luna` — лише 2 і **жодного
  разу** за три прогони не піднімає гард нового issue. Verify лишається на
  `gpt-5.5`: це адверсарний суддя, його промпти малі, а частка в рахунку ≈18% —
  грошей у переносі немає, precision втратити є що.
- **Форма запиту (`openai.ts`):** `max_completion_tokens` замість `max_tokens`
  (сучасні OpenAI-моделі відхиляють `max_tokens` як 400) і без `temperature`
  (`gpt-5.5` відхиляє `temperature: 0`); детермінізм іде від JSON-схеми та
  verify-проходу, не від sampling-параметрів.
- **Fail-семантика:** скрипт сам володіє exit-кодом. Червоно (exit 1): відсутні
  секрети/конфіг, збій find-проходу чи помилка постингу в GitHub. Збій
  **верифікації окремого** зауваження знімає лише його (`verdict: 'error'`) і
  ніколи не валить job. Зелено (exit 0): рев'ю опубліковано (зокрема «немає
  зауважень») або в діфі немає файлів у скоупі (skip із `::notice::`). Якщо
  review-run падає після читання конфігу, скрипт перед виходом best-effort
  створює окремий PR-коментар з маркером `<!-- ai-pr-review-failure -->`, SHA й
  причиною збою або оновлює наявний marker-коментар; незмінний повторний збій
  не створює дублікат. Пошук marker-коментаря проходить усі сторінки, але збій
  lookup не скасовує прямої спроби створення. Загальний 10-секундний бюджет
  fallback розділено на 2 секунди для lookup і зарезервовані 8 секунд для
  create/update; невдала публікація коментаря не маскує первинну помилку.
- **Offline replay:** `npm run ai-review-replay -- <pr> [--base <sha>] [--head <sha>]` ганяє
  весь пайплайн (з `--base` — саме той інкрементальний зріз, який побачив би CI на
  відповідному push, інакше — перше рев'ю від merge-base)
  проти вже існуючого PR (діф + HEAD-вміст через `git show`) без постингу — той
  самий інструмент, яким виміряно вибір моделей вище. Дефолти моделей —
  **ті самі значення** (`PROVIDERS` з
  `src/pr-review/providers.ts` пакета detent), інакше replay міряв би конфігурацію, якої CI не запускає.
  Якщо head-коміта PR немає локально, replay сам робить
  `git fetch origin pull/<pr>/head` (і каже про це), замість падати на
  відсутньому об'єкті. `--head <sha>` перекриває, який коміт вважати HEAD PR-а —
  для recall-проби: заміряти конфігурацію проти голови, яку бачив живий рев'ю
  (з її блоку стану `<!-- ai-pr-review-state {"head":…} -->`), а не проти
  змердженої голови, де знахідки живого рев'ю вже пофікшені й тому будь-яка
  конфігурація виглядає чистою.
- **Розмічений корпус для `verify`:** `npm run verify-corpus -- --model <m>
  [--draws N] [--only <id-prefix>]` ганяє кандидата на модель-суддю проти
  розміченого корпусу тверджень із перевіреним людиною вердиктом — не проти
  іншого судді, бо згода двох суддів міряє схожість, а не правильність. Корпус
  лежить у `scripts/ai-review/verify-corpus.json` поруч зі своєю прогонялкою;
  кожен запис несе `sha`/`file`/`matchedLine`-`matchedEndLine`/`quote` і
  `expected`-вердикт з обґрунтуванням `why_expected`, звіреним із деревом.
  Постить нічого, гроші витрачає лише з переданою моделлю. Прапорець
  `--check` не робить жодного виклику й моделі не бере: він звіряє кожен
  запис корпусу проти пінованого дерева (чи резолвиться `sha`, чи цитата
  збігається з тілом побайтово від `matchedLine`, чи довжина спану відповідає
  довжині цитати), щоб відредагований рядок чи перебита цитата не підмінили
  істину мовчки. Дизайн: `docs/superpowers/specs/2026-09/2026-09-23-verify-corpus-and-runner-design.md`.

**Виміряний стан (чесно, не для оптимізму).** Precision зросла з 6% (1 реальне
зауваження з 18 на старому рев'ювері) до 50–67% на новому; частка фабрикацій
впала з 13-з-18 до ~1-з-47. Але **recall проти чотирьох відомих проґавлених
багів — 0 з 4** (в обох виміряних конфігураціях), і verify-прохід на вимірі
майже нічого не відхиляє (0 з 38 у base-конфігурації) — він кандидат на
видалення, якщо продакшн-лічильники `raised → gated → verified` підтвердять це
на реальному потоці PR. Це означає: рев'ювер довів, що **перестав брехати**, а
не що він ловить те, що проходить повз нас зараз.
Вартість (виміряно на прогонах #359–#363, 2026-07-30): **~$0.23 за запуск
workflow, ~$0.63 за PR**; кожен PR рев'ювався 2–3 рази повністю, verify відхиляв
8 із 29 (28%) — усі `out_of_scope`, **жодного** `refuted`, тобто це фільтр
design-шуму, а не фабрикацій. #364 (інкрементальний ре-рев'ю + батчений verify +
самозвітність) цілить у ~$0.30 за PR. **Важливо:** початкова гіпотеза «платимо
переважно за output» **не підтвердилась** — при $5/1M input виміряні ~390k
вхідних токенів дають ~$1.95 із $2.52, тобто домінує **input**, і найбільший
важіль — саме скорочення контексту через інкрементальність. Це ще одна причина,
чому інструментація йде **перед** ставками на якість.

**Відомі хибні спрацювання рев'ювера (контекст, якого діф не дає).** Рев'ювер
тепер отримує **весь діф одним промптом** (а не по файлу), тож бачить тест-файли
поряд із кодом — але все одно не знає рантайму/інваріантів проєкту. Це — навмисні
конвенції, НЕ зауваження до виправлення. **Більшість із них явно закодовані в
`AGENTS.md`** (§2 busy-baseline, §3.1 carve-out для in-memory working sets +
test-БД, §3.2 «no `await` ⇒ no race», §3.3 визначення «external I/O», §4
анти-фокус для test-БД і generated/lock-файлів), щоб рев'ювер узагалі їх не
піднімав:
- **`better-sqlite3` синхронний.** Джоби (`backfill-normalized-brewery`,
  `dedupeBreweryAliases`, `cleanupPollutedOntap`) — синхронні й викликаються
  синхронно в `main()`. Немає `await` → немає «race через await». Зауваження
  «ensure no async / race conditions» до цих джоб — неактуальне.
- **Тести відкривають `openDb(':memory:')` per-test** (через `fresh()`). Це
  навмисна **ізоляція**, а не «неправильне керування з'єднанням» — спільний
  файл/з'єднання дав би крос-тест-зв'язність. In-memory БД знищується з процесом
  тесту; саме так роблять усі job-тести в репо.
- **`breweryAliases` повертає `string[]`, не `Set`.** `breweryAliasesMatch(a:
  string[], b: string[])` ітерує аліаси й порівнює токен-списки (token-prefix);
  передавання `Set` зламає типізацію. «Change to `new Set(...)`» — некоректне.
- **SQLite busy-handling — багатошарове, не «скрізь обгортати».** Базовий рівень:
  `openDb` явно ставить `busy_timeout = 5000` (PRAGMA) → будь-який заблокований
  запис синхронно ретраїться до 5 с на рівні SQLite, покриваючи **всіх** писачів
  (startup-джоби, крони). (`better-sqlite3` має такий самий неявний дефолт, але ми
  закріплюємо явно — щоб майбутній апгрейд бібліотеки не зняв гарантію.) Другий
  рівень — `withBusyRetry` (експоненційний бекоф)
  **лише** для довгого `import`, який пише поки бот живий і може вичерпати 5-с
  вікно під checkpoint-контеншеном litestream. Startup/cron one-shots навмисно
  покладаються на базовий рівень: prod-логи показують **0** `SQLITE_BUSY` поза
  `import`. Тож «обгорнути backfill у `withBusyRetry`» — надлишково.
- **In-memory working sets — навмисні.** `loadCatalog`, `fast-fuzzy` `Searcher`,
  `triedBeerIds`, `latestRatingsByBeer` матеріалізують повний каталог / історію
  користувача в масив — це потрібно для матчингу (fast-fuzzy не їсть ітератор) і
  обмежено розміром каталогу/юзера. «Unbounded memory / use `.iterate()`» до них —
  неактуальне; правило стосується import/scrape-шляхів, де batched-шлях вже є.
- **«External I/O timeout» лише для outbound-мережі.** Вимога
  `AbortController`/таймауту стосується `fetch` до ontap/Untappd/OSRM/Nominatim.
  Внутрішні `await` (Hono `await next()`, синхронні better-sqlite3 виклики,
  `ctx.reply`) — НЕ external I/O; «add a timeout to `next()`» — некоректне.
- **Кожен модуль логіки має колоковані `*.test.ts`.** Оскільки рев'ювер тепер
  бачить увесь діф, «немає тестів для X» виникає рідше; якщо тест-файл присутній у
  діфі — таке зауваження некоректне.

### 5.11 Щоденний тріаж orphans (LLM-агент)

- Раз на день (варшавське вікно 06:00–09:00, UTC-тік + `job_state` ідемпотентність,
  як у daily-status) джоба `orphan-triage` бере **50 найновіших** рядків
  `enrich_failures` з `review_class IS NULL AND outcome='not_found'`
  (`blocked` — проблема проксі, не матчингу) і віддає їх LLM разом із відкритими
  GitHub-issues з міткою `orphan-triage`.
- LLM класифікує кожен orphan деревом рішень §3.7 (`not_a_beer` / `parser_bug` /
  `unidentifiable` / `not_on_untappd` / `matcher_bug`) і кластеризує actionable-класи
  (`parser_bug` / `matcher_bug` / `not_a_beer`) у патерни: коментар до наявної issue
  або нова issue (**≤3 нових за запуск**; мітки примусово `orphan-triage` +
  `parser-bug`/`matcher-bug`/`not-a-beer`).
- Межа parser/matcher: якщо brewery+name на сторінці крамниці по суті правильні,
  але матч не стався (alias-геп, розбіжність назв, шум у запиті — дужкові adjunct-
  списки, ABV/spec-рядки, collab-дужки, випалі/зайві токени) — це `matcher_bug`;
  якщо сам рядок є хибними даними нашого адаптера — `parser_bug`. Зіпсований лістинг
  самої крамниці (типоси в її даних) адаптер прочитав вірно → `matcher_bug` (якщо
  fuzzy-кандидат міг би врятувати) або `unidentifiable`, але не `parser_bug`.
- **Докази перед вердиктом.** Для кожного orphan з `candidates_count = 0` джоба спершу
  виконує два детерміновані пошуки — лише броварня і лише назва — і кладе їхні топ-3 у
  пейлоад (`probe_brewery` / `probe_name`). Рядки з кандидатами проб не отримують: доказ
  у них уже є. Зведення кандидатів містить `(bid, abv%, стиль)`, а сам orphan — власні
  `abv`/`style`, щоб модель порівнювала ABV замість здогаду. Бюджет спільний з
  верифікацією: `TRIAGE_PROBE_LIMIT` (дефолт 120) пошуків на запуск; вичерпання ліміту,
  збій пошуку, відкритий breaker чи відсутній `search` лише прибирають докази, але не
  валять запуск.
- **Причина публікується лише перевіреною.** Вердикт, що прив'язує orphan до issue,
  зобов'язаний нести `proposed_query` + `expected_target` («<броварня> — <назва>»); джоба
  перевиконує цей запит і публікує причину в GitHub, тільки якщо очікувана ціль
  повернулась. Інакше прив'язка знімається, нотатка отримує префікс `unverified:`, а сам
  клас **усе одно записується** (actionable-вердикт без посилання planTriageActions
  трактує як «тихий», а не `skipped` — інакше та сама недоведена гіпотеза генерувалася б
  щодня). Кількість таких рахується там, де вирішується (`causeStripped`), і
  потрапляє в рядок тріажу розділу «Події» звіту як `N неперевірених` — один із трьох непересічних
  «тихих» механізмів для actionable-класу без issue, поряд із `N без цілі`
  (модель не назвала ні issue, ні ключ — `noTarget`) і `N без доказу відсутності`
  (`not_on_untappd` без проби — `guardHits.unprobed_absence`); `not_a_beer` має
  власну окрему частину (`N not_a_beer`) і в жоден із трьох не входить, щоб не
  лічитися двічі (#432). Підстава: рев'ю 2026-07-28 — з ~16 причинних гіпотез
  підтвердились 4, а дві реалізовані погіршили б матчинг (#340, #303).
- **Translation guard:** польська/чеська/українська назва з `candidates_count=0` сама
  по собі НЕ є доказом потреби перекладу — Untappd здебільшого тримає оригінальне
  написання (`Jasne`, `Niepasteryzowane`, `BezalkØ Pan IPAni`), тож «перекласти
  англійською» так само занулює запит. Діагноз «переклад» дозволений лише коли це
  доводять самі кандидати (англомовний кандидат тієї ж броварні, решта токенів
  збігається); інакше — патерн шуму в запиті або `not_on_untappd`. Підстава: рев'ю
  #340 від 2026-07-28 (усі 4 автотріажні приклади були хибно класифіковані).
- **Scope — структуроване поле, не текст (#408).** Кожна нова issue зобов'язана нести
  `scope` у тул-схемі: `beer_ids` (когорта, задля якої її заводять) та/або `where` —
  список термів `{col, op, value}`, з'єднаних `AND`. Дозволені колонки:
  `candidates_count`, `fail_count` (`= != < <= > >=`); `source_url`, `brewery`, `name`
  (`empty`, `non_empty`, `contains`); `abv`, `style` (`is_null`, `is_not_null`);
  `review_class` (`=`). Джоба **сама рендерить** це у блок ```` ```triage-scope ```` в тілі
  issue і наступного дня парсить **власний рендер**, а не прозу моделі; поруч
  рендериться людський рядок `Scope:`. Приклади — «з сьогоднішнього батчу», глобальний
  count НЕ вказується (агент бачить лише поточну вибірку 50 orphans).
- **Scope — необхідна умова, а не визначення.** Він відповідає лише на питання «чи
  рядок доказово *суперечить* issue?» і ніколи не стверджує належність: більшість
  реальних патернів (типоси крамниці, пакувальні токени) предикатом над колонками не
  виражається взагалі.
- **Модель бачить той самий scope, що й гейт (#509).** Тіло issue обрізається до
  `ISSUE_BODY_CAP` (2000 символів) ДО того, як потрапити в промпт, а scope-блок
  рендериться в КІНЕЦЬ тіла — тож великі issue (найбільші власники рядків) обрізали
  власний scope ще до того, як його побачила модель, і відповідали на «чи рядок сюди
  належить» узагалі не бачачи умови. Тепер розпарсений scope кожної відкритої issue
  обчислюється **один раз**, перед викликом LLM, а не після нього, і саме цей
  розпарсений scope рендериться явним рядком `Scope: ...` ПЕРЕД урізаним тілом (фенс
  `triage-scope`, якщо він випадково лишився в тілі, вирізається, щоб лишився рівно
  один запис) — модель і гейт тепер читають структурно той самий предикат.
  `ISSUE_BODY_CAP` не змінюється: після цього він більше нічого змістовного не ріже.
- **Ціль, яка не може прийняти жоден рядок ПОТОЧНОГО БАТЧУ, моделі не пропонується
  (#509, уточнено після рев'ю).** Issue без scope-блоку відмовляє КОЖНОМУ рядку за
  побудовою. Issue з когортою без `where` — інакше: `rowSatisfiesScope` приймає рядок
  за належністю до когорти (`beer_ids.includes`) РАНІШЕ, ніж узагалі гляне на `where`,
  тож когорта-без-`where` відмовляє не «кожному рядку», а лише тим рядкам поточного
  батчу, яких нема в її когорті. `isRoutableTarget` тепер враховує це: ціль
  пропонується моделі, коли `where` непорожній (незалежно від батчу) АБО когорта
  перетинається з `beer_ids` поточного батчу. Виміряно на 26 архівних ранах: на 4 з
  них (#322 з рядком 34642 двічі, #320 з 31816, #320 з 30667) когорта issue без
  `where` перетиналася з батчем того дня — приблизно раз на тиждень, не патологічно,
  але це була розбіжність фільтра й гейта, яку попередня версія фільтра (лише
  `where.length > 0`) ховала від моделі попри те, що гейт прийняв би такий маршрут.
  Фільтр стосується лише промпту: `planTriageActions` і звірка
  мітки `saturated` (`reconcileSaturatedLabels`) і далі отримують ПОВНИЙ список
  відкритих issues без фільтра — гейт мусить лишатися здатним відмовити номер, який
  модель вигадала (а не лише той, що моделі не пропонувався), а звірка `saturated`
  мусить уміти зняти мітку з issue, якої вже немає серед запропонованих моделі цілей.
  Відхилений варіант — фільтрувати той самий список і для гейта: тоді гейт не міг би
  відрізнити «модель обрала легальну, але суперечливу ціль» від «модель вигадала
  номер», а звірка `saturated` втратила б саме ті issues, з яких мітку якраз і треба
  зняти.
- **Три детерміновані гейти вердикту** в `planTriageActions` (чиста функція, без
  LLM); кожен веде лічильник `guardHits`, який публікується в лозі `orphan-triage
  finished` (`outcome.guardHits`) на **кожному** запуску, а не лише коли трапляється
  нестача покриття — `verdict shortfall` лишає собі власний сенс і несе тільки
  `{ covered, batch }` (#432: `covered` рахується ДО того, як гейти відпрацюють, тож
  відхилений рядок і так лічився покритим — гейти могли спрацьовувати мовчки скільки
  завгодно разів). Окремий `warn` («guard anomaly») спрацьовує лише коли ненульові
  `illegal_scope` або `scope_violation` — саме вони означають, що потрібна людина;
  `unprobed_absence` (рутинний за побудовою, #357) його не піднімає:
  1. `where` лише з `review_class` **нелегальний** — це оголошує scope'ом цілий клас, і
     саме ця форма перетворила #347 на смітник (36 рядків / 7 механізмів / 0 фіксів за
     19 днів). Пропозиція відкидається **до** дедупу й ліміту, щоб не з'їдати слот.
  2. Вердикт приліплюється до відкритої issue, лише якщо рядок задовольняє її scope.
     Issue без блоку `triage-scope` — **безскоупна** і не приймає нічого. Перемаршрутизації
     НЕ робимо: вибір іншої issue — це рівно та сама схожість заголовків, що й породила
     купу. **Відмова не викидає класифікацію (#509) — крім `not_a_beer`.** Раніше
     відмовлений вердикт ставав `skipped` — рядок лишався нетріаженим і повертався в
     завтрашній батч, де модель робила той самий вибір і отримувала ту саму відмову (на
     проді — 9 днів поспіль той самий рядок на ту саму issue). Для `matcher_bug`/`parser_bug`
     клас тепер **зберігається**, ціль (`issue_number` / `new_issue_key`) знімається, а
     `review_note` стає `off-scope <ціль>: <причина> | <оригінальна нотатка моделі>` (перший
     term, якому рядок суперечить, напр. `candidates_count = 0`; якщо в issue взагалі немає
     блоку scope — літерально `no scope block`, а не «outside the cohort», бо рядок не
     провалив належність до когорти — в issue просто нема scope). `<ціль>` і `<причина>` —
     обидва модельні за походженням без обмеження символів на вході (`new_issue_key`;
     значення `contains`-терма, яке потрапляє в `<причина>` через `describeTerm`) — перед
     склеюванням проходять три кроки, у цьому порядку: (1) будь-яка послідовність
     пробільних символів (переноси рядка, таби, кілька пробілів підряд, а також
     провідні/кінцеві пробіли) стягується в один пробіл і обрізається по краях (`.trim()`)
     — так порожні пробіли не роблять з двох однакових по суті цілей два різні заголовки
     групи в інбоксі; (2) `: ` у цілі й `|` в обох замінюються (на `; ` і `/`
     відповідно), щоб `groupOwnerless` міг розпарсити ціль і причину однозначно, а не
     вгадувати межу регексом; (3) кожне поле окремо обрізається власним лімітом символів
     — ціль до 60 (`MAX_TARGET_CHARS`), причина до 200 (`MAX_REASON_CHARS`) — **до**
     склеювання рядка. Це навмисно окремо від фінального `.slice(0, 500)`: одне лише
     обрізання всього рядка різало б там, де випадково впаде 500-та позиція — для
     достатньо довгої цілі чи причини це середина `": "` або `" | "`, і `groupOwnerless`
     або гублячи ціль, або дописуючи в причину зайвий символ `|`. Обмежуючи ціль і
     причину заздалегідь, структурна частина (`off-scope <ціль>: <причина>`) разом з
     повним роздільником `" | "` завжди складається цілою (60 + 200 + роздільники — це
     менше третини бюджету в 500), тож `.slice(0, 500)` може обрізати вже лише
     оригінальну репліку моделі, що йде третьою. Якщо причина сама по собі досить довга,
     щоб забрати весь бюджет, результат — нотатка без хвоста (`<оригінальна нотатка
     моделі>` відсутня повністю), а не нотатка з половиною роздільника: втратити хвіст
     дешевше, ніж зіпсувати причину, яку людина читає як факт про рядок. Оригінальна
     репліка моделі («shop brand in brewery field» тощо) навмисно
     **не** викидається: для рядка, чия єдина мета після відмови — чекати людину, це єдина
     заява про те, чим дефект насправді є. Рахується окремо від `guardHits.scope_violation`
     (той лічить спрацювання гейта, безумовно, для будь-якого класу) як `quietOffScope`
     (`planTriageActions`) → `outcome.offScope`, і публікується в рядку тріажу розділу «Події» звіту як
     `N без власника (поза scope)`. `not_a_beer`, натомість, узагалі **не** записується
     цим шляхом: гейт лишає `guardHits.scope_violation` інкрементованим (спрацювання
     зафіксоване), але верджикт стає `skipped` замість `quiet` — тобто рядок повертається
     в завтрашній батч так само, як до #509. Причина асиметрії: `not_a_beer` — єдиний клас,
     чий запис **незворотний** (`orphanNotOnTapPredicate` виключає його з обох
     enrich-пулів безумовно, а `listOwnerlessRows` покриває лише `matcher_bug`/`parser_bug`,
     тож тихий запис без issue лишив би рядок поза конвеєром назавжди, без сліду навіть в
     інбоксі). Виміряно реплеєм усіх 28 архівних прогонів: 0 із 62 вердиктів `not_a_beer`
     колись узагалі назвали issue (`matcher_bug` — 302 з 369, `parser_bug` — 15 з 98), тож
     ціна цього винятку — щонайбільше один зайвий LLM-вердикт у день, якого ще жодного разу
     не було.
  3. `not_on_untappd` приймається, лише якщо проба **бігала й повернула порожньо**
     (`''` ≠ `undefined`). Інакше — деградація до `matcher_bug` без посилання: рядок
     лишається в пулі збагачення (обидва пули, on-tap і relay, виключають тільки
     `not_a_beer`/`retired_at` — див. «Два пули кандидатів, один бюджет (#368)»).
     Підстава — #377: із 14 слабко доведених вердиктів 7 хибні,
     а когорта «проба не бігала» хибна 3 з 3. Наслідок: `collectTriageProbes` за
     побудовою пропускає рядки з `candidates_count > 0`, тож усі такі `not_on_untappd`
     деградують — це навмисно (див. #357).
- **Триаж-інбокс (#509).** Рядки, чию ціль відмовив scope-гейт вище, не зникають з
  поля зору попри те, що `issue_number` лишається `NULL`: одна стояча GitHub-issue
  з міткою `triage-inbox` перезаписується **цілком** щодня — тіло генерується з
  поточного стану БД, а не накопичується день у день. Рядки в ній згруповані за
  машинно-читаною причиною відмови: за відмовленою ціллю (номером issue чи ключем
  пропонованої нової — `off-scope <ціль>: <причина>`), за «проба не бігала»
  (`no absence evidence:`) або за «причину не підтвердив повторний запит»
  (`unverified:` — це префікс гейта верифікації #358, а не модель; рядки з ним теж
  є власним щоденним виводом цього пайплайна, а не «вільною прозою» з решти). Нотатка, чий
  префікс жодна з цих груп не впізнає, іде в окрему групу «unrecognised», а не
  мовчки в «проба не бігала» — інакше причина відмови в звіті стала б простою
  брехнею. Обмежено 10 групами й 15 рядками на групу; що не влізло — не мовчить, а
  показується як лічильник (і на рівні рядків у групі — «ще N», і на рівні самих
  груп — окремий рядок з кількістю невідображених груп і рядків у них), і заголовок
  рахує **всі** групи, а не лише показані — інакше 11-та й далі групи виглядали б
  вільною прозою моделі, хоча вони так само машинно згруповані й дієві. У заголовку —
  загальна кількість рядків **класів `matcher_bug`/`parser_bug` без issue** за весь
  час, не лише за сьогодні (`unidentifiable`/`not_on_untappd` — тихі класи, вони за
  задумом ніколи не несуть issue, тож у це число не входять). Issue з міткою
  `triage-inbox` **ніколи** не несе мітку `orphan-triage`:
  вона звіт, а не ціль — якби модель бачила її серед відкритих issue з міткою
  `orphan-triage`, рядки могли б замаршрутизуватися в неї так само, як у будь-яку
  іншу, і повторити рівно те, заради усунення чого існує #509. Публікація —
  best-effort і йде **після** всіх записів у БД та GitHub, які запуск уже
  зобов'язаний зробити: збій тут не коштує жодного здобутого вердикту, лише
  лишає вчорашнє тіло інбоксу ще на день. Людина закриває issue, коли розгребла
  список, — це означає «ґрунт», а не «вирішено назавжди»: наступний запуск, не
  побачивши жодної відкритої issue з міткою `triage-inbox`, заводить свіжу. Коли
  ownerless-рядків узагалі немає **і** відкритого інбоксу теж немає — не заводиться
  нічого: інакше щоранку заводилася б порожня issue назавжди, що суперечить самій
  ідеї «закриття = ґрунт». Якщо відкритий інбокс уже існує, він усе одно
  переписується — навіть до порожнього стану, — бо тіло має відображати ПОТОЧНИЙ
  стан БД, а не лишатися застарілим «N рядків» після того, як купу вже розгребли.
- **Насичення — стан, не гейт (#431).** Issue, що набрала `SATURATION_ALERT_ROWS` (12)
  рядків **після свого створення**, отримує мітку `saturated` і потрапляє в причину «Насичені: …» підсистеми «Сироти» щоденного звіту. Вона **не перестає приймати рядки**: гейт, який робив
  саме це, відхиляв правильний, у-scope вердикт за фактом про issue, а не про рядок, і
  рядок повертався назавтра з тим самим вердиктом — 23 із 50 на прогоні 2026-08-19.
  Рахуються саме післястворені рядки: #405 народилася з 15 перелічених, тож підрахунок
  за весь час відкидав би саме ту вузьку форму, заради якої все й робиться.
  Рахунок — це рядки, що **фактично долучились** (GitHub-коментар пройшов і запис у БД
  зроблено), а не заплановані планувальником: якщо `commentOnIssue` впав, ці рядки в
  лічильник не входять, тож невдалий коментар не робить issue насиченим ані в мітці, ані
  в причині «Насичені» звіту (#431).
  Мітка звіряється (додати/зняти, ніколи не `PUT` усього набору) **після** всіх
  коментарів і записів у БД, по одному issue в своєму `try` — але лише на прогоні, що
  доходить до цієї фази запису. Прогін із порожнім батчем (`orphans.length === 0`) чи
  нульовими вердиктами (`covered === 0`) завершується раніше й мітки не чіпає: вона
  просто лишається такою, якою її залишив останній прогін, що таки дійшов до звірки —
  це коректно й нешкідливо, але це не «щопрогону».
- **Модель бачить усі придатні issue** (дизайн: `docs/superpowers/specs/2026-12/2026-12-26-triage-severity-routing-design.md`): список відкритих гортається до кінця (понад 10 сторінок — помилка, а не
  обрізаний список), і в промпт входить кожне issue, до якого рядок партії можна прив'язати, зі скоупом і текстом до
  2 000 символів. Блок понад 80 000 символів втрачає тексти (не заголовки й не скоупи) issue, скоуп яких пасує
  найменшій кількості рядків партії, за рівності — старіших; самі заголовки понад межу — помилка тріажу.
- **Severity сирітського issue рахує бот.** Нове issue дістає `Severity-3`, якщо серед його рядків є живе пиво (на
  крані за знімками до 3 діб або рядок крамниці, якого збагачення торкалося за 14 днів), інакше `Severity-4`, і завжди
  `effort/M`. Далі джоба `orphanSeverity` раз на варшавську добу — щойно тріаж закрив день або з 8:50 — рухає мітку між
  цими двома за рядками, що ще чекають лінка (не списані, без чинного рішення #695, не злінковані). `Severity-1`/`2` та
  issue без рядків не чіпає. Мітку, поставлену з акаунта власника після запуску оновлення, не чіпає теж: свої бот
  упізнає за номером події GitHub (`job_state.orphan_severity`), а нечитабельна пам'ять зупиняє оновлення з 🟡. Правила
  для людини: `docs/issue-severity.md`.
- **LLM лише пропонує** — скрипт валідує (клас із CHECK-списку, номер issue з
  відкритого списку, beer_id лише з поточної вибірки, дублікати відкидаються) і
  виконує. Порядок на orphan: спочатку GitHub, потім запис
  `review_class`/`review_note` у БД; збій GitHub лишає orphan нетріаженим на завтра.
- Класи `not_on_untappd`/`unidentifiable` — тихі: лише запис у БД, без GitHub. Людське
  рішення відбувається на рівні GitHub-issues, не сирих помилок.
- **Порожні/неповні вердикти:** якщо LLM повертає **порожній** список вердиктів на
  непорожній батч — один негайний повтор `analyze`; якщо і він порожній (жоден
  orphan з батчу не покритий) — запуск завершується `error` у digest
  («Тріаж: помилка (LLM повернув 0 вердиктів …)»), orphans лишаються нетріаженими
  на завтра. Часткова нестача (покрито менше, ніж у батчі) — лише `warn`-лог, батч
  обробляється штатно.
- **Тимчасові збої не з'їдають день (#316):** помилка аналізу класифікується як
  transient (HTTP 5xx/429/408 або мережевий збій — від LLM-провайдера чи GitHub)
  або permanent (усе інше: невалідна схема відповіді, `max_tokens`, 0 вердиктів
  після повтору, невідомі помилки). Transient **не** виставляє
  `orphan_triage_last_run`, тож наступний 15-хвилинний тік у тому ж вікні
  `[06:00, 09:00)` повторює запуск; максимум **3 спроби на варшавський день**
  (лічильник `job_state.orphan_triage_attempts` = `<дата>:<n>`, який
  інвалідується зміною дати). Кожна спроба одразу пише рядок результату з
  сьогоднішньою датою, тож навіть день, який уперся в межу вікна з невичерпаними
  спробами, видно в рядку тріажу розділу «Події»; невичерпані спроби на завтра не переносяться.
  Permanent-помилка закриває день на першій же спробі. Вартість повтору
  ненульова (повний бюджет проб + LLM-виклик), тому невідома помилка свідомо
  вважається permanent.
- Провайдер/модель конфігуруються: `TRIAGE_LLM_PROVIDER` (`anthropic`|`openai`),
  `TRIAGE_LLM_MODEL` (дефолт `claude-opus-4-8`), ключі `ANTHROPIC_API_KEY` /
  `OPENAI_API_KEY`, `GITHUB_TOKEN` + `GITHUB_REPO`. Відсутній ключ = джоба
  вимкнена (не падає), що видно в digest. Опційний `TRIAGE_LOG_DIR` вмикає архів
  сирого LLM-I/O кожного запуску (`${TRIAGE_LOG_DIR}/<дата>.json`, ротація 30
  файлів, best-effort); не заданий ⇒ архів вимкнено.
- Результат запуску — рядок у daily-status digest (через `job_state`,
  ключ `orphan_triage_last_result`): «Тріаж: 7 нових → 2 до #228, 1 нова #232,
  3 not_on_untappd, 1 пропущено», або «помилка (…)» / «вимкнено (…)».
  Для транзієнтних збоїв — «тимчасова помилка (…), спроба 1/3» доки спроби
  лишились, і «помилка (…, 3 спроби)» після їх вичерпання.
- Мітки `orphan-triage`, `parser-bug`, `matcher-bug` мають існувати в репо
  (джоба їх не створює).

---

### 5.12 Рев'ю PR від Dependabot (хмарний агент)

- Хмарна рутина (середовище `wbb-deps`, без секретів data-agent; пн і ср) виконує
  `docs/agent/deps-reviewer.md`: у кожен відкритий PR від Dependabot пише **один** коментар-рев'ю
  (що змінилося за чейнджлогами, стан CI з SHA, чого CI не доводить) і переписує його, коли змінилася
  голова PR або висновок будь-якої перевірки.
- Для мажорного оновлення root npm, що ламає збірку, агент один раз на PR пробує виправлення в
  окремому PR `claude/deps-<n>`; `extension/`, docker і GitHub Actions — лише коментар. Збій
  інфраструктури спробою не рахується.
- Мердж і оновлення гілок робить лише людина; агент не мерджить, не вмикає автомерж і закриває лише
  власні PR, чиє джерело Dependabot закрито. Автомерж із #435 (виправлення вразливостей) не змінюється.
- Дизайн: `docs/superpowers/specs/2026-12/2026-12-14-dependabot-reviewer-design.md`.

## 6. Browser Extension Client (`extension/`)

> Read-only MV3 розширення (monorepo-lite): Vite + Vanilla-TS + `@crxjs/vite-plugin`,
> тести — Vitest. Накладає особистий drunk-статус + рейтинг на сітки крафт-магазинів,
> споживаючи `POST /match` (§4). Дизайн: `docs/superpowers/specs/2026-06-07-browser-extension-client-design.md`.

- **Per-site адаптери** (`src/sites/`): кожен має стабільний `id` (= ім'я
  фікстури `tests/fixtures/<id>.html`). `beerrepublic` (Shopify SSR —
  `.product-item`/`__vendor`/`__title`, повна навігація `?page=N`), `onemorebeer`
  (Nuxt **SPA** — тайл `.one-product-list-view__tile`, brewery
  `[data-information-type="brand-name"]`, назва `a.product__title`; `°` у тайтлі це
  Плато, не ABV → `abv` опускається; має `waitForGrid`), `beerfreak` (Horoshop SSR —
  `.catalogCard`, brewery/name з embedded `products` metadata, домен
  `beerfreak.org`; локально відхиляє tasting sets, mix packs і numbered multi-beer
  series), `bierloods22` (Bierloods22 SSR — `.product-block`,
  пивоварня з **brand-префіксу** `a.title[title]` (`"{brand} {title}"` → `brand = attr − text`;
  кількість ` - `-сегментів brand'у задає межу пивоварні, тож пивоварні з внутрішнім ` - `
  типу `Kykao - Handcrafted` парсяться правильно; порожній brand → фолбек split по першому
  ` - `), домен `bierloods22.nl`), `winetime` (WineTime SSR — `a.product-micro`,
  brewery/name з `window.initialData.category.products` metadata keyed by
  `data-productkey`, fallback на видимий title/brewery, ABV опускається;
  коли `brewery` непорожній і після зняття `Пиво`, префіксів `brewery` та
  кінцевого об'єму назва складається лише зі слів
  `світле`/`фільтроване`/`пастеризоване`, `brewery` промотується в `name` із
  порожнім `brewery: ''` — #416, домен `winetime.com.ua`), `hoptimaal` (Hoptimaal Shopify SSR — `.product-item`,
  назва з `.product-item__product-title`, brewery з vendor-фільтрів або агресивного
  title-prefix fallback, ABV із subtitle; Beer Club/Merch/Spirits/Bundles виключаються),
  домен `hoptimaal.com`), `flasker` (Flasker WooCommerce SSR — `li.product`/`h2.woocommerce-loop-product__title`
  (archive), `tr[data-title]` (Barn2 product table), `li.wc-block-grid__product` (block
  grid); brewery: спершу курований набір правил `BREWERY_RULES` (product-family
  slug overrides > tag > brewery slug; Mad Brew/VibrantPour/Copper Head/Flasker/Hoppy Hog),
  далі згенерований реєстр броварень сайту (`flasker-breweries.generated.ts` — з
  бренд-стрічки `mb-brand-tile`, звірений з каталогом Untappd для canonical-форми)
  за product-tag, потім за title-head (найдовший збіг), fallback — existing title
  parser (зазвичай перше слово, з відомою обробкою two-word/parenthetical cases);
  leading `ПРЕДРЕЛІЗ`/`ПРЕДРЕДІЗ`/`ПРОБНИК:` labels знімаються з head **до** всього
  ланцюга резолву — інакше fallback-split забирає банер як броварню (#376) — і той самий
  банер (`предреліз-`/`предредіз-`/`пробник-`) знімається зі **slug** перед звіркою
  префіксів, бо інакше pre-release listing ховає за банером і family-, і brewery-префікс (#385);
  product-family slug prefixes покривають серії, які магазин виставляє без назви броварні
  в title (`lost-philosopher-`, `de-zwarte-regel-`, `tomatol-` → Mad Brew;
  `morava-` → VibrantPour зі збереженням `Morava` в name; для
  `Tomatol Bulgogi` це свідомо прийнятий компроміс — відкритий brewery-gate веде
  name-stage до чужого запису (`Tomatol: Bulgogi Sriracha` замість опублікованого
  магазином `Tomatøl:BULDAK BULGOGI`) — #385; коли товар публікує bid, канал identity
  за published bid (#384, вище) виправляє це напряму по bid і обходить name-stage
  цілком; для товарів без bid компроміс і далі чинний);
  відомий display-prefix brewery видаляється з name;
  найраніший volume або ABV-маркер задає межу head для brewery/name; коли ABV стоїть раніше за
  package-volume, standalone vintage-рік між ними додається до name як identity-qualifier (наприклад `[2025]`),
  а текст після package-volume не входить до name. Flasker-скорочення terminal `IS` (Imperial
  Stout) знімається на adapter boundary; єдиний виміряний виняток — точна назва `LOVE IS` від
  Rebrew. Картка без обох маркерів,
  але з product URL, лишається classification-only (`skip`) і не потрапляє в matching.
  Для **всіх** Flasker-карток із product URL `loadCardDetails` довантажує сторінку
  товару **до** читання match-кешу, без загального ліміту на кількість карток за
  прохід і з дедуплікацією за URL. WooCommerce category читається тільки з
  `.posted_in a[href*="/product-category/"]`, щоб brand-посилання з того самого
  контейнера не стало category. Non-beer category ставить confirmed `nonBeer`;
  parsed provisional картка допускається до matching лише після успішної відповіді
  з usable category без non-beer veto. Fetch failure лишає established beer
  fail-open, а provisional/classification-only — fail-closed. Listing identity
  фіксується до hydration і лишається ключем cache read/write, навіть коли detail
  уточнює brewery. З тієї самої відповіді читаються JSON-LD `brand` (покриття
  **45/45**, але для імпорту
  це службове `Імпортне пиво`, а не назва броварні) — мапиться через
  `BREWERY_RULES`/реєстр (`canonicalizeBrand`) **до** заміни розпізнаної з title
  пивоварні, бо сирий `brand` це відображуване ім'я магазину, а `canonical` реєстру —
  вивірена Untappd-форма (без мапінгу override відкотив би реконсиляцію: `Правда`
  замість `Pravda`, `Volta` замість `Volta Brewery`, `MUZA` замість `MUZA BREWING CO`);
  `Імпортне пиво` не перезаписує title-derived brewery, а ретранслюється окремим
  `brand` для source-scoped bid-гейта (#307);
  і опублікований `untappd.com/b/<slug>/<bid>` (покриття **37/45**) — ретранслюється як
  `bid`/`bidSlug`/`brand` у `/enrich/candidates`/`/enrich/result` (identity-канал —
  вище, `POST /enrich/candidates` / `POST /enrich/result`)), домен `flasker.com.ua`), `piwnemosty`
  (Piwne Mosty IdoSell SSR — `.product`, brewery/title з GA
  `view_item_list` metadata keyed by `data-product_id`, fallback на visible title
  `"{brewery}: {name} - puszka/butelka N ml"`, англійською `"… - N ml can/bottle"`; категорії
  `/pol_m_PRZEKASKI*`, `/pol_m_SZKLO-I-MERCH*`, `/eng_m_FOOD-SNACKS*` і `/eng_m_MERCHANDISE*` є whole-page
  non-beer gate; у `kategoria tymczasowa` / `temporary category` пивом є лише картка з хвостом тари, решта —
  тихий пропуск). Неповні GA metadata без
  позитивного per-card сигналу лишають картку тихим unknown-пропуском, а не non-beer.
  Домен `piwnemosty.pl`),
  `funkyshop` (Funkyshop PrestaShop SSR — `article.product-miniature`, назва з
  `.product-title`, brewery з `.manufacturer-product` або bounded detail-page fallback,
  ABV із `.product-description-short`, trailing package volume/format прибирається з name;
  glass/merch категорії `/pl/17-szklomerch` і `/en/17-glassmerch` є whole-page non-beer
  gate; локально відкидаються set/glassware/deposit products), домен `funkyshop.pl`),
  `beershop` (Beershop UPgates SSR — `article.card-item[data-product-id]`, brewery з
  `.p-i-header strong`, name з решти заголовка, звіреної з `/p/<product-slug>`:
  trailing display-only style і префікс серії `of the Month` прибираються, Plato
  зберігається, а якщо slug не впізнає title — лишається видимий name; один адаптер покриває мовні домени
  `beershop.pl`/`.cz`/`.sk`/`.eu`/`.de`; локалізовані маршрути lemonades/cola,
  functional drinks, gifts/merch, snacks і spirits є whole-page non-beer gate,
  продубльований стабільними UPgates category-id для fixture/re-render безпеки),
  `extramagazin` (Extra Magazin PrestaShop SSR — `article.js-product-miniature`,
  назва з повного `a.product_name[title]` або SSR-початкового JSON-LD `ItemList`
  із фолбеком на видимий текст, brewery з `.manufacturer a` або хвоста після
  об'єму при службовому `Marcas variadas`, ABV із заголовка з захистом від цифр
  упаковки на кшталт `Pack 6 5%`, хвіст об'єму/тари/виробника та колірні
  дескриптори прибираються без обрізання крапок усередині назви або бренда-частини
  назви (при цьому безалкогольні картки зберігають суфікс `0.0%`, а кожне кириличне
  слово назви, чиєї латинської форми ще немає в назві, дістає транслітерацію `(Latin)`,
  яку серверний `stripSearchNoise` знімає; з #994 ключ `normalizeKey` сам зберігає
  кирилицю, тож для кешу ця транслітерація вже зайва й лишається лише для сумісності
  з перевіреними живцем запитами `/match`; це стосується й назв зі slug-override),
  перекладені магазином назви й дистриб'юторські бренди канонізуються
  за нормалізованим без фасування й тари (зі збереженням ABV сорту) іспанським URL-slug `/products/<slug>.html`
  і словником брендів, а канонізація за назвою без override — лише на ABV сорту,
  доведеного Untappd `bid`; порожня після чищення назва віддається як `skip: true,
  skipReason: 'unparsed'`; `isNonBeerPage(url)` побудовано як чорний список відомих
  не-пивних харчових/алкогольних розділів і product-slug у всіх мовних префіксах
  `/`, `/uk`, `/pl`, `/ca`, `/ru`, `/ro` (щоб промо-сторінки, пошук, медовуха й
  нові пивні розділи лишалися активними); `nonBeer: true` ставиться лише за
  позитивним не-пивним сигналом (`isNonBeerName`, не-пивний product-slug або
  `isNonAlcoholicSoftDrinkFamily`), `bebida fermentada` вимагає `kvas` (і не зачіпає
  комбучу/кефір), медовуха й радлер вважаються eligible-напоями, а некласифіковані
  картки без пивної ідентичності на змішаних сторінках тихо пропускаються,
  домен `extramagazin.es`),
  `lamundial` (La Mundial WooCommerce SSR — `li.product` у `ul.products`, назва з
  `data-success_message` кнопки кошика, далі `title` або текст посилання
  `.bt_bb_headline_content a`; броварні беруться з неперекладеного slug категорій
  `/product-category/cervecera/<slug>/` у `.btArticleCategories`, основна — та, чий slug
  стоїть у URL товару (або єдина категорія на картці без `/cervecera/` у URL; для
  колаборацій без `/cervecera/` перша за алфавітом не вгадується); перед розбором
  знімаються хвостові суто об'ємні сегменти, а роздільники-тире вимагають пробілу хоча
  б з одного боку (щоб зберігати діапазони років на кшталт `2020–2021`); поділ
  `Brewery – Name – Style` (колаборації `c/`/`x`/`+` — за першим учасником), двосегментна
  назва читається як `Brewery – Name`, лише коли перший сегмент строго дорівнює одній із
  категорій броварень (або їх немає), інакше як `FullName – Style` під категорією
  броварні; односегментна — під категорією броварні зі зняттям провідної назви броварні
  без урахування діакритики; очищення кінцевого об'єму з назви й стилю; ABV на
  картці немає; `CANONICAL_BREWERIES` лише для броварень, які не проходять серверний
  броварний гейт (`Trappistes Rochefort`, `Tilquin`, `Cloudwater`, `Río Azul`,
  `SanFrutos`, `La Rulles`), SLUG_OVERRIDES для правок ідентичності та тимчасових
  пропусків доведених серверних хибних збігів (`skip: true, skipReason: 'unparsed'`);
  не-пиво (паки, подарункові картки, дегустації, вина) — за класами/категоріями
  WooCommerce, `isNonBeerName` або не-пивним брендом першого сегмента (`Pack`,
  `Tarjeta Regalo`, `Regala` тощо), а `isNonBeerPage(url)` вимикає оверлей на сторінках
  вин, дегустацій, лендінгах, кошику й акаунті (категорії `packs`/`regalos` лишаються
  активними, щоб їхні картки отримували `✕`), домен `lamundial.es`).
  `registry.pickAdapter(url)`.
  Опційний `reRenderContainerSelector` —
  **звуження скоупу re-parse**, НЕ вмикач re-render (див. нижче). Як додати
  адаптер: `docs/adapter-authoring.md`.
  Кожен адаптер ПОВИНЕН виключати не-пива — детекція шоп-специфічна: назва через
  `non-beer.ts isNonBeerName` (паки/сети/сертифікати), шоп-локальні токени (мерч onemorebeer:
  `szklanka/pokal/kufel/koszulka/książka`, onemorebeer soft drinks:
  `kofola/kombucha/vita aloe`), спільний ABV-гейтований гейт содових родин
  (`non-beer.ts isNonAlcoholicSoftDrinkFamily`: `ginger beer`/`root beer` у парі
  brewery+name або в опублікованому шопом стилі **І** `abv === 0` ⇒ не пиво; без ABV
  лишаємо товар; опублікований не-родинний стиль ветує відкидання) плюс беззастережний
  `energy drink` у `isNonBeerName`, URL колекції (`hoptimaal`), або **гейт цілої
  категорії** через опційний `SiteAdapter.isNonBeerPage(url)` — overlay пропускає сторінку
  повністю тільки коли broad skip не може сховати eligible cider/mead/kvass. Kvass/`квас`/
  `Kwas chlebowy` є eligible категорією і не фільтрується ні shared helper'ом, ні
  шоп-локальними фільтрами, ні page-gate'ами. `abv === 0` саме по собі НІКОЛИ не є
  ознакою не-пива: безалкогольне пиво — пиво, і 0.0% — єдине, що відрізняє AleBrowar
  Kwas Chlebowy Bright від Light (#322/#369). Гейт содових родин спрацьовує виключно
  на перетині нуля з родиною `ginger beer`/`root beer`. FP-гарди: банка з заставою
  (`MAGIC ROAD … PUSZKA … KAUCJA`) і kvass лишаються пивом. Форситься конформанс-тестом
  (див. **Тести**).
  Кожен позитивний per-card non-beer сигнал повертає `Card.nonBeer + skip`: overlay
  малює неклікабельний червоний `✕`, ставить `data-beerseen` і не читає/пише match-кеш,
  не викликає `/match` та enrichment. Відсутня або неповна beer identity без позитивного
  non-beer сигналу лишається тихим пропуском. `isNonBeerPage(url)` та еквівалентні
  whole-page metadata gates лишають усю сторінку без overlay та без `✕`.
- **Потік:** content script парсить видиму сітку. Для вже підтверджених карток
  `nonBeer` overlay діє до побудови cache-key: малює `✕`, ставить `data-beerseen` і
  пропускає cache та `/match`; для звичайних карток будується cache-key → short-TTL кеш
  (`chrome.storage.local`) → промахи йдуть у background service worker, який
  тримає Bearer-токен (**ніколи** не в контексті сторінки) і б'є `POST /match` →
  бейдж ✅+оцінка на випитих. Вузький Flasker opt-in змінює лише порядок detail-кроку:
  він захоплює ключі звичайних карток до detail hydration, а потім усі картки
  гідруються й класифікуються до кешу; решта адаптерів лишається на
  cache-first, miss-only detail hydration. **Re-render однаковий для всіх адаптерів:** overlay
  позначає оброблені картки (`data-beerseen`), а спостерігач на `document.body`
  перезапускає `runOverlay` щойно серед розпарсених карток з'являється непозначена
  (навігація / SPA ре-маунт / infinite-scroll); кеш дедуплікує повторні матчі.
- **Auth:** токен з команди `/extension` зберігається в `chrome.storage.local`;
  base URL редагований (дефолт `https://beer-api.ysilvestrov-ai.uk`, §5.9);
  options-сторінка має Test connection (`GET /health` + 1-beer `/match`) і завжди
  показує посилання «Read the setup guide →» на хостований install-гайд
  (`docs/extension-install-en.md`/`-uk.md`). Popup і options імпортують спільний
  `extension-ui.css`: light/dark токени, системний шрифт для form controls,
  контрастний `:focus-visible` ring і button tiers; в options «Save» = primary,
  «Test connection» = secondary.
- **Анонімна установка (#923):** налаштування несуть ще `installToken` (`wbi_…`, `''` — нема),
  `installRegistration` (галочка «Anonymous usage statistics»; увімкнена, доки її явно не
  знято — читається як `!== false`) і `installDeletionPending`. Заголовок запиту —
  `authToken(s) = s.token || (s.installDeletionPending ? '' : s.installToken)`: Telegram-токен
  завжди має пріоритет, а висяче видалення знімає install-токен із запитів одразу.
  `syncInstall` (`extension/src/background/install.ts`) спершу доводить висяче видалення
  (`DELETE /installs/me`; `204` і `401` — видалено, мережа й `5xx` — повтор при наступному
  запуску), потім реєструє (`POST /installs` з версією маніфесту), лише коли галочка стоїть і
  немає жодного з токенів; якщо поки йшла реєстрація галочку зняли чи змінили сервер, щойно
  виданий токен видаляється, а не зберігається. Service worker пробує раз на життя
  (`onInstalled`, `onStartup`, перше повідомлення); будь-яка невдача тиха. `/match` несе
  `client: { version, shop }`, де `shop` — hostname вкладки-відправника (довший за 64 символи
  не надсилається: сервер відкинув би весь запит). `401` на install-токені стирає його (якщо його
  ще не замінили); `/match` повторює ті самі картки анонімно, enrich відповідає порожньо; `401`
  на Telegram-токені — як досі (`unauthorized`). Enrich-гейт — `enrichEnabled && authToken(s)`;
  `/enrich/candidates`, коли реєстрація саме належна (`wantsRegistration`), спершу чекає на неї,
  щоб перша сторінка після встановлення не лишила відсутні пива без пошуку. Install-токен
  пам'ятає сервер, що його видав (`installBaseUrl`): на інший сервер він не надсилається, а
  видалення йде туди, де його видали (інший сервер відповів би `401` і хибно «підтвердив» би
  видалення). Якщо прибрати щойно виданий токен після перегону не вдалося, він лишається як
  висяче видалення, а не губиться.
  Прив'язка кешу бейджів лишається на Telegram-токені: відповідь установці побайтово анонімна.
  Зняття галочки ставить `installDeletionPending` **до** запиту на сервер; `retry` показує під
  галочкою `Deletion not finished yet — will retry.`
- **Popup керування кешем** (toolbar `action`, дозвіл `activeTab`):
  «Refresh this page» — для активної вкладки підтримуваного магазину скидає бейджі
  видимих карток (видаляє їхні `mc2:`-записи кешу + ре-рендер живцем через
  повідомлення `refresh-page` контент-скрипту → `refreshCards` + `clearKeys` +
  `runOverlay`); «Clear all cache» — двокроковий: перший клік рахує записи й озброює кнопку
  (`Clear cache for N entries?`, danger-тон), другий чистить усі `mc2:`-ключі
  (`clearAll`) і звітує `Cleared N entries.`; порожній кеш не озброює
  (`Nothing to clear.`). Таймера немає — озброєний стан живе, доки popup відкритий.
  Кожен контрол має **власний** підпис (`#syncStatus`, `#refreshStatus`,
  `#clearStatus`); `#refreshStatus` несе або причину блокування, або результат
  останнього оновлення. `aria-live="polite"` вішається після ініціалізації, тож
  відкриття popup'а не озвучує нічого, а `#authNote` не є live-регіоном. Ключі
  кешу site-незалежні (`normalizeKey(brewery,name)`), тож «per-site» реалізовано як
  «оновити відкриту сторінку». Кожна половина ключа складається з латиниці, згорнутої
  до `a-z0-9` (діакритика U+0300–036F знімається, `ł` → `l`), і кириличних літер у
  нижньому регістрі (й, ї, ё лишаються однією літерою); решта — роздільник. Рядок
  без кирилиці дає той самий ключ, що й до #994, тож латинські записи кешу
  переживають оновлення. Поки Telegram-токен **не заданий**, popup показує
  `#authNote` і кнопку «Get a token» (secondary) одним блоком (`#authBlock`) **одразу під
  шапкою**; з #924 «Sync my check-ins» лишається primary й увімкненою — без токена
  чекіни синкаються в цей браузер (локальний режим, §2), а віджет статусу показується в обох
  режимах. `#authNote` каже «Works without Telegram — ⭐ global ratings and ✅ from check-ins
  you sync into this browser only. A bot token adds recommendations and sync across devices.»
  (з анонімною установкою — ще й «missing-beer search»). Після збереження токена блок ховається, а посилання
  «Read the setup guide →» **лишається видимим** — воно живе в підвалі перед
  «Clear all cache» і переїжджає в `#authBlock` лише коли токена немає
  (#519, #522).
- **Popup — ієрархія подання:** порядок у DOM = порядок за важливістю **для
  поточного стану**. З токеном: «Sync my check-ins» (primary, залитий
  акцентом) → «Refresh this page» (secondary, контур) → згорнутий список
  «Supported shops» → підвал із посиланням на гайд і «Clear all cache»
  (ghost, під лінією-роздільником). Без токена першим після шапки йде
  `#authBlock` (`#authNote` + «Get a token» у secondary + посилання на
  гайд), а «Sync my check-ins» лишається primary (#924).
  Список групує магазини за країною, з якої
  відправляються замовлення; кожен site adapter представлений рівно один раз, а
  натискання відкриває магазин у новій активній вкладці поточного вікна (клік із Ctrl/Cmd або Shift
  не перехоплюється, тож працюють стандартні фонова вкладка й нове вікно). Для магазину з кількома
  мовними storefront-адресами popup обирає одну за першою підтримуваною мовою браузера
  (`uk`/`pl`/`en`, fallback `en`); зокрема Beershop використовує `.pl` для польської
  та `.eu` для української/англійської, а Extra Magazin — `/uk/` для української,
  `/pl/` для польської та `/` для англійської.
  Первинна дія йде **першою**, тож у звичайному стані перший `Tab` потрапляє на
  неї, а не на деструктивну. Під час синхронізації вона лишається в tab-order і
  перетворюється на «Stop», тому навіть коли `refresh` disabled, «Clear all cache»
  не стає першою доступною дією. Без токена першим у tab-order стоїть `#authBlock` з
  увімкненою «Get a token», тож «Clear all cache» першою не стає й тут. Стан `disabled` має власні токени (заливка +
  приглушений текст), а не `opacity`. Popup підхоплює тему через `color-scheme: light dark`; акцент
  для заливки — темніший бурштин (AA-контраст з білим текстом), бренд-відтінок
  `#d9822b` лишається для мітки й фокус-рингу.
- **Read-only гарантія:** лише додає власні бейдж-ноди; будь-яка помилка
  парсингу/рендеру проковтується й не ламає сторінку магазину.
- **Тести:** контракт адаптера покрито **конформанс-тестом над реєстром**
  (`src/sites/conformance.test.ts`, параметризований по `ADAPTERS`) — наявність
  фікстури `tests/fixtures/<id>.html`, парс, валідність `reRenderContainerSelector`
  на фікстурі, і **re-render після заміни сітки** (синтез заміни з одного фікстура).
  Відсутня фікстура для зареєстрованого адаптера = червоний CI. Bespoke-тести
  адаптера лишають **лише квірки** магазину. Фікстури: `beerrepublic` — `curl`;
  `onemorebeer` — headless-Playwright рендер-дамп зі scroll. Плюс unit-тести
  кеша/normalize/client/worker/badge/grid-ready/re-render observer/startOverlay.
  Білд — `vite build`.
  Плюс **кейс фільтрації не-пива**: кожен адаптер має
  `tests/fixtures/<id>.nonbeer.html` (тільки не-пиво), і `parseCards` на ньому
  МУСИТЬ дати одну або більше підтверджених карток із `nonBeer: true, skip: true`;
  або `<id>.nonbeer.json` `{none:true, reason}` (виняток із обовʼязковою причиною).
  Навмисний виняток — Beershop: його category-fixture може вправляти whole-page gate,
  тому bespoke-тест МУСИТЬ перевірити змішану сітку щоразу, коли фікстура вправляє
  такий gate. Тимчасовий виняток #615: Flasker має видати provisional-картки,
  гідрувати їх і підтвердити `nonBeer`; #623 переносить цей явний стан на інші
  адаптери. `isNonBeerPage` і FP-гарди (MAGIC ROAD) — у bespoke-тестах адаптера.
  Відсутність фікстури/винятку = червоний CI.

### 6.1 Бейджі та збірка розширення
> Рунбук релізу: `docs/extension-release.md`. Дистрибуція — §6.4.

- **Бейджі (#648).** Стан картки — це один тип `CardState` і один рендер `renderState`
  (`extension/src/content/badge.ts`); інших способів намалювати бейдж нема. Дванадцять
  класів:

  | Клас | Бейдж | Клік |
  |---|---|---|
  | в черзі | кільце, тьмяне | — |
  | працюємо (`/match` або дошук у польоті) | дуга, обертається | — |
  | не пиво (вердикт крамниці) | `✕`, тьмяне | — |
  | знайшли, не пив | зірка + глобальна оцінка | сторінка пива |
  | знайшли, не пив, рейтингу нема (<10 оцінок) | зірка | сторінка пива |
  | знайшли, пив, є твоя оцінка | галочка + **твоя** оцінка | сторінка пива |
  | знайшли, пив, оцінки не ставив | галочка + зірка з глобальною | сторінка пива |
  | знайшли, пив, жодної оцінки | галочка | сторінка пива |
  | непевний збіг | будь-яке «знайшли» + пунктирна рамка й `?` | сторінка пива |
  | не знайшли | лупа | пошук Untappd |
  | не встигли (ліміт дошуку **або** бюджет #279) | стрілка перезавантаження, тьмяна | — |
  | помилка | трикутник із `!` | — |

  **Провенанс числа несе форма:** число без зірки після галочки — твоя оцінка, число із
  зіркою — глобальна. **Колір носить лише сигнал** — галочка зелена, зірка золота, бо це
  єдині картки, між якими людина обирає; процес і тупики кольору не мають, і `✕` більше
  не червоний. Колір ніде не єдиний носій змісту: форма розрізняє класи сама, і кожен
  бейдж має `role="img"`, `aria-label`, який промовляє стан екранному читачеві, і
  нативний `title` з тим самим текстом для наведення миші. Пасивний бейдж може бути
  hover-ціллю; якщо адаптер крамниці має контроль у тому самому місці, він зобов'язаний
  розташувати бейдж так, щоб його не перекрити. Іконки —
  інлайновий SVG зі стилями в `style` (презентаційні атрибути програли б будь-якому
  стилю крамниці), обертання вимикається під `prefers-reduced-motion`.

  Непевність (`source: 'fuzzy'`, зокрема суперечливий bid із крамниці — §POST /match)
  показується **і на невипитому пиві**: до #648 fuzzy на невипите виглядало як exact.
  Для непевного збігу сервер не віддає особистої оцінки взагалі, тож підпис каже «Схоже,
  ти це пив», а не «оцінки не ставив» — відсутність числа там нічого не доводить.

  Картка без бейджа означає рівно одне: оверлей на цій сторінці не працює
  (`isNonBeerPage` — ціла категорія не-пива).

  **Картка з бейджем помилки вважається обробленою** (`markSeen`), як і будь-який інший
  кінцевий стан. Це не косметика: `renderState` завжди замінює бейдж, тож сам бейдж
  помилки є мутацією DOM, яку бачить re-render observer — без `markSeen` він перечитував
  би картку як необроблену й дзвонив `/match` кожні 250 мс проти сервера, який щойно
  впав. Раніше циклу не було лише тому, що `setNonBeer` коротив на незміненому бейджі.
  Повторна спроба лишається доступною двома живими шляхами: перемальовка сітки самою
  крамницею дає нові вузли без мітки, а «Refresh this page» у popup кличе `resetCard`.
- **Збірка — єдине джерело метаданих.** Версія береться з `extension/package.json`
  (маніфест імпортує її). Реліз у стор: `npm run release:store` (§6.4). Дебажна збірка
  мейнтейнера: `npm run build` — хук `postbuild` кладе
  `extension/warsaw-beer-overlay-<v>.zip`, який власник качає з сервера й ставить через
  Load unpacked. Zip **детермінований** (сортовані записи, фіксований mtime), тож повторна
  збірка тієї ж версії байт-ідентична. Dev-збірка лишає `key` у маніфесті, що пінить
  extension ID, тож токен переживає переустановку.

### 6.2 Store/dev варіанти збірки (підготовка до Chrome Web Store)
> Серія `chrome-web-store` (#242–247). Дизайн: `docs/superpowers/specs/2026-07-08-cws-icons-store-manifest-design.md`.

- **Дві збірки з однієї кодової бази.** `manifest.config.ts` — фабрика
  `buildManifest({ store })`; `default export` читає `process.env.CWS_BUILD`.
  Dev (за замовч., `npm run build`) — дебажна збірка мейнтейнера (§6.1).
  Store (`npm run build:store`/`package:store`, `CWS_BUILD=1`) — пакет для CWS.
- **Різниця збірок:** dev несе `key` (фіксує ID unpacked-інсталяції → токен переживає
  переустановку) і широкий `optional_host_permissions: 'https://*/*'` (кастомний baseUrl
  для дебагу); store **обидва прибирає** — CWS відхиляє пакети з `key`, а «доступ до всіх
  сайтів» затягує рев'ю. `key: undefined` випадає при серіалізації маніфесту → у store-JSON
  поля `key` немає взагалі. Enrich-оріджини (`untappd.com`, `*.algolia.net`) лишаються в обох.
- **`tabs` → `activeTab`** в обох збірках: popup читає лише активну вкладку
  (`chrome.tabs.query`) і шле повідомлення її контент-скрипту (`chrome.tabs.sendMessage`) —
  `activeTab` це покриває, тож ширший `tabs` («read your browsing history») прибрано.
- **Кастомний baseUrl в options** ховається у store-збірці через compile-time прапорець
  `__CWS_BUILD__` (Vite `define`): без `https://*/*` поле все одно неробоче, тож у store
  його input+label приховані, а arbitrary-origin `permissions.request` пропускається.
  Dev-збірка — як раніше.
- **Іконки.** Джерело — один SVG `extension/icons/icon.svg`; `npm run render-icons`
  (Playwright) растеризує його в `public/icons/icon-{16,32,48,128}.png` (закомічені, щоб
  `build` не тягнув браузер). Маніфест декларує `icons` + `action.default_icon` усіх 4
  розмірів; 128px — також іконка листингу CWS.

### 6.3 Потоки даних розширення (privacy)
> Канонічний перелік для privacy policy (#244). Політика: https://ysilvestrov.github.io/warsaw-beer-bot/privacy/ (корінь `/` — лендінг-сторінка); чернетка CWS-дисклоужерів: `docs/cws-data-usage.md`; хостинг — GitHub Pages з `site/` через `.github/workflows/pages.yml`.

| Дані | Куди | Коли |
|---|---|---|
| Токен (`/extension`) | `chrome.storage.local`; `Authorization: Bearer` лише на beer-api | завжди |
| Анонімний install-токен (#923) | `chrome.storage.local`; `Authorization: Bearer` лише на beer-api, коли нема Telegram-токена | галочка «Anonymous usage statistics» (дефолт увімкнено) |
| Назви пива/броварні (+ABV) з видимих карток; `client {version, shop}` | POST `beer-api/match` | на підтримуваній сторінці |
| Кеш матчів (`mc2:`) | локально | — |
| Enrichment (opt-in): назви orphan | beer-api `/enrich/candidates` → Algolia (сесія юзера) → beer-api `/enrich/result` | лише увімкнено, ≤20/стор. |
| Sync check-ins (opt-in): HTML власної стрічки Untappd | beer-api `/checkins/sync` (сервер парсить пиття+оцінки) | з Telegram-токеном: по кнопці Sync / оновлення біля «✓ Fully synced» і тиха перевірка (старт браузера, 6 год, оновлення за давністю, відкриття крамниці раз на 2 год, до 4/добу) |
| Sync check-ins без токена (#924): пиття+оцінки з власної стрічки Untappd | лише IndexedDB браузера, нікуди не надсилається | по кнопці Sync / оновлення біля «✓ Fully synced» і тиха перевірка за тим самим розкладом після першого Sync; видаляється в Options («Clear local check-ins») або з розширенням |

Немає трекінгу браузингу/реклами/продажу даних; серверні лічильники викликів власного API на
псевдонімну установку (#923, 90 днів, вимикач) описані в політиці окремим розділом. Інших мережевих призначень, окрім beer-api та
(за згодою) Untappd+Algolia, немає. Зміна цих потоків у коді МУСИТЬ оновити і політику, і цю таблицю.

### 6.4 Дистрибуція: Chrome Web Store (#247, #267)
> Рішення серії `chrome-web-store`. Дизайн: `docs/superpowers/specs/2026-07-10-cws-distribution-migration-design.md`. Ретайр off-store каналу → #267; автоматизація аплоаду → #266.

- **Єдиний канал — Chrome Web Store.** CWS **сам авто-оновлює** користувачів. Off-store
  bot-канал (zip у Telegram, рядок релізу в БД §3.12, привілейований applier)
  **ретайрнуто** в #267: бот більше не роздає zip і не має релізної команди.
- **Store extension ID:** `fdelmnhijeiojadcaihfdpecfcldbndg` (версія **0.13.0** опублікована
  й live). Store-збірка **без `key`**, тож CWS присвоює цей ID сам (див. §6.2).
- **Видимість листингу — Public, але 18+.** Айтем позначений **Mature Content** (пивна
  тематика), тож CWS **ховає його від незалогінених** відвідувачів і **не показує в пошуку
  стору**: анонім бачить «This item is not available. Please sign in to view this item».
  За **прямим посиланням** розширення доступне будь-кому залогіненому й ставиться нормально.
  Наслідок: органічного припливу зі стор-пошуку не буде — роздача йде посиланням.
- **`/extension`** повертає **токен + посилання на стор** (i18n-ключ `extension.store`);
  жодних файлів бот не надсилає.
- **Наслідок зміни ID.** Store-ID **відрізняється** від `key`-pinned ID unpacked-збірки, а
  `chrome.storage.local` прив'язаний до ID → у store-версії сховище **порожнє**: тестер має
  **вставити токен** в Options і видалити unpacked-версію.
- **Реліз.** Нова версія = `npm run release:store` (#266: `package:store` → upload у CWS →
  submit for review, локально, креденшели з `.env`). Store-збірка пишеться в окремий файл
  `warsaw-beer-overlay-<version>-store.zip`, щоб не затирати дебажний zip (§6.1). Ручний
  аплоад через dashboard лишається як фолбек.
- **Dev/maintainer.** Unpacked-збірка з `key` лишається як локальний dev-режим мейнтейнера
  (§6.1).

**Міграційне повідомлення тестерам (#267):**
> 🍺 «Warsaw Beer Overlay» тепер у Chrome Web Store
>
> Розширення опубліковано в офіційному сторі — раджу перейти на цю версію: вона
> оновлюватиметься сама, без zip-файлів від бота.
>
> Посилання: https://chromewebstore.google.com/detail/fdelmnhijeiojadcaihfdpecfcldbndg
>
> Якщо побачиш «Item not available» — просто залогінься в Google-акаунт у браузері й онови
> сторінку. Розширення позначене як 18+ через пивну тематику, тому незалогіненим стор його
> не показує.
>
> Як перейти (хвилин п'ять):
> 1. Встанови розширення за посиланням вище.
> 2. Знайди вище в нашому чаті повідомлення з твоїм токеном (довгий рядок у моноширинному
>    блоці) і скопіюй його — це той самий токен, він працює далі.
> 3. Відкрий Options розширення, встав туди токен, натисни Test connection.
> 4. Видали стару версію в chrome://extensions — ту, що ставилась розпакованою із zip.
>
> Чому токен треба вставляти вручну: у версії зі стору інший ID розширення, а Chrome
> прив'язує сховище до ID, тож налаштування зі старої версії не переносяться. Сам токен при
> цьому лишається чинним — його не треба міняти, і поки ти не видалив стару копію, обидві
> працюють одночасно.
>
> Якщо не можеш знайти те повідомлення — напиши /extension, і я видам новий. Тільки май на
> увазі: нова видача одразу вимикає старий токен, тож стара копія відразу перестане
> працювати. Тому цей шлях — лише якщо старий токен не знайшовся.
>
> Чому стару копію варто прибрати: якщо залишити обидві, на сторінках магазинів вони обидві
> малюватимуть бейджі й дублюватимуть одне одного.
>
> Що отримуєш: у сторі версія 0.13.0, а останнє, що приходило через бота — 0.10.0. За цей
> час додалося визначення пивоварень у Flasker, фікси BeerFreak і Funkyshop, глобальні ⭐ без
> токена, і матчинг з урахуванням міцності — тепер безалкогольна та 0,5% версії одного пива
> більше не плутаються.

- **Основний шлях — перевикористати наявний токен** із попереднього повідомлення бота:
  токен **не прив'язаний до ID розширення** (авторизація — `findTelegramIdByHash` по
  sha256-хешу), тож той самий рядок працює одночасно в обох копіях.
- **`/extension` — лише фолбек:** він робить **деструктивну ротацію 1:1** (`DELETE` потім
  `INSERT` в `api_tokens`, §3.11), яка миттєво вбиває стару копію. І стару копію в будь-якому
  разі треба видалити: дві встановлені копії малюють бейджі на одній і тій самій сторінці
  магазину.

---

## Appendix — Operational gotchas (чек-лист на новий деплой)
Зведено з post-MVP уроків (`docs/.../2026-04-22-...-design.md` §14):
- `enable --now` ≠ `restart` на запущеному unit'і.
- rsync `-a` зберігає власника-root → потрібен `chown -R` перед `npm ci`.
- TypeScript у devDependencies → білд: `npm ci` → build → `npm prune --omit=dev`.
- Telegraf `handlerTimeout = 90 с` → fire-and-forget для довгих handler'ів.
- `bot.stop()` не виходить з процесу → явний `createShutdown` + `TimeoutStopSec`.
- `stream-json@3` потребує named export з ESM namespace та явного `.js`-суфікса
  в require-шляху.
- Brewery-aliases: `"X / Y"` (білінгва + колаби, будь-який пробіл навколо `/`)
  і паренформа `"X (Y)"` — обидві сторони рахуються як валідна пивоварня;
  `dedupeBreweryAliases` зливає дублі на старті.
- Brewery hard-gate: **token-boundary prefix** (`matcher.ts breweryAliasesMatch`) —
  співпадіння, якщо токени одного аліаса є провідним префіксом токенів іншого
  (`[harpagan]` ⊑ `[harpagan, contracts]`), у будь-якому напрямку. Точна рівність —
  окремий випадок. Порівняння по цілих токенах: `harp` ≠ `harpagan`; спільний
  НЕ-провідний токен не рахується (`[project]` ⋢ `[side, project]`). Далі —
  name-fuzzy ≥ 0.85 як захист від хибних збігів. Той самий gate в
  `untappd-lookup.ts` (Stage 1). Вузький enrich-only fallback #407 після повної відмови
  звичайних стадій не змінює цей gate та first-token індекс `/match`: він лише підтверджує
  єдиний уже повернутий literal exact-name або exact `alias_alt`-name кандидат (#1128) через один
  bounded typo-токен і ABV-guard.
  **Обмеження (#120, deferred):** gate ловить лише
  **провідний** префікс, тож хвостовий ярлик магазину (`Staropolski` ⋢
  `Kultowy Browar Staropolski`) не матчиться — окремий issue.
- **name-keys (#117).** `nameKeys(name, brewery)` (`matcher.ts`) — множина ключів:
  `COLLAB_SEP`-split → нормалізація сторони → зріз вбудованої пивоварні (`stripBreweryFromName`, будь-де) → **drop сторін
  з < 2 токенів** → токени відсортовані. Збіг = непорожній перетин (рівність множин,
  order/collab-aware, FP-безпечно як exact). Однотокенні назви цілком → порожній set →
  fuzzy-фолбек. У `lookupBeer` fuzzy-фолбек додатково пробує whole-name/`COLLAB_SEP`-сторони
  після зрізу провідної пивоварні, тож `Pohjala Pime Öö PX` може матчити
  `Pime Öö PX (Cellar Series)`, а `Lièvre / Slake` — `Lièvre`.
  Використовується в exact-стадії `matchPrepared` (key-перетин = exact,
  отже несе drunk/personal-заяви) і в `lookupBeer` Stage 2a (перед fuzzy 2b).
- `BREWERY_NOISE` стрипить дескриптори пивоварні багатьма мовами (`browar`,
  `brewery`, `contracts`, `collab`/`collaboration`, `pivovar`, `brauerei`, `brasserie`,
  `birrificio`, `brouwerij`, `bryggeri`, `cerveceria`, `restauracja`, …), а також **складені**
  «нано-пивоварня» токени (`nanobrowar`/`nanobrowary`/`nanobryggeri`) — лише як
  єдиний склеєний токен; голе `nano` НЕ є шумом (це окреме слово/частина бренду:
  `Nano Cinco`, `Mandrill Nano Brewing`), бо його зрізання зіпсувало б бренд (#228).
  `canonicalizeBreweryBrand` покриває зворотний випадок: коли `BREWERY_NOISE`-токен
  насправді **несе бренд**, бо в Untappd він склеєний в один токен. Крамниці пишуть
  бренд роздільно (`ALE BROWAR`), тож `browar` зрізається і пивоварня колапсує до
  голого стоп-слова `ale` — ламаючи і пошуковий запит, і гейт проти Untappd-токена
  `AleBrowar`. Тому `\bale\s+browar\b` склеюється в `AleBrowar` ДО токенізації (у
  `normalizeBrewery` і `cleanSearchQuery`); правило вузьке — польське `browar`
  інакше **веде** назву (`Browar Stu Mostów`), а не тягнеться за `ale` (#327).
  `buildSearchQuery` (спільний будівник пошукового запиту для обох щаблів драбини #382;
  `cleanSearchQuery` — його широкий щабель і незмінний продакшн-шлях relay/probes;
  `stripBreweryNoise` збережено, але не в гарячому шляху) додатково
  колапсує `COLLAB_SEP`-роздільники ДО токенізації, тож приклеєне сміття типу `collab/`
  відсіюється і пошуковий запит enrich'у не ANDить обидві колаб-пивоварні (#117 Omnipollo).
  `stripLegalForm` вирізає юридичні
  форми (`Sp. z o.o.`, `S.A.`) ДО токенізації — інакше brewery hard-gate валить
  валідний матч (напр. `Pivovar Černá Hora` ↔ `Cerna Hora Brewery`; ontap
  `Harpagan Brewery` → `harpagan` vs Untappd `Harpagan Contracts`).
- `untappd-lookup.ts` Stage 2a: серед однакових exact name-key збігів лишається
  ABV-tiebreak (`ABV_TOLERANCE`). `normalizeName` зрізає рік, тож різні
  vintage/міцності одного пива (`Buzdygan Rozkoszy` 8.5% vs `… 2026` 9.8%)
  колапсують в однаковий exact-ключ; ABV — єдиний сигнал, що їх розрізняє.
  У scored approximate стадіях 2a.5/2b діє order-independent popularity-контракт #409,
  описаний вище: ABV там лише veto, а не selector.
  Десяткові release-ідентифікатори в назві (`Ambrosia 9.0`) натомість зберігаються
  як токени і не можуть exact/fuzzy-матчитись до іншого релізу (`Ambrosia 8.0`).
  Числовий tap-noise з `%`/`°`/`ABV` і чотиризначні vintage-роки далі зрізаються.
  `enrichOneOrphan` передає `beer.abv` у `lookupBeer`.
- Збережений `normalized_brewery` — ключ ідемпотентності upsert; при зміні правил
  нормалізації перераховується на старті (`backfill-normalized-brewery.ts`).
  `idx_beers_norm` НЕ unique, тож перерахунок не кидає constraint.
- `createShutdown` отримує опційний `httpServer`; якщо він є — закривається між
  зупинкою бота і закриттям БД. Порядок: cron → bot → http → db → exit.
- Cloudflare-тунель token-managed: роути (`public hostname`) живуть у дашборді
  Zero Trust, **не** в локальному `config.yml`. Для нового hostname (`beer-api.*`)
  достатньо додати роут у дашборді — без перезапуску `cloudflared`.


### Прив’язка звіту синхронізації розширення (#611)

Кожна сторінка надсилає `linkRevision`, захоплену перед початком обходу.
`account_changed` або `sync_context_required` зупиняють прогін без успішного
завершення, навіть якщо старі лічильники збігаються. Popup пропонує новий
запуск або оновлення розширення. Збережений звіт містить username/ревізію та
контекст API; перед повторним показом worker звіряє їх зі свіжим
автентифікованим станом. Неперевірений або чужий звіт не доводить завершення.
При зміні прив’язки старі оновлення відкидаються, кеш персональних оцінок
очищається; новий запуск також очищає його, якщо прив’язка змінилася.
Облікові дані контексту залишаються у worker й не повертаються в popup.

Match-кеш розширення (#611) містить прив’язку до username/ревізії та дайджест
облікових даних і адреси API; сам токен не передається в результатах. Worker
звіряє свіжий серверний стан до і після `/match`, перед записом та до і після
читання кешу. Старі записи без прив’язки й результати іншої прив’язки — cache miss,
включно з відповіддю «не пив». Картки читають кеш одним пакетом за перевіреною
прив’язкою; невдала перевірка дає cache miss. Невдале фізичне видалення не
дозволяє показати результати попередніх облікових даних. Звичайний запуск
синхронізації не змінює прив’язку match-відповіді.
