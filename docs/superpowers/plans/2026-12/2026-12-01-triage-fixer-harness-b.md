# Triage fixer, стадія 1 — обв'язка Б: бюджет за класами, стійкість сервісу, CLI, `replay:links`

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Data-agent витримує викликача, який зациклився або бере велике issue: бюджет ділиться між `search` і `adjudicate`, проба йде частинами, пам'ять і диск обмежені; хмарний агент дістає CLI на всі skills і перший інструмент доказу — `replay:links`.

**Architecture:** Один жорсткий денний ліміт лишається (ризик блокування — на IP), усередині нього резерв для `adjudicate`. Шлюз віддає `BeerSearch` для названого класу. `adjudicate` наперед рахує, скільки рядків може собі дозволити, і повертає курсор. Сховище задач A2A дістає термін життя й стелю. `replay:links` — чистий інструмент у репо: зліпок → JSON відповідей матчера; порівнюються два JSON, зібрані різними деревами коду.

**Tech Stack:** як у ядрі й обв'язці А.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§2.2, §3, §5, §8).

**Вхід:** наскрізне рев'ю обв'язки А — `.superpowers/sdd/2026-12-01-triage-fixer-harness-a/final-review.md` (розділ «HARNESS B input», пункти 1–10) і її журнал `progress.md`.

Це **обв'язка Б**. Після її наскрізного рев'ю — обв'язка В: `replay:issue`, юніт systemd і `deploy.sh`, перевірка на хості, `docs/agent/triage-fixer.md`, `spec.md`, поправки до спеки (§2.1, §2.2, §5, §8). PR 1б відкривається після обв'язки В.

## Global Constraints

- Усі обмеження обв'язки А чинні (розділ «Global Constraints» у `2026-12-01-triage-fixer-harness-a.md`): тести лише через `npm test -- <шляхи>`; гейт `npm test && npm run typecheck && npm run build`; стандарти тестів п. 5 блоку detent; граф імпортів чистий; data-agent нічого не пише в `bot.db` і в спільний запобіжник; тексти статусів — лише фіксовані; причини відмови — закритий список із п'яти; жодної синхронної роботи довшої за ~50 мс; єдиний вихід в Untappd — `untappd-gate`; жодних рекурсивних видалень; жодної справжньої мережі й прод-БД у тестах.
- Data-agent ще ніде не розгорнутий, тож формат його файлів стану (бюджет, вердикти) можна міняти без сумісності назад. Це треба сказати в коміті, який міняє формат.
- Зміни в коді бота (`src/jobs`, `src/domain`, `src/storage`, `src/sources`) — лише адитивні й без зміни поведінки для наявних викликачів; кожна така зміна називається в повідомленні коміту й має тест «типова поведінка та сама».
- Денний ліміт рахує виклики шлюзу; один виклик — щонайбільше два HTTP-запити (напряму, потім через проксі на 401/403).
- Stdout CLI — рівно один рядок JSON; усе інше — stderr.
- Коміти закінчуються рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 1: Бюджет за класами, проба частинами

**Files:**
- Modify: `src/data-agent/search-budget.ts`, `src/data-agent/untappd-gate.ts`, `src/data-agent/env.ts`, `src/data-agent/start.ts`, `src/data-agent/skills/search-skill.ts`, `src/data-agent/skills/adjudicate-skill.ts`, `src/jobs/adjudicate-issue-rows.ts` (адитивно), `scripts/data-agent-client/remote-search.ts`
- Test: тести поруч із кожним; `src/jobs/adjudicate-issue-rows.test.ts`

**Interfaces — Produces:**

```ts
// search-budget.ts
export type BudgetClass = 'search' | 'adjudicate';
export interface BudgetRemaining { search: number; adjudicate: number }
export interface SearchBudget {
  hasRoom(cls: BudgetClass, now: Date): boolean;
  tryConsume(cls: BudgetClass, now: Date): boolean;
  remaining(now: Date): BudgetRemaining;
}
export function createSearchBudget(stateDir: string, limits: { daily: number; adjudicateReserve: number }, onProblem?: (reason: 'corrupt' | 'future-dated') => void): SearchBudget;
// файл: {"day":"YYYY-MM-DD","used":{"search":N,"adjudicate":M}}

// untappd-gate.ts
export interface UntappdGate { forClass(cls: BudgetClass): BeerSearchWithHydrate; remaining(): BudgetRemaining }

// env.ts
DATA_AGENT_ADJUDICATE_RESERVE: number;   // default 90, int, 0..(DATA_AGENT_SEARCH_DAILY_LIMIT - 1)
DATA_AGENT_ADJUDICATE_CALLS_PER_ROW: number; // default 8, int, 1..50

// adjudicate-issue-rows.ts (адитивно)
ProbeDeps.afterBeerId?: number;   // лише рядки з beer_id > afterBeerId; undefined = як сьогодні

// adjudicate-skill.ts — вхід і відповідь
input: { issue: number; limit?: number; afterBeerId?: number }
data:  { verdictId, issue, probedAt, tally, summary, rowsTotal: number, probed: number, nextAfterBeerId: number | null, budgetRemaining: BudgetRemaining }
// search-skill.ts — data-частина дістає budgetRemaining: BudgetRemaining
```

