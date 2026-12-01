# Triage fixer, стадія 1 — обв'язка А: реєстр skills, зліпок поза циклом подій, `search`, `adjudicate`, `closeout`

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Data-agent дістає решту skills стадії 1 — `search`, `adjudicate`, `closeout` — на каркасі, який уміє відмовляти з причиною, не блокує цикл подій і структурно не може дотягнутися до запису в БД; клієнт у репо дає `BeerSearch` поверх `search`.

**Architecture:** Skills переїжджають із замикання в `server.ts` у реєстр із zod-схемою входу, лімітом одночасності й результатом «виконано або відмова з причиною зі списку сервера». Побудова зліпка стає кооперативно-асинхронною на власному з'єднанні лише на читання. `search` — єдина точка виходу в Untappd, із денним бюджетом у файлі; `adjudicate` ходить в Untappd тільки через неї.

**Tech Stack:** як у ядрі (Node 24, TypeScript CommonJS, better-sqlite3, zod, pino, `@a2a-js/sdk` 1.3.0, Express 5, Vitest).

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§2.2, §5, §7, §8).

**Вхід із ядра:** `docs/superpowers/plans/2026-12/2026-12-01-triage-fixer-core.md`; наскрізне рев'ю ядра — журнал `.superpowers/sdd/2026-12-01-triage-fixer-core/progress.md` (рядки «Final review», «minor (deferred → harness plan)») і `final-review-fix-wave.md` (розділ «Explicitly NOT in this wave»).

