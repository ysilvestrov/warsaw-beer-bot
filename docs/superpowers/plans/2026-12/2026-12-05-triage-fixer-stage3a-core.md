# Triage fixer, стадія 3а — ядро: `apply` у data-agent

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Data-agent вміє застосувати вердикт, який сам видав: `apply` приймає лише `verdictId`, перевіряє свіжість і ревізію коду й пише маркери наявним `applyVerdicts`. Після цього людина більше не потрібна між мерджем фіксу й закриттям issue.

**Architecture:** Нова операція `apply` поруч із чотирма наявними. Для запису — окремий опенер БД, який викликає лише `apply` і лише на час одного виклику; решта сервісу й далі працює з хендлом лише на читання. Файл вердиктів дістає поле `code_revision`, щоб вердикт, виміряний одним кодом, не застосовувався після деплою іншого. Клієнт дістає команду `apply`.

**Tech Stack:** як у стадіях 1–2 (Node 24, TypeScript, Express 5, `@a2a-js/sdk`, better-sqlite3, zod, Vitest).

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§2.2 «`apply`», §2.3, §8, §9 п. 3; план «Свідомо не в цьому плані» стадії 2 — `codeRevision` у файлі вердиктів).

**Нарізка.** Стадію 3 спеки розрізано на 3а (`apply`) і 3б (`remap`, `remap_undo`, `issue_remaps`, рядок щоденного звіту): власник 05.12.2026 попросив саме автоматичне застосування вердиктів після мерджу й погодив цей поділ. Цей план — ядро 3а. Обв'язка 3а (юніт і права на хості, `install-data-agent.sh`, інструкція агента §11, `spec.md`, поправка до спеки, `docs/data-agent.md` §2/§7) — окремий план після наскрізного рев'ю ядра. Обидва плани йдуть одним PR `[deploy:hold]`.

**Вхід — що показали прогони 03–05.12.2026:** #732 пройшов спеку, код, рев'ю, деплой і `adjudicate` (2 з 2 `rescued`) без людини, а далі став: вердикт чекав ручного `--apply` під root і згорів за 4 години. Те саме з вердиктом для #919.

## Global Constraints

- Усі обмеження планів стадій 1–2 чинні, **крім одного**: «data-agent не дістає запису в `bot.db`» замінюється на «у `bot.db` пише рівно одна функція data-agent — `apply`, через власний опенер, і це тримає тест графа імпортів».
- `apply` не приймає нічого, крім `verdictId`, який видав цей сервер: ні файлу, ні списку рядків, ні номера issue, ні прапорця `force`.
- Жодної нової логіки запису: рядки пише лише наявний `applyVerdicts` (`src/jobs/adjudicate-apply.ts`) з усіма його звірками, однією транзакцією. Його код цей план не міняє.
- Сумнів — відмова, ніколи запис: невідомий id, файл поза вікном свіжості чи з майбутнього, ревізія сервісу `null`, ревізія у файлі відсутня чи інша, БД не відкривається на запис.
- Опенер на запис не виконує міграцій, не міняє `journal_mode` і не живе довше за один виклик `apply`.
- Нових ключів в env-файлі немає.
- Формат файлу вердиктів лишається сумісним в обидва боки: попередній реліз читає й застосовує новий файл (`npm run adjudicate -- --apply`), новий код читає старий файл (і відмовляє `apply` по ньому як `revision_mismatch`). Це закріплює тест.
- Тексти відмов будуються лише зі списку `REFUSAL_REASONS` і ніколи не повторюють вхід.
- Stdout клієнта — рівно один рядок JSON.
- Тести: точні асерти, без умов, межі й помилки покриті, очікуване не обчислюється продакшн-логікою; жодних справжніх мережевих викликів, `sudo`, `systemctl`; БД лише тимчасові.
- Кожна задача закінчується повним гейтом (`npm test && npm run typecheck && npm run build`) і комітом із рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 0 (spike, зроблено контролером 05.12.2026, нічого не комітить)

Засновок обв'язки: якщо сервіс пише в БД у режимі WAL, файли `bot.db-wal`/`bot.db-shm`, які він може створити, мусять лишитись доступними на запис боту, інакше `apply` покладе бота.