**Поведінка:**
- Правила бюджету (`total = used.search + used.adjudicate`): клас `search` має місце, коли `used.search < daily − adjudicateReserve` **і** `total < daily`; клас `adjudicate` — коли `total < daily`. `remaining` = `{ search: max(0, min(daily − reserve − used.search, daily − total)), adjudicate: max(0, daily − total) }`. Усі чинні правила про день, зіпсований файл, дату з майбутнього, атомарний запис і «спершу запис, потім запит» лишаються; файл старої форми (`used` — число) читається як зіпсований.
- `env`: `DATA_AGENT_ADJUDICATE_RESERVE` мусить бути меншим за денний ліміт — перевірка на рівні схеми (`superRefine`), шлях помилки `['DATA_AGENT_ADJUDICATE_RESERVE']`.
- Шлюз: `forClass(cls)` повертає обгортку з тією самою чергою, паузою й запобіжниками, але списує з названого класу. Skill `search` бере `forClass('search')`, `adjudicate` — `forClass('adjudicate')` і для пошуку, і для канарки.
- `probeIssueRows` з `afterBeerId`: у запит рядків додається `AND b.id > ?`; порядок `ORDER BY b.id` і `limit` — як є. Без параметра SQL і результат побайтово ті самі (тест на наявному наборі).
- `adjudicate`: до будь-якого звернення в Untappd рахує `allowed = floor((remaining.adjudicate − 2) / CALLS_PER_ROW)`; `allowed < 1` → відмова `budget_exhausted`, бюджет не чіпано. Фактичний ліміт рядків — `min(input.limit ?? 200, allowed)`. `rowsTotal` — кількість рядків issue з `beer_id > (afterBeerId ?? 0)`, які проба взяла б без ліміту (той самий фільтр, що в `probeIssueRows`; порахуй окремим запитом лише на читання в skill-і й покрий тестом, що він узгоджений із тим, що проба справді бере); `probed` — скільки вердиктів у файлі; `nextAfterBeerId` — найбільший `beer_id` серед опрацьованих, якщо `probed < rowsTotal`, інакше `null`. `budgetRemaining` — після прогону.
- `search`: data-частина `{ results | beers, budgetRemaining }`; клієнтська схема в `remote-search.ts` це приймає і далі повертає лише `results`/мапу.

**Тести (мінімум, точні асерти):**
- бюджет: при `daily 10, reserve 3` клас `search` дістає рівно 7 слотів, восьмий — відмова, а `adjudicate` після цього ще 3; `adjudicate` може взяти всі 10, якщо `search` нічого не брав; `search` відмовлено, коли `total = daily`, хоч власна квота не вичерпана; `remaining` у кожному з цих станів — точні пари чисел; точний вміст файла після одного `search` і одного `adjudicate`; файл старої форми → обидва класи відмовлені, причина `corrupt`; рестарт зберігає обидва лічильники.
- env: типові 90 і 8; резерв, рівний ліміту, відхилено зі шляхом; резерв `ліміт − 1` прийнято; межі `CALLS_PER_ROW` (0 відхилено, 1 і 50 прийнято, 51 відхилено); єдиний тест-пін списку ключів оновлено.
- шлюз: два класи ділять одну чергу й паузу (два виклики різних класів ідуть послідовно, `sleep` — рівно один раз із `pauseMs`); власний запобіжник спільний; відмова класу `search` не списує з `adjudicate`.
- `probeIssueRows`: без `afterBeerId` — ті самі вердикти, що й до зміни (наявні тести не правляться); з `afterBeerId` рівним id першого рядка — лише решта; з id останнього — порожній файл вердиктів і статус, який проба вже повертає для issue без рядків.
- `adjudicate`: `remaining.adjudicate = 17`, `CALLS_PER_ROW 8` → `allowed = 1`: з трьох рядків опрацьовано один, `rowsTotal 3`, `probed 1`, `nextAfterBeerId` = його id; другий виклик з цим курсором бере наступний; `remaining.adjudicate = 9` → відмова `budget_exhausted`, upstream не викликано, файл бюджету не змінився; усі рядки вміщаються → `nextAfterBeerId: null`; `budgetRemaining` у відповіді дорівнює тому, що лишилось у файлі (точні числа).
- `search`: `budgetRemaining` у data-частині — точна пара; `createRemoteSearch` повертає ті самі результати, що й раніше.