Це **обв'язка А**. Обв'язка Б (окремий план після наскрізного рев'ю А): `replay:links`, `replay:issue`, юніт systemd і `deploy.sh`, `docs/agent/`, `spec.md`, поправка до §6 спеки.

## Global Constraints

- Тести лише через `npm test -- <шляхи>`; `WBB_TEST_TMPDIR` не задавати. Гейт після кожної задачі: `npm test && npm run typecheck && npm run build`.
- Стандарти тестів — п. 5 блоку detent: точні асерти, жодної умовної логіки (таблиця `test.each` з літеральними рядками дозволена), жодних `sleep`, жодних тавтологій, межі й помилки покриті, очікуване значення не обчислюється логікою продакшну; глобальне значення фіксує рівно один тест.
- Жоден модуль, досяжний з `src/data-agent/index.ts`, не імпортує `src/config/env.ts` у рантаймі й не викликає `openDb`. До `bot.db` — лише `openReadOnlyDb`.
- Data-agent нічого не пише в `bot.db` і в запобіжник Untappd (`isCircuitOpen` — єдиний дозволений примітив; `createPersistentCircuitBreaker` заборонений: його `canAttempt` видаляє рядки стану).
- Текст, який повертається викликачеві в статусі задачі, — лише з фіксованого набору: `started`, `done`, `unknown skill`, `skill failed: <id skill-а>`, `refused: <причина зі списку>`. Тексту запиту, шляхів і повідомлень винятків у відповіді немає.
- Причини відмови — закритий список: `invalid_input`, `busy`, `circuit_open`, `budget_exhausted`, `canary_failed`.
- Синхронна робота довша за ~50 мс у циклі подій заборонена; довга робота віддає керування (`setImmediate`) або стрімиться.
- Єдиний вихід в Untappd — модуль `untappd-gate` (Task 3). `adjudicate` ходить лише через нього.
- Рекурсивних видалень немає; файли прибираються по одному `unlinkSync`.
- Коміти закінчуються рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Файли

| Файл | Відповідальність |
|---|---|
| `src/data-agent/skills/refusal.ts` | закритий список причин відмови, формат і розбір тексту `refused: …` |
| `src/data-agent/skills/registry.ts` | `SkillDef`, `SkillOutcome`, `runSkillDef`: валідація входу, ліміт одночасності |
| `src/data-agent/import-graph.test.ts` | структурний запобіжник: граф імпортів сервісу не досягає `loadEnv`/`openDb` |
| `src/data-agent/snapshot.ts` | `buildSnapshot` стає асинхронним і кооперативним |
| `src/data-agent/skills/snapshot-skill.ts` | стрімовий gzip і sha256, власне з'єднання, прибирання сміття на старті |
| `src/data-agent/untappd-gate.ts` | бюджет, пауза, лічильник помилок, читання запобіжника; віддає `BeerSearch` |
| `src/data-agent/search-budget.ts` | денний лічильник у файлі, атомарний запис |
| `src/data-agent/skills/search-skill.ts` | skill `search` (операції `search`, `hydrate`) |
| `src/data-agent/verdict-store.ts` | файли вердиктів за `verdict_id` |
| `src/data-agent/skills/adjudicate-skill.ts` | skill `adjudicate` |
| `src/data-agent/skills/closeout-skill.ts` | skill `closeout` |
| `scripts/data-agent-client/remote-search.ts` | `BeerSearch` поверх skill-а `search` |

---

### Task 1: Реєстр skills, відмови з причиною, запобіжник графа імпортів

**Files:**
- Create: `src/data-agent/skills/refusal.ts`, `src/data-agent/skills/registry.ts`, `src/data-agent/import-graph.test.ts`
- Modify: `src/data-agent/server.ts`, `scripts/data-agent-client/client.ts`
- Test: `src/data-agent/skills/refusal.test.ts`, `src/data-agent/skills/registry.test.ts`, наявні `src/data-agent/server.test.ts`, `scripts/data-agent-client/client.test.ts`, `client-task.test.ts`

**Interfaces — Produces:**

```ts
// refusal.ts
export const REFUSAL_REASONS = ['invalid_input', 'busy', 'circuit_open', 'budget_exhausted', 'canary_failed'] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];
export function refusalText(reason: RefusalReason): string;          // `refused: ${reason}`
export function parseRefusal(text: string | undefined): RefusalReason | null; // exact match only

// registry.ts
export type SkillPart = /* the SDK's Part type as used by server.ts today */;
export type SkillOutcome = { kind: 'completed'; parts: SkillPart[] } | { kind: 'refused'; reason: RefusalReason };
export interface SkillContext { log: pino.Logger }
export interface SkillDef<I> {
  id: string;
  input: z.ZodType<I>;        // validated against the request object WITHOUT its `skill` key
  maxConcurrent: number;      // >= 1
  run(input: I, ctx: SkillContext): Promise<SkillOutcome>;
}
export interface SkillRegistry {
  ids(): string[];
  dispatch(request: Record<string, unknown>, ctx: SkillContext): Promise<SkillOutcome | { kind: 'unknown' }>;
}
export function createSkillRegistry(defs: SkillDef<any>[]): SkillRegistry;

// client.ts — SkillResult gains
refusal?: RefusalReason;   // set when the final state is TASK_STATE_REJECTED and the status text parses
```

**Поведінка:**
- `createSkillRegistry` відмовляється від двох визначень з однаковим `id` (кидає `skill registry: duplicate id <id>`) і від `maxConcurrent < 1`.
- `dispatch`: `skill` не рядок або не власний ключ реєстру → `{ kind: 'unknown' }`. Вхід не проходить zod → `refused: invalid_input` (деталі zod — лише в лог). Уже біжить `maxConcurrent` викликів цього skill-а → `refused: busy`, без черги. Лічильник одночасності зменшується і після успіху, і після винятку.
- `server.ts`: замикання `skills` зникає; `createDataAgentApp` бере `skills: SkillDef<any>[]` із залежностей (типово — лише `snapshot`, зібраний у `start.ts`). `unknown` → `TASK_STATE_REJECTED` з текстом `unknown skill`; відмова → `TASK_STATE_REJECTED` з `refusalText(reason)`; виняток із `run` → `TASK_STATE_FAILED` з `skill failed: <id>`. Картка агента перелічує `registry.ids()`.
- Клієнт: `SkillResult.refusal` заповнюється через `parseRefusal(message)`; `unknown skill` лишається без `refusal`.
- Це рефакторинг ядра без зміни поведінки для `snapshot`: наявні тести сервера й клієнта проходять без правки очікувань, крім місць, де тест сам збирає `DataAgentDeps`.

**Тести (мінімум, кожен — точний асерт):**
- `refusal.test.ts`: `refusalText('busy')` = `'refused: busy'`; `parseRefusal` повертає причину для кожного з п'яти текстів (таблиця); `null` для `'refused: nope'`, `'refused: busy '` (пробіл), `'Refused: busy'`, `undefined`, `'unknown skill'`.
- `registry.test.ts`: невідомий id; `constructor` як id; `skill` — число; вхід із зайвим полем при `z.strictObject` → `invalid_input`; другий одночасний виклик при `maxConcurrent: 1` → `busy`, а після завершення першого третій виконується (керований проміс, без `sleep`); лічильник звільняється після винятку з `run`; дублікат id і `maxConcurrent: 0` кидають точний текст.
- `client.test.ts`: тестовий skill, що відмовляє `budget_exhausted`, дає `SkillResult` рівно `{ state: 'TASK_STATE_REJECTED', data: [], files: [], message: 'refused: budget_exhausted', refusal: 'budget_exhausted' }`; тестовий skill, що кидає, дає `skill failed: <id>` і не має `refusal`.
- `import-graph.test.ts`: обходить рантайм-імпорти від `src/data-agent/index.ts` (розбір `import … from '…'`/`require('…')` у вихідних `.ts`, **без** `import type`, лише відносні шляхи, транзитивно) і стверджує: множина досягнутих файлів не містить `src/config/env.ts`; жоден досягнутий файл під `src/data-agent/` не містить виклику `openDb(`; у досягнутих файлах під `src/data-agent/` рядок `new Database(` трапляється рівно у двох файлах — `db.ts` і `snapshot.ts`. Тест мусить падати на навмисне додавання `import { loadEnv } from '../config/env'` у `server.ts` — покажи це мутацією у звіті.

- [ ] Тести, що падають → реалізація → фокусні тести → мутація для `import-graph.test.ts` → повний гейт → коміт `refactor(data-agent): skill registry with typed refusals; import-graph guard`.

---

### Task 2: Зліпок поза циклом подій

**Files:**
- Modify: `src/data-agent/snapshot.ts`, `src/data-agent/skills/snapshot-skill.ts`, `src/data-agent/start.ts`, `src/data-agent/server.ts` (лише збирання залежностей), `scripts/data-agent-client/client.ts`, `scripts/data-agent-client/cli.ts`
- Test: наявні `snapshot.test.ts`, `snapshot-skill.test.ts`, `client.test.ts`, `cli.test.ts`, `start.test.ts`

**Interfaces — Produces:**

```ts
// snapshot.ts
export function buildSnapshot(src: DB, outPath: string, allowlist?: SnapshotAllowlist, opts?: { yieldEvery?: number }): Promise<SnapshotReport>;
// snapshot-skill.ts
export function createSnapshotFile(openSource: () => DB, stateDir: string, keep?: number): Promise<SnapshotFile>;
export function sweepSnapshotDir(stateDir: string): string[];   // names removed
export function snapshotSkill(deps: { openSource: () => DB; stateDir: string; publicUrl: string }): SkillDef<Record<string, never>>;
// client.ts — each entry of SkillResult.files gains
schemaVersion?: number; tables?: Record<string, number>;
// cli.ts — the JSON report gains
schemaVersion: number;
```

**Поведінка:**
- `buildSnapshot` тримає одну читальну транзакцію на **власному** з'єднанні викликача (`BEGIN` … `COMMIT`/`ROLLBACK` через `exec`, бо синхронна `transaction()` не може віддавати керування) і віддає керування через `setImmediate` кожні `yieldEvery` рядків (типово 2000). Перевірка-перед-записом, tmp+rename, прибирання після збою, тексти помилок, семантика `replace` — без змін; усі наявні тести проходять, ставши `async`.
- `createSnapshotFile` відкриває джерело через `openSource()` (у проді — `() => openReadOnlyDb(env.DATABASE_PATH)`), закриває його в `finally`; gzip і sha256 рахує стрімом (`createReadStream` → `createGzip` → `createWriteStream`, хеш — окремим проходом по готовому файлу або `Transform`-ом), без `readFileSync` цілого файлу. Запис лишається атомарним (`.db.gz.tmp` → rename), ретенція — як є.
- `snapshotSkill` має `maxConcurrent: 1` (другий виклик під час побудови → `refused: busy`) і схему входу `z.strictObject({})`.
- `sweepSnapshotDir` прибирає в `<stateDir>/snapshots/` файли, що закінчуються на `.db`, `.db.tmp`, `.db.gz.tmp` (сліди аварії), по одному; `*.db.gz` не чіпає. `startDataAgent` викликає його до `listen`.
- Клієнт пропускає `schemaVersion` і `tables` з метаданих файлової частини (перевірка типів: ціле ≥ 1; об'єкт рядок→невід'ємне ціле; інакше поля відсутні), CLI друкує `schemaVersion` і відмовляє `data-agent: snapshot without a schema version`, якщо його немає.

**Тести (мінімум):**
- `snapshot.test.ts`: усі наявні, переведені на `await`; новий — під час побудови цикл подій живий: тест запускає `buildSnapshot` з `yieldEvery: 1` на джерелі з трьома рядками й лічить, скільки разів устиг виконатися `setImmediate`-зворотний виклик, зареєстрований тестом до старту (точне очікуване число визнач із реалізації й зафіксуй; мутація «не віддавати керування» мусить дати 0); новий — рядок, доданий у джерело **іншим** з'єднанням після старту побудови, у зліпок не потрапляє (файлова БД, два з'єднання, керована точка паузи через `yieldEvery`).
- `snapshot-skill.test.ts`: наявні; `sweepSnapshotDir` на теці з `a.db`, `b.db.tmp`, `c.db.gz.tmp`, `d.db.gz` повертає рівно три імені й лишає `['d.db.gz']`; на неіснуючій теці повертає `[]`; джерело закрите після успіху й після збою (обгортка-лічильник над `openSource`).
- `client.test.ts`: другий `snapshot`, запущений, поки перший ще будується, отримує `refusal: 'busy'` (керована пауза через ін'єкцію повільного `openSource`, без `sleep`); `/healthz` відповідає 200, поки побудова триває.
- `cli.test.ts`: звіт містить `schemaVersion`; відсутній `schemaVersion` → точний текст помилки й нічого не записано.

- [ ] Тести → реалізація → фокусні тести → мутація «без yield» → повний гейт → коміт `feat(data-agent): snapshot built off the event loop on its own read-only connection`.

---

### Task 3: `untappd-gate`, бюджет, skill `search`, клієнтський `BeerSearch`

**Files:**
- Create: `src/data-agent/search-budget.ts`, `src/data-agent/untappd-gate.ts`, `src/data-agent/skills/search-skill.ts`, `scripts/data-agent-client/remote-search.ts`
- Modify: `src/data-agent/env.ts`, `src/data-agent/start.ts`, `tsconfig.scripts.json`
- Test: по одному файлу тестів на кожен новий модуль; `env.test.ts`

**Interfaces — Produces:**

```ts
// env.ts — нові ключі (і єдиний тест-пін списку ключів оновлюється)
WEBSHARE_PROXY?: string; UNTAPPD_ALGOLIA_APP_ID?: string; UNTAPPD_ALGOLIA_SEARCH_KEY?: string;
DATA_AGENT_SEARCH_DAILY_LIMIT: number;  // default 300, int, 1..5000
DATA_AGENT_SEARCH_PAUSE_MS: number;     // default 500, int, 0..10000

// search-budget.ts
export interface SearchBudget { tryConsume(now: Date): boolean; used(now: Date): number }
export function createSearchBudget(stateDir: string, dailyLimit: number): SearchBudget;
// файл <stateDir>/search-budget.json = {"day":"YYYY-MM-DD","used":N}, день — UTC

// untappd-gate.ts
export type GateRefusal = 'circuit_open' | 'budget_exhausted';
export class GateRefused extends Error { constructor(readonly reason: GateRefusal) }
export interface UntappdGate { search: BeerSearch /* search + hydrateByBid */ }
export function createUntappdGate(deps: {
  upstream: BeerSearch; db: DB; budget: SearchBudget; pauseMs: number;
  now?: () => Date; sleep?: (ms: number) => Promise<void>;
}): UntappdGate;

// search-skill.ts
export function searchSkill(deps: { gate: UntappdGate }): SkillDef<SearchInput>;
// SearchInput = { op: 'search'; query: string } | { op: 'hydrate'; bids: number[] }

// remote-search.ts
export function createRemoteSearch(call: (payload: Record<string, unknown>) => Promise<SkillResult>): BeerSearch;
```

**Поведінка:**
- `createSearchBudget.tryConsume`: читає файл, якщо день інший або файла немає — починає з нуля; якщо `used >= dailyLimit` → `false` без запису; інакше **спершу** пише `used + 1` атомарно (tmp+rename) і повертає `true`. Усе синхронно в одному виклику, тож дві одночасні задачі не витратять один слот двічі. Зіпсований файл (не JSON, не та форма) читається як вичерпаний бюджет на сьогодні: `tryConsume` → `false`, `used` → `dailyLimit` (відмова безпечніша за необмежений пошук), і про це пишеться в лог викликачем.
- `createUntappdGate`: кожен виклик `search`/`hydrateByBid` іде через одну послідовну чергу (проміс-ланцюжок). Порядок перевірок перед зверненням до `upstream`: (1) `isCircuitOpen(db, 'untappd_circuit_open_until', now)` → `GateRefused('circuit_open')`; (2) власний запобіжник: після 3 помилок `upstream` підряд наступні 15 хвилин → `GateRefused('circuit_open')`; успіх обнуляє лічильник; (3) `budget.tryConsume(now)` хибний → `GateRefused('budget_exhausted')`; (4) пауза `pauseMs` від завершення попереднього звернення (через ін'єктований `sleep`); (5) звернення. Відмова бюджет не витрачає й паузи не чекає. Помилка `upstream` прокидається далі як є (бюджет уже витрачено — це навмисно: рахуємо спроби).
- `searchSkill`: схема входу — `z.discriminatedUnion('op', …)` зі `strictObject`; `query` — 1..200 символів після `trim`; `bids` — 1..50 додатних цілих без повторів. `GateRefused` → відмова з тією самою причиною; інша помилка → виняток (сервер відповість `skill failed: search`). Вихід — одна data-частина: `{ results: SearchResult[] }` або `{ beers: Array<[number, HydratedBeer | null]> }` (пари, бо «bid відсутній у мапі» і «bid = null» — різні факти за #616; відсутній bid у масив не потрапляє). `maxConcurrent: 4`.
- `start.ts` збирає `upstream = createAlgoliaSearch({ appId: env.UNTAPPD_ALGOLIA_APP_ID ?? ALGOLIA_DEFAULTS.appId, searchKey: env.UNTAPPD_ALGOLIA_SEARCH_KEY ?? ALGOLIA_DEFAULTS.searchKey, proxyUrl: env.WEBSHARE_PROXY })` — як `scripts/adjudicate-runner.ts`; `refreshKeys` не підключається (той самий аргумент, що в #576).
- `createRemoteSearch`: `search(query)` викликає skill; `TASK_STATE_COMPLETED` → `results`; відмова → `Error('data-agent: search refused: <reason>')`; будь-який інший стан → `Error('data-agent: search ended as <state>')`. `hydrateByBid` збирає `Map` з пар. Форму відповіді перевіряє zod-схемою; невідповідність → `Error('data-agent: malformed search response')`. Жодна з цих помилок не є `HttpError`, тож `lookupBeer` трактує їх як `transient`, а не як «не знайдено» чи «заблоковано» — перевір це, прочитавши `src/domain/untappd-lookup.ts`, і зафіксуй тестом на `lookupBeer` з таким `search`.

**Тести (мінімум):**
- `search-budget.test.ts`: перший виклик пише `{"day":"2026-12-02","used":1}` (точний вміст файла); ліміт 2: `true, true, false`, і файл після третього — `used: 2`; новий день обнуляє; межа доби UTC (`23:59:59Z` і `00:00:00Z`); новий екземпляр на тій самій теці бачить витрачене (рестарт); зіпсований файл → `false` і `used = limit`; після `tryConsume` у теці немає `.tmp`.
- `untappd-gate.test.ts` (фейковий `upstream`, фейковий годинник, `sleep`-шпигун): розімкнений спільний запобіжник (рядок у `job_state` на файловій/пам'ятній БД через наявні функції сховища) → `GateRefused('circuit_open')`, `upstream` не викликано, бюджет не витрачено; вичерпаний бюджет → `budget_exhausted`, `upstream` не викликано; третя помилка підряд відкриває власний запобіжник, четвертий виклик відмовляє без звернення, через 15 хв + 1 мс звернення знову йде; успіх між помилками обнуляє лічильник; два одночасні виклики виконуються послідовно, і `sleep` викликано рівно з `pauseMs` між ними; **gate нічого не пише в БД** — тест на БД, відкритій `openReadOnlyDb` (будь-який запис кинув би), проганяє успіх, помилку й відмову.
- `search-skill.test.ts`: таблиця відхилених входів → `invalid_input` (порожній `query`, 201 символ, `bids: []`, 51 bid, від'ємний bid, повтор, зайве поле, невідомий `op`); `search` повертає `results` без змін; `hydrate` повертає пари, зберігаючи `null` і пропускаючи відсутні; `GateRefused` стає відмовою; виняток `upstream` прокидається.
- `remote-search.test.ts`: успіх; відмова → точний текст; `TASK_STATE_FAILED` → точний текст; зіпсована відповідь → точний текст; `lookupBeer` з `search`, що кидає відмову, повертає `kind: 'transient'`.
- `client.test.ts`: наскрізно через справжній сервер із фейковим `upstream` — `createRemoteSearch` повертає те, що віддав `upstream`.
- `env.test.ts`: типові значення нових ключів; межі `DATA_AGENT_SEARCH_DAILY_LIMIT` (0 відхилено, 1 прийнято, 5000 прийнято, 5001 відхилено).

- [ ] Тести → реалізація → фокусні тести → `import-graph.test.ts` лишається зеленим (якщо `algolia.ts` тягне `src/config/env.ts` у рантаймі — зупинись і доповідай, не обходь) → повний гейт → коміт `feat(data-agent): search skill behind a budgeted, breaker-aware Untappd gate; remote BeerSearch for the client`.

---

### Task 4: `adjudicate`, `closeout`, сховище вердиктів

**Files:**
- Create: `src/data-agent/verdict-store.ts`, `src/data-agent/skills/adjudicate-skill.ts`, `src/data-agent/skills/closeout-skill.ts`
- Modify: `src/data-agent/start.ts`
- Test: по файлу на модуль; `client.test.ts`

**Interfaces — Produces:**

```ts
// verdict-store.ts
export interface VerdictStore { save(file: VerdictFile): string /* verdict_id, UUID */; load(id: string): VerdictFile | null }
export function createVerdictStore(stateDir: string): VerdictStore;   // <stateDir>/verdicts/<uuid>.json

// adjudicate-skill.ts
export function adjudicateSkill(deps: { db: DB; gate: UntappdGate; store: VerdictStore; log: pino.Logger; now?: () => Date }): SkillDef<{ issue: number; limit?: number }>;
// closeout-skill.ts
export function closeoutSkill(deps: { db: DB }): SkillDef<{ issue: number }>;
```

**Поведінка:**
- `VerdictStore.save` пише атомарно (tmp+rename), id — `randomUUID()`; `load` повертає `null` для не-UUID, для невиданого id і для файла, який не проходить наявний `parseVerdictFile` (`src/jobs/adjudicate-apply.ts`). Стан переживає рестарт (це файли, не пам'ять).
- `adjudicateSkill`: вхід `z.strictObject({ issue: додатне ціле, limit: додатне ціле ≤ 200, необов'язкове })`; `maxConcurrent: 1`. Викликає наявний `probeIssueRows` (`src/jobs/adjudicate-issue-rows.ts`) із: `db` — хендл лише на читання; `breaker` — `{ canAttempt: (now) => !isCircuitOpen(db, 'untappd_circuit_open_until', now), onResult: () => {}, state: 'closed' }`; `lookup: (beer) => lookupBeer({ ...beer, search: gate.search })`; `canary: async () => (await gate.search.search(CANARY_QUERY)).length > 0`. Результати: `circuit_open` → відмова `circuit_open`; `canary_failed` → відмова `canary_failed`; успіх → `store.save(file)` і data-частина `{ verdictId, issue, probedAt, tally: tallyVerdicts(file.verdicts), summary: summarizeProbe(file) }`. Самі вердикти у відповідь **не** йдуть: файл лишається на сервері (спека §2.2). `GateRefused` усередині `lookup` — звичайний виняток для `lookupBeer`, тож рядок стає `inconclusive`, а не `unrescued`; зафіксуй це тестом (вичерпаний посеред прогону бюджет не дає жодного `unrescued`).
- `closeoutSkill`: вхід `z.strictObject({ issue: додатне ціле })`; `maxConcurrent: 4`; повертає звіт наявного `inspectOrphanIssue(db, issue)` (`src/jobs/orphan-closeout.ts`) однією data-частиною, без змін форми. Нічого не пише; у GitHub не ходить.
- `start.ts` реєструє чотири skills: `snapshot`, `search`, `adjudicate`, `closeout`. Картка агента перелічує рівно їх (це глобальне значення фіксує один тест — той, що вже перевіряє список skills картки).

**Тести (мінімум):**
- `verdict-store.test.ts`: `save` → `load` повертає рівний файл; новий екземпляр на тій самій теці читає збережене; не-UUID, невиданий UUID, зіпсований JSON → `null`; після `save` у теці немає `.tmp`.
- `adjudicate-skill.test.ts` (БД з `migrate`, рядки `enrich_failures` з `issue_number`, фейковий `upstream` за gate): рядок, для якого пошук знаходить точний збіг, → `tally.rescued = 1`; рядок без кандидатів → `unrescued = 1`; розімкнений запобіжник → відмова `circuit_open`, у сховищі нічого; канарка порожня → `canary_failed`, у сховищі нічого; бюджет, вичерпаний після канарки, → усі рядки `inconclusive`, жодного `unrescued`; збережений файл проходить `parseVerdictFile`; **прогін на БД, відкритій `openReadOnlyDb`, не кидає** (тобто `probeIssueRows` справді нічого не пише); відхилені входи (`issue: 0`, `limit: 201`, зайве поле) → `invalid_input`; у data-частині немає ключа `verdicts`.
- `closeout-skill.test.ts`: issue без рядків → звіт із порожнім `rows` і тим `ready`, який дає `inspectOrphanIssue` для порожнього набору (прочитай значення з наявного тесту `orphan-closeout`, не обчислюй); issue з одним заблокованим рядком → `state: 'blocked'` і точний `reason`; на БД лише на читання не кидає.
- `client.test.ts`: картка перелічує рівно `['adjudicate', 'closeout', 'search', 'snapshot']` (відсортовано); `adjudicate` наскрізно повертає `verdictId` у форматі UUID, і файл із таким id є в теці стану.
- `import-graph.test.ts` лишається зеленим.

- [ ] Тести → реалізація → фокусні тести → повний гейт → коміт `feat(data-agent): adjudicate and closeout skills; durable verdict store`.

---

## Після обв'язки А

Наскрізне рев'ю читає гілку від `cd1a0409` і відповідає: чи є шлях в Untappd повз `untappd-gate`; чи може викликач змусити сервіс витратити більше за денний ліміт (рестарти, одночасність, зіпсований файл); чи може відмова або збій перетворитися на вердикт `unrescued`; чи лишився граф імпортів чистим; що з відкладеного в ядрі (`progress.md` ядра) ця обв'язка закрила, а що переходить в обв'язку Б.