Проба (better-sqlite3 з цього репозиторію, тимчасова тека з setgid і групою `users`, файл БД 664, `umask 077`): після запису `bot.db-wal` і `bot.db-shm` мають режим **664** і групу теки. Тобто SQLite дає цим файлам режим файлу БД незалежно від umask, а групу дає setgid теки. Друга проба: файл БД 444 → `new Database(path, { fileMustExist: true })` відкривається, а запис дає `SqliteError` з `code` `SQLITE_READONLY`.

Висновок для обв'язки: спільна група для двох користувачів, setgid на теці БД, 664 на `bot.db*`. Висновок для ядра: «БД не на запис» — це `SQLITE_READONLY` на першому записі (а не помилка відкриття), і її треба перекласти у відмову.

### Task 1: файл вердиктів несе `code_revision`

**Files:** `src/jobs/adjudicate-issue-rows.ts` (тип), `src/jobs/adjudicate-apply.ts` (`parseVerdictFile`), `src/data-agent/skills/adjudicate-skill.ts`, тести поруч (`src/jobs/adjudicate-apply.test.ts` чи наявний файл тестів парсера, `src/data-agent/skills/adjudicate-skill.test.ts`, `src/data-agent/verdict-store.test.ts`).

**Interfaces — Produces:**
- `VerdictFile` дістає необов'язкове поле `code_revision?: string | null` (40 hex або `null`; відсутнє в файлах, які пише `scripts/adjudicate-runner.ts` і старі релізи).
- `parseVerdictFile`: поле відсутнє — як сьогодні; присутнє — мусить бути `null` або рядком `/^[0-9a-f]{40}$/`, інакше `Error('verdict file: `code_revision` must be a 40-hex commit or null')`.
- `adjudicateSkill` перед `deps.store.save(file)` додає у файл `code_revision: deps.codeRevision`.

- [ ] Тести: `parseVerdictFile` приймає файл без поля, з `null`, з 40 hex; відхиляє `'dirty'`, 39 символів, число. Файл із `code_revision` застосовується `applyVerdicts` так само, як без нього (один `rescued` і один `unrescued` на тимчасовій БД, точний звіт) — це тест сумісності формату. `adjudicate`: збережений файл (читати через `store.load(verdictId)`) має `code_revision`, рівний ревізії сервісу, і `null`, коли сервіс ревізії не знає.
- [ ] Реалізація → повний гейт → коміт `feat(data-agent): the verdict file names the code revision that probed it`.

### Task 2: опенер на запис і операція `apply`

**Files:** створити `src/data-agent/write-db.ts` (+ `write-db.test.ts`), `src/data-agent/skills/apply-skill.ts` (+ `apply-skill.test.ts`); змінити `src/data-agent/skills/refusal.ts` (+ тест), `src/data-agent/start.ts` (+ `start.test.ts`), `src/data-agent/import-graph.test.ts`, тест картки/реєстру, де закріплено список skills.

**Interfaces — Consumes:** `VerdictStore.load`, `applyVerdicts`, `verdictFileAgeMs`, `isVerdictFileStale`, `DeployedRevision`, `SkillDef`, `code_revision` із задачі 1.

**Interfaces — Produces:**
- `openWritableDb(path: string): DB` — `new Database(path, { fileMustExist: true })` і `busy_timeout = 5000`; більше нічого (ні міграцій, ні `journal_mode`).
- `REFUSAL_REASONS` дістає чотири причини, у цьому порядку в кінці списку: `unknown_verdict`, `stale_verdict`, `revision_mismatch`, `db_not_writable`.
- `applySkill(deps: { openWritable: () => DB; store: VerdictStore; codeRevision: DeployedRevision; log: pino.Logger; now?: () => Date }): SkillDef<{ verdictId: string }>`; `id: 'apply'`, `maxConcurrent: 1`, вхід — `z.strictObject({ verdictId: z.string().min(1).max(64) })`.
- Порядок у `run` (кожна перевірка — до будь-якого відкриття БД на запис):
  1. `store.load(verdictId)` дав `null` → `unknown_verdict` (сюди ж потрапляє рядок, що не є виданим UUID);
  2. вік файлу від'ємний або `isVerdictFileStale` → `stale_verdict`;
  3. `deps.codeRevision === null`, або у файлі `code_revision` відсутнє чи `null`, або вони різні → `revision_mismatch`;
  4. `db = deps.openWritable()`; `applyVerdicts(db, file, nowIso)`; `db.close()` у `finally`. Помилка з `code`, що починається з `SQLITE_READONLY` чи `SQLITE_CANTOPEN`, з відкриття чи із запису → `db_not_writable`; `SQLITE_BUSY…` → `busy`; будь-яка інша летить далі (реєстр зробить із неї невдалу задачу).