- [ ] Тести → реалізація → фокусні тести → повний гейт → коміт `feat(data-agent): budget split by class with a reserve for adjudicate; adjudicate pages by cursor within what it can afford`.

---

### Task 2: Обмежені пам'ять, диск і час

**Files:**
- Create: `src/data-agent/task-store.ts`
- Modify: `src/data-agent/server.ts`, `src/data-agent/start.ts`, `src/data-agent/verdict-store.ts`, `src/data-agent/skills/snapshot-skill.ts`, `src/data-agent/skills/registry.ts`, `scripts/data-agent-client/client.ts`, `scripts/data-agent-client/remote-search.ts`
- Test: поруч із кожним

**Interfaces — Produces:**

```ts
// task-store.ts
export function createBoundedTaskStore(opts: { ttlMs: number; maxTasks: number; now?: () => number }): TaskStore; // TaskStore — інтерфейс SDK
// verdict-store.ts
export function sweepVerdictDir(stateDir: string, now: Date, maxAgeMs: number): string[]; // імена видалених
// client.ts
export interface DataAgentClient { runSkill(payload, opts?): Promise<SkillResult>; downloadFile(url): Promise<Buffer> }
export function createDataAgentClient(baseUrl: string, token: string): DataAgentClient; // один SDK-клієнт на екземпляр, картка читається один раз
```

**Поведінка:**
- Сховище задач: задача в кінцевому стані (COMPLETED, FAILED, REJECTED, CANCELED) живе `ttlMs` (типово 15 хв) від моменту, коли стала кінцевою; понад `maxTasks` (типово 500) витісняються спершу найстаріші кінцеві, і лише коли кінцевих немає — найстаріші незавершені. Чистка — під час `save`/`load`, без таймерів. `load` витісненої чи простроченої задачі повертає те саме, що SDK-сховище для невідомої. Прочитай інтерфейс `TaskStore` і поведінку `InMemoryTaskStore` у `node_modules/@a2a-js/sdk` і відтвори контракт.
- Таймаут upstream: `start.ts` передає в `createAlgoliaSearch` `fetchImpl`, який додає `AbortSignal.timeout(15_000)` до кожного запиту (з'єднуючи з наявним сигналом, якщо він є). Перевір у `src/sources/untappd/algolia.ts`, що параметр `fetchImpl` існує й використовується для обох спроб (напряму й через проксі); якщо для проксі клієнт будує запит іншим шляхом — зупинись і доповідай. Таймаут — звичайна помилка: рахується власним запобіжником шлюзу.
- Вердикти: `sweepVerdictDir` видаляє по одному файли `*.json.tmp` і `*.json`, старші за `maxAgeMs` (типово 7 діб; вікно свіжості `apply` — 4 години, тож старіший файл застосувати не можна). Викликається на старті до `listen` і після кожного `save`.
- Зліпки: ретенція лишає три найновіші **і** будь-який файл, молодший за 15 хвилин (повільний клієнт устигає завантажити).
- Реєстр: після кожного виклику — один структурований рядок логу `{ skill, outcome: 'completed' | 'refused' | 'failed', reason?, ms }`.
- Клієнт: `createDataAgentClient` створює `ClientFactory` і читає картку один раз; `runSkill(baseUrl, token, …)` і `downloadFile(baseUrl, url, token)` лишаються тонкими обгортками для сумісності викликів у `cli.ts`; `remoteSearchFor` тримає один клієнт на екземпляр. Прив'язка токена до origin, `redirect: 'error'`, дедлайн, перевірки метаданих — без змін.

**Тести (мінімум):**
- сховище задач (фейковий годинник): кінцева задача читається до `ttlMs − 1` і зникає на `ttlMs`; незавершена не зникає за часом; при `maxTasks: 2` третя кінцева витісняє найстарішу кінцеву, а незавершена лишається; коли всі три незавершені — витісняється найстаріша; перезапис тієї самої задачі не дублює її в обліку.
- сервер: після `maxTasks + 1` відхилених викликів найперша задача невідома клієнтові, остання — відома (через справжній сервер із `maxTasks: 2`).
- таймаут: `fetchImpl`, зібраний у `start.ts` (винеси збирання в чисту функцію), на запит, що не відповідає, відхиляється помилкою з `name` `TimeoutError` — перевір без справжнього очікування: функція приймає `timeoutMs` як параметр, тест дає 1 мс і локальний сервер, що не відповідає; це єдиний тест, якому дозволено справжній таймер, і він мусить завершуватись за одиниці мілісекунд.
- вердикти: sweep на теці з файлом віком 7 діб + 1 мс, файлом віком 7 діб − 1 мс і `.tmp` повертає рівно два імені (точний перелік, що лишилось); `save` запускає sweep.
- зліпки: чотири файли, з яких найстаріший молодший за 15 хв, — усі чотири на місці; той самий набір із найстарішим віком 16 хв — три.
- реєстр: лог-шпигун отримує рівно один запис на виклик із точними полями для успіху, відмови й винятку (`ms` — з ін'єктованого годинника).
- клієнт: два `runSkill` одного `DataAgentClient` — картку запитано один раз (лічильник запитів на тестовому сервері); усі наявні тести клієнта проходять без правки очікувань.

- [ ] Тести → реалізація → фокусні тести → повний гейт → коміт `feat(data-agent): bounded task store, upstream timeout, verdict and snapshot retention, one client per process`.

---

### Task 3: CLI на всі skills

**Files:**
- Modify: `scripts/data-agent-client/cli.ts`, `scripts/data-agent-client/cli.test.ts`

**Interfaces — Produces:**

```
npm run data-agent -- snapshot --out <file>
npm run data-agent -- search --query <text>
npm run data-agent -- hydrate --bids <n,n,…>
npm run data-agent -- adjudicate --issue <n> [--limit <n>] [--after-beer-id <n>]
npm run data-agent -- closeout --issue <n>
```

- Stdout — один рядок JSON: для успіху — data-частина skill-а як є (для `snapshot` — наявний звіт); для відмови — `{"refused":"<причина>"}`.
- Коди виходу: `0` успіх; `1` збій виконання (мережа, `skill failed`, зіпсована відповідь, дедлайн); `2` помилка використання чи конфігурації; `10` `invalid_input`; `11` `busy`; `12` `circuit_open`; `13` `budget_exhausted`; `14` `canary_failed`. Відповідність «причина → код» — одна таблиця в коді, зафіксована рівно одним тестом.
- Розбір аргументів суворий: невідома команда, невідомий прапорець, повтор прапорця, нечислове чи недодатне число, порожній `--query`, порожній або з повторами `--bids`, більше 50 bid → usage (код 2) до будь-якого запиту. Текст usage перелічує всі п'ять команд.
- `main` використовує один `createDataAgentClient` на процес.

**Тести (мінімум):** таблиця розбору (по рядку на кожну команду й на кожну відмову вище); успіх кожної команди друкує data-частину без змін (фейковий клієнт); кожна з п'яти причин відмови дає свій код і точний JSON; `skill failed` → код 1 і нічого в stdout; єдиний тест таблиці кодів.

- [ ] Тести → реалізація → фокусні тести → повний гейт → коміт `feat(data-agent): client CLI covers search, hydrate, adjudicate and closeout with an exit code per refusal`.

---

### Task 4: `replay:links` і `replay:diff`

**Files:**
- Create: `scripts/replay/links.ts`, `scripts/replay/diff.ts`, `scripts/replay/cli.ts`
- Modify: `src/jobs/refresh-ontap.ts` (експортувати наявну `listBeerCatalog`; більше нічого), `package.json` (скрипти `replay:links`, `replay:diff`), `tsconfig.scripts.json`
- Test: `scripts/replay/links.test.ts`, `scripts/replay/diff.test.ts`, `scripts/replay/cli.test.ts`

**Interfaces — Produces:**

```ts
// links.ts
export interface LinksReplay {
  snapshotSha256: string; snapshotSchemaVersion: number; codeSchemaHead: number;
  counts: { replayed: number; pinned: number; noTapRow: number; emptyRef: number };
  results: Record<string, number | 'drop' | null>;   // ключ — match_links.id
}
export function replayLinks(snapshotPath: string): Promise<LinksReplay>;
// diff.ts
export interface LinksDiff { compared: number; changed: { id: string; before: number | 'drop' | null; after: number | 'drop' | null }[]; onlyInBefore: string[]; onlyInAfter: string[] }
export function diffLinks(before: LinksReplay, after: LinksReplay): LinksDiff;
```

```
npm run replay:links -- --snapshot <file> --out <file>
npm run replay:diff  -- --before <file> --after <file>
```

**Поведінка:**
- `replayLinks` відкриває зліпок `readonly`, **не мігрує його** й нічого в нього не пише. Каталог — тим самим запитом, що й прод (`listBeerCatalog` з `refresh-ontap.ts`, тепер експортована), підготовка — `prepareCatalogChunked`. Для кожного рядка `match_links`: `reviewed_by_user = 1` → `pinned`; немає рядка крана з такою парою (`beer_ref`, `coalesce(brewery_ref,'')`) → `noTapRow`; `isOntapEmptyTapRef` → `emptyRef`; інакше — рівно той ланцюжок, що в `refresh-ontap.ts` (прочитай рядки навколо виклику `matchPrepared` там і повтори виклики, не логіку): `resolveTapIdentity` → `'drop'` або `matchPrepared({ brewery, name, abv, style }, prepared)` з `abv`/`style` **найновішого** рядка крана цієї пари (найбільший `taps.id`), далі `findActiveDispositionForBeer` → id пива або `null`. Найновіші рядки кранів діставай одним запитом з групуванням, не підзапитом на рядок (проба з підзапитами тривала 25 с на 3 916 лінках).
- Вивід детермінований: два прогони на одному зліпку й одному дереві дають побайтово однаковий файл (ключі `results` відсортовані чисельно; жодних часових позначок). `snapshotSha256` — sha256 файла зліпка; `codeSchemaHead` — голова міграцій цього дерева (`migrate` на базі в пам'яті, далі `MAX(version)`).
- `diffLinks` відмовляється порівнювати результати з різних зліпків: `replay: the two files come from different snapshots` (кидає). Інакше — перелік змін, відсортований за id.
- CLI `replay:links`: пише файл атомарно, у stdout — один рядок JSON `{ counts, snapshotSchemaVersion, codeSchemaHead, schemaMismatch: boolean }`. `schemaMismatch` — лише прапорець: реплей іде далі, бо матчер читає стабільні колонки; якщо код гілки не може виконати запит на старішій схемі, помилка SQL виходить як є (код 1).
- CLI `replay:diff`: stdout — один рядок JSON `{ compared, changed: <кількість>, onlyInBefore: <кількість>, onlyInAfter: <кількість> }`, повний перелік — у stderr по рядку на зміну; код `0`, коли змін немає, `3` — коли є, `2` — usage, `1` — збій.
- Експорт `listBeerCatalog` — єдина зміна коду бота в цій задачі.

**Тести (мінімум):**
- `links.test.ts` (джерело — БД з `migrate`, зліпок — через `buildSnapshot`, тобто тест іде тим самим шляхом, що й прод): лінк на пиво, яке матчер знаходить, → його id; лінк, чию пару матчер не знаходить, → `null`; закріплений лінк рахується в `pinned` і відсутній у `results`; лінк без рядка крана → `noTapRow`; порожній ref → `emptyRef`; пара, яку `resolveTapIdentity` відкидає, → `'drop'` (візьми вхід із наявних тестів `identity`); з двох рядків крана однієї пари береться `abv` новішого (сконструюй випадок, де старе `abv` дає інший результат матчера); пиво з активним рішенням про неактивність → `null`; два прогони дають рівні об'єкти **і** побайтово рівні файли; зліпок після прогону побайтово той самий; `snapshotSha256` дорівнює sha256 файла.
- `diff.test.ts`: однакові — `changed: []`; одна зміна `5 → null` — точний запис; ключ лише в одному — у відповідному списку; різні `snapshotSha256` — точний текст помилки.
- `cli.test.ts`: розбір аргументів; коди виходу 0/3/2; stdout — рівно один рядок JSON.
- Мутація у звіті: тимчасово зіпсуй матчер (наприклад, `ABV_TOLERANCE`) і покажи, що `replay:diff` двох прогонів на одному зліпку (до й після мутації) дає ненульовий `changed`.

- [ ] Тести → реалізація → фокусні тести → мутація → жива перевірка контролером (не виконавцем): справжній зліпок, два прогони, час і лічильники → повний гейт → коміт `feat(replay): replay:links answers every replayable tap link from a snapshot; replay:diff compares two trees`.

---

## Після обв'язки Б

Наскрізне рев'ю читає гілку від голови обв'язки А і відповідає: чи може клас `search` за будь-якої послідовності з'їсти резерв `adjudicate`; чи може `adjudicate` частинами пропустити або двічі опрацювати рядок, коли рядки зникають між сторінками; чи обмежена пам'ять сервісу за викликача, що зациклився; чи `replay:links` справді повторює прод-ланцюжок, а не його копію; чи лишились адитивні зміни коду бота без зміни поведінки.