- Відповідь — одна data-частина: `{ verdictId, issue, probedAt, appliedAt, marked, alreadyMarked, rescuedMarked, rescuedAlreadyMarked, skipped: [{ beerId, reason }], codeRevision }` (`appliedAt` — той самий `nowIso`, що пішов у `applyVerdicts`).
- Лог: `info` з `{ issue, verdictId, marked, rescuedMarked, skipped: <кількість> }` після успішного запису; відмови — `warn` з причиною й `verdictId` лише коли він пройшов `store.load` (сирий вхід у лог не йде).
- `start.ts`: `applySkill({ openWritable: () => openWritableDb(env.DATABASE_PATH), store, codeRevision: revision, log })` — п'ятий у списку. Сервіс на старті БД на запис **не** відкриває й не перевіряє: без прав на хості він стартує як сьогодні, а `apply` відмовляє `db_not_writable`.

- [ ] Тести `apply-skill.test.ts` на тимчасовій БД зі справжньою схемою (як сіють наявні тести `adjudicate-apply`), зі справжнім `createVerdictStore` у тимчасовій теці:
  - щасливий шлях: файл з одним `rescued` і одним `unrescued` → точна відповідь, а в БД — `rescued_issue`/`rescued_bid` у першого рядка й `unrescued_at` у другого; після цього `inspectOrphanIssue` для issue, де всі рядки `rescued`, дає `ready: true` (окремий тест із файлом лише з `rescued`);
  - повторний виклик із тим самим id → нулі в `marked`/`rescuedMarked`, одиниці в `alreadyMarked`/`rescuedAlreadyMarked`, БД не змінилась;
  - рядок зрушив після проби (`rearm_count` + 1) → він у `skipped` з `lookup_moved`, інший рядок записано;
  - `unknown_verdict`: правильний за формою UUID, якого немає; рядок не-UUID (`../x`); у жодному випадку `openWritable` не викликано (лічильник викликів = 0);
  - `stale_verdict`: `probed_at` на 4 год + 1 мс раніше за `now`; рівно 4 год — застосовується; `probed_at` у майбутньому → `stale_verdict`; `openWritable` не викликано;
  - `revision_mismatch`: ревізія сервісу `null`; у файлі поля немає; у файлі `null`; різні sha; `openWritable` не викликано;
  - `db_not_writable`: файл БД з режимом 0444 (справжній `openWritableDb`) → відмова, БД не змінилась; `openWritable`, що кидає помилку з `code: 'SQLITE_CANTOPEN'` → та сама відмова;
  - `busy`: `openWritable` повертає хендл, чий запис кидає `code: 'SQLITE_BUSY'` (підмінний об'єкт) → відмова `busy`, `close` викликано;
  - інша помилка → летить далі, `close` викликано;
  - `maxConcurrent` дорівнює 1; зайве поле у вході відхиляє схема.
- [ ] `write-db.test.ts`: відкриває наявний файл і пише; файлу немає → кидає; `journal_mode` файла в режимі `delete` після відкриття лишається `delete` (опенер його не чіпає); `busy_timeout` = 5000.
- [ ] `import-graph.test.ts`: `new Database(` і value-імпорт `better-sqlite3` тепер дозволені у трьох файлах (додається `src/data-agent/write-db.ts`); новий тест: серед досяжних файлів `write-db` імпортує рівно один — `src/data-agent/start.ts`; ще один: `openWritableDb` у досяжних файлах згадано лише у `write-db.ts` і `start.ts`, а в `start.ts` — рівно один раз поза рядком імпорту. Тести «ніколи не досягає `openDb`» лишаються без змін і зелені.
- [ ] `start.test.ts` і тести реєстру/картки: список skills тепер `snapshot, search, adjudicate, closeout, apply`; старт на БД лише для читання (шов `openDb`) проходить, як раніше.
- [ ] Повний гейт → коміт `feat(data-agent): apply — the service writes a verdict it issued, through its own short-lived writable handle`.

### Task 3: клієнт `apply` і контракт у документі

**Files:** `scripts/data-agent-client/cli.ts` (+ `cli.test.ts`), за потреби `client.ts` (якщо там закритий список причин відмови), `docs/data-agent.md` (§1 перше речення про «чого не вміє», §5.2, §5.3, §5.4, §5.5), `scripts/agent-instruction.test.ts` лише якщо він закріплює повний список кодів відмов і падає.

**Interfaces — Produces:**
- `npm run -s data-agent -- apply --verdict <verdictId>`; usage дістає цей рядок. `--verdict` обов'язковий, непорожній; іншого прапорця немає.
- `REFUSAL_EXIT_CODES` дістає: `unknown_verdict: 16`, `stale_verdict: 17`, `revision_mismatch: 18`, `db_not_writable: 19`. Наявні коди 10–15 і 20–22 не міняються; невідома причина й далі 15.
- Код 0 — рядок JSON відповіді `apply` як є.

- [ ] Тести `cli.test.ts`: розбір аргументів (є `--verdict`; немає; порожній; зайвий прапорець → usage, код 2); відображення в `{ skill: 'apply', verdictId }`; кожна з чотирьох нових відмов → свій код і `{"refused":"<причина>"}`; успішна відповідь друкується одним рядком.
- [ ] `docs/data-agent.md`: §5.2 — команда, вхід, поля відповіді, що означає кожне з `skipped.reason`; §5.3 — чотири нові коди; §5.4 — рядки таблиці рішень: 16 → перепробувати `adjudicate` (id не від цього сервера чи файл уже прибрано), 17 → перепробувати `adjudicate`, 18 → сервіс передеплоєно після проби: `deployed`, далі `adjudicate` знову, 19 → права на хості не видано чи зламано: вердикт застосовує людина за §7; §5.5 — прибрати `apply` зі списку «чого сервіс ще не дає», лишити `remap`. Розділи §2 і §7 (хост) цей план не чіпає — це обв'язка.
- [ ] Повний гейт → коміт `feat(data-agent-client): apply --verdict, with an exit code for every refusal`.

---

## Свідомо не в цьому плані

- Права на хості (спільна група, setgid, `ReadWritePaths`), `install-data-agent.sh`, `deploy/README.md` — обв'язка: без них `apply` чесно відмовляє `db_not_writable`, і це безпечний стан після мерджу.
- Інструкція агента §11 (викликати `apply` одразу після сторінки `adjudicate`, запасний шлях на коди 16–19 і на сервіс без `apply`), `spec.md`, поправка 5 до спеки — обв'язка.
- `remap`, `remap_undo`, `issue_remaps`, рядок у щоденному звіті — стадія 3б.
- Рядок у щоденному звіті про застосовані вердикти: слід застосування — коментар агента в issue й лог сервісу; окремий звіт розглядається разом із 3б.

## Self-review

- Покриття спеки: §2.2 «`apply` приймає лише `verdict_id`… далі наявний `applyVerdicts`» — задача 2; §2.3 «другий хендл… гарантія „пишуть рівно дві функції“, яку тримають тести» — задача 2 (на 3а функція одна); §8 «`apply` відхиляє `verdict_id`, якого сервер не видавав» — тест `unknown_verdict`; `codeRevision` у файлі вердиктів (відкладене зі стадії 2) — задача 1.
- Імена: `code_revision` (у файлі, snake_case як решта полів файлу), `codeRevision` (у відповідях, як у `adjudicate`/`closeout`), `verdictId`, `openWritableDb`, чотири причини відмови — однакові в усіх задачах.
- Спільні файли: `adjudicate-skill.ts` — лише задача 1; `refusal.ts`, `start.ts`, `import-graph.test.ts` — лише задача 2; `cli.ts`, `docs/data-agent.md` — лише задача 3.
- Пари задач: 1→2 — задача 2 читає `code_revision`, яке пише задача 1 (ім'я й тип ті самі); 2→3 — клієнт знає рівно ті чотири причини, які додає задача 2, у тому самому написанні.

## Після наскрізного рев'ю (05.12.2026)

Фікс-хвиля `8570e4bc` відійшла від тексту вище у трьох місцях: `openWritableDb` не ставить `busy_timeout` (типове значення бібліотеки вже 5000, а на шляху «читання, потім запис» зайнята БД дає `SQLITE_BUSY` за мілісекунду — рядок нічого не робив); відповідь `apply` дістала `tally` файла, щоб було видно вердикти, яких `apply` не пише за задумом; `adjudicate` у кожній відповіді каже `applyWritable` — чи може процес писати три файли БД (перевірка `access`, без відкриття БД). Задача 0 лишається записом проби, але її висновок про спільну групу замінено: право запису дає ACL, див. план обв'язки.

