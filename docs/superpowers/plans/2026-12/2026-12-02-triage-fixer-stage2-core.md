# Triage fixer, стадія 2 — ядро: ревізія сервера, клієнт у хмарі, гейт у хмарі

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Хмарна сесія може (а) дізнатись, яку ревізію коду виконує data-agent, і відмовитись від закриття, поки фікс не задеплоєно; (б) викликати клієнт data-agent без ручних змінних; (в) прогнати повний гейт у зміряній зеленій конфігурації однією командою.

**Architecture:** Це механізми, на яких стоїть інструкція виконавця; сама інструкція, мітки й рутина — план обв'язки після наскрізного рев'ю цього ядра. Ревізію пише `deploy.sh` у `dist/REVISION` після збірки; сервіс читає її один раз на старті й віддає в `/healthz` та у відповідях `adjudicate` і `closeout`; клієнт дістає команду, що перевіряє «коміт фіксу є предком ревізії сервера». Проксі хмарного середовища вмикається в самих npm-скриптах клієнта. Гейт у хмарі — обгортка, що відтворює конфігурацію проби П6.

**Tech Stack:** як у стадії 1 (Node 24, TypeScript, Express 5, `@a2a-js/sdk`, Vitest); bash для `deploy.sh` і `scripts/cloud-agent/*`.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§3 закриття, §4.1, §5, §8 рядки «Вердикт по рядку», «Повний гейт пройшов», «Незалежне рев'ю відбулося», §9 п. 2).

**Вхід (читати до задачі, яка на нього посилається):**
- `.superpowers/sdd/2026-12-02-triage-fixer-harness-c/final-review.md` у worktree `triage-fixer-stage1`, розділ «PR 2 / STAGE 2» — перша задача PR 2 і список для обв'язки.
- Знахідки з розгортання стадії 1 (02.12, хост і хмара), зафіксовані тут, бо більше ніде не записані:
  1. У хмарній сесії `fetch` у Node не ходить через проксі середовища: `npm run -s data-agent -- closeout --issue 1010` → `getaddrinfo ENOTFOUND`. З `NODE_USE_ENV_PROXY=1` та сама команда і `snapshot` дають код 0 (сесія `cse_013LBpvn87YFdGXsUrA5FdXw`). У середовищі: `HTTPS_PROXY=http://127.0.0.1:<порт>`, `NODE_OPTIONS=--use-openssl-ca --max-old-space-size=8192`, `NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt`; `NODE_USE_ENV_PROXY` не задано.
  2. `scripts/data-agent-smoke.sh` без інтерактивного `sudo` дає шість `FAIL`, які виглядають як поломка сервісу (`sudo: a terminal is required to read the password`).
  3. Той самий скрипт у чекауті без `npm ci` падає на `snapshot` з `Cannot find module '@a2a-js/sdk'` у файлі помилок, а в звіті лише `data-agent snapshot failed`.
- Setup script, яким зміряно П6: `tmp/claude-cloud-setup.sh` в основному чекауті (не закомічений; джерело для задачі 3).

**Нарізка на PR:** ядро йде окремим PR 2а (без `[deploy:hold]`, якщо перевірка `deploy-hold` не вважає `deploy/deploy.sh` hold-шляхом — виконавець задачі 1 це перевіряє й називає результат у звіті); обв'язка — PR 2б. Рішення про поділ — контролера, за зразком поділу PR 1, який затвердив власник; у секцію «Для власника» воно не йде.

## Global Constraints

- Усі обмеження планів стадії 1 чинні (`2026-12-01-triage-fixer-core.md`, `…-harness-a.md`, `…-harness-b.md`, `2026-12-02-triage-fixer-harness-c.md`, розділи «Global Constraints»).
- Data-agent не дістає запису в `bot.db`, Telegram-токена чи ключів бота; нових ключів в env-файлі цей план не додає.
- Stdout кожного CLI — рівно один рядок JSON; usage називає форму `npm run -s …`.
- Сервіс ніколи не називає ревізію, якої не прочитав: відсутній, порожній чи невалідний файл дає `null`, а не вгадане значення. Клієнт на `null` відповідає «не доведено», ніколи «задеплоєно».
- `deploy.sh`: новий крок не може завалити деплой бота й не змінює жодного наявного рядка, який закріплюють `deploy/sudoers.d/*` (правила NOPASSWD звіряють командний рядок дослівно).
- Тести не роблять справжніх мережевих викликів, не запускають `sudo`/`systemctl` і нічого не роблять на справжньому хості.
- Жодного рекурсивного видалення командою (правило 8 блоку detent).
- Кожна задача закінчується повним гейтом: `npm test && npm run typecheck && npm run build`; для bash-файлів ще `bash -n`.
- Коміти закінчуються рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 0 (spike, нічого не комітить): проба вкладеного рев'ю в хмарі

Спека §9 п. 2: «перший його крок — проба вкладеного cross-review». Виконує контролер через наявну рутину `trig_012yvdwurQhy1P2rq8YocUjd` (спершу `update`, окремим кроком `run` — ніколи разом).

- [ ] Запустити пробу: `detent cross-review --author claude` у хмарі (очікувано маркер `failed (…)`, код 5); рев'ю підсадженого дефекту субагентом із явно іншою моделлю; те саме через `claude -p --model …`.
- [ ] Записати в ledger три рядки результату (`CROSS_REVIEW_CLI`, `SUBAGENT_ROUTE`, `CLI_ROUTE`) з ідентифікатором сесії.
- [ ] Висновок для плану обв'язки: яким шляхом інструкція вимагатиме рядок `Claude-review:` і що саме цей рядок доводить. Якщо жоден шлях не працює — це поправка до спеки (§4.2, §8 «Незалежне рев'ю відбулося»), яка зачіпає секцію «Для власника»: прогін зупиняється й питання йде власникові.

### Task 1: Ревізія задеплоєного коду

**Files:**
- Create: `src/data-agent/revision.ts`, `src/data-agent/revision.test.ts`
- Modify: `src/data-agent/server.ts` (+ `server.test.ts`), `src/data-agent/start.ts` (+ `start.test.ts`), `src/data-agent/index.ts`, `src/data-agent/skills/adjudicate-skill.ts`, `src/data-agent/skills/closeout-skill.ts` (+ їхні тести), `deploy/deploy.sh` (+ наявний тест деплою, що стежить за порядком кроків), `scripts/data-agent-client/cli.ts` (+ `cli.test.ts`)

**Interfaces — Produces:**

```ts
// src/data-agent/revision.ts
/** 40 hex chars of the commit deploy.sh built this dist/ from; null when unknown. */
export type DeployedRevision = string | null;
export const REVISION_FILE = 'REVISION';
/** Reads <distDir>/REVISION once. Missing, empty, 'dirty' or not /^[0-9a-f]{40}$/ → null. Never throws. */
export function readDeployedRevision(distDir: string, readFile?: (path: string) => string): DeployedRevision;
```

- `index.ts` викликає `readDeployedRevision(join(__dirname, '..'))` (скомпільований `dist/data-agent/index.js` → `dist/REVISION`), логує `{ revision }` одним рядком `data-agent: code revision` і передає значення в `startDataAgent`.
- `/healthz` → `{"ok":true,"revision":"<sha>"}` або `{"ok":true,"revision":null}`. Маршрут лишається без токена: це sha публічного репозиторію.
- Відповіді `adjudicate` (усі три гілки: порожній issue, нуль пробуваних рядків, збережений файл) і `closeout` дістають поле `codeRevision: string | null` — те саме значення, прочитане на старті.
- `deploy.sh`: після `npm ci && npm run build && npm prune` і **до** рестарту бота пише файл від імені користувача бота тим самим дозволеним шаблоном `sudo -u warsaw-beer-bot bash -lc "…"`: sha `HEAD`, або слово `dirty`, якщо `git status --porcelain` непорожній. Збій запису — рядок `WARNING:` у stderr, деплой триває.
- Клієнт: нова команда `deployed --contains <commit>`. Вона читає `/healthz` через той самий `guardedFetch` (без токена), потім `git merge-base --is-ancestor <commit> <revision>` через ін'єктований `run`. Stdout: `{"revision":"<sha>|null","contains":true|false|null}`. Коди виходу: 0 — `contains: true`; 20 — `false` (фікс не задеплоєно); 21 — `null` (ревізія невідома або коміту немає в локальному клоні). 20 і 21 — нові константи поруч із `REFUSAL_EXIT_CODES`, поза діапазоном 10–15.

**Чому файл не бреше після відкату.** `deploy/rsync-filter` виключає `dist/`, а `deploy.sh` викликає rsync з `--delete --delete-excluded`, тож кожен деплой будь-якою версією `deploy.sh` стирає `dist/REVISION`; старіша версія його не створить, і сервіс покаже `null`. Виконавець **перевіряє це тестом** (наявний `scripts/deploy-rsync.test.ts` — зразок), а не довіряє цьому абзацу. Ревізія читається на старті, тож процес, який не перезапустився, і далі називає код, який справді виконує.

- [ ] **Step 1: тести `revision.test.ts`** — валідний sha (з кінцевим `\n`); файлу немає; порожній; `dirty`; 39 символів; 40 символів із великою літерою; `readFile` кидає `EACCES` → `null`.
- [ ] **Step 2: реалізація `revision.ts`**, тести зелені.
- [ ] **Step 3: тести сервера й навичок** — `/healthz` повертає точне тіло для sha і для `null`; `/healthz` без токена й далі 200; кожна з трьох гілок `adjudicate` і відповідь `closeout` несуть `codeRevision` з `deps`. Наявні асерти на точне тіло `/healthz` оновити, не послаблювати.
- [ ] **Step 4: проводка** `index.ts` → `start.ts` → `server.ts`/навички; `scripts/data-agent-smoke.sh` перевіряє лише код відповіді `/healthz`, його не чіпати.
- [ ] **Step 5: `deploy.sh`** — крок запису; тест порядку: збірка → запис `REVISION` → рестарт бота → record-deployed → рестарт data-agent; тест «брудне дерево пише `dirty`»; тест «збій запису не змінює код виходу». Запустити `git diff --name-only origin/main | npx tsx scripts/autodeploy/deploy-hold-check.ts` із заголовком без маркера так, як це робить workflow `deploy-hold`, і записати у звіт, чи `deploy/deploy.sh` є hold-шляхом.
- [ ] **Step 6: клієнтська команда `deployed`** — тести: предок → код 0; не предок → 20; `revision: null` → 21 без виклику git; git кидає «unknown revision» → 21; `--contains` не схожий на sha (7–40 hex) → usage, код 2; запит іде без заголовка `authorization`.
- [ ] **Step 6а (з результату задачі 0):** клон хмарної сесії неглибокий — `git diff origin/main...HEAD` там дав `no merge base`. Тому `deployed` перед `merge-base` перевіряє `git rev-parse --is-shallow-repository`; на `true` — код 21 і в stderr `data-agent: shallow clone — run git fetch --unshallow`, без спроби вгадати. Тест на цей випадок.
- [ ] **Step 7: повний гейт, коміт** `feat(data-agent): the service names the code revision it runs; client checks a fix is deployed`.

### Task 2: Клієнт працює за проксі хмарного середовища

**Files:** `package.json`; новий `scripts/data-agent-client/npm-scripts.test.ts`; `docs/data-agent.md` (одне речення в розділі клієнта).

Скрипти `data-agent`, `replay:links`, `replay:diff`, `replay:issue`, `replay:issue-diff` запускаються як `NODE_USE_ENV_PROXY=1 tsx …`. Без змінних проксі в оточенні (хост оператора) це нічого не міняє; loopback у хмарі покрито `NO_PROXY`.

- [ ] **Step 1: тест** читає `package.json` і для кожного з п'яти скриптів вимагає точний рядок команди (п'ять окремих очікувань у таблиці, без циклу з умовами); окремий тест: жоден інший скрипт змінної не має (точний список імен зі змінною дорівнює цим п'ятьом).
- [ ] **Step 2: зміна `package.json`**; локальна перевірка, що нічого не зламано без проксі: `npm run -s data-agent --` → usage, код 2; `npm run -s replay:diff --` → usage, код 2.
- [ ] **Step 3: повний гейт, коміт** `fix(data-agent-client): npm scripts enable Node's env proxy — the cloud sandbox resolves hosts only through it`.
- [ ] **Step 4 (контролер, після пушу гілки): проба в хмарі** рутиною: `git fetch origin <гілка> && git checkout FETCH_HEAD && npm ci`, далі `DATA_AGENT_URL=… npm run -s data-agent -- closeout --issue <n>` **без** ручної змінної → код 0. Результат і сесія — в ledger. Це доказ, якого юніт-тест дати не може.

### Task 3: Гейт у хмарі однією командою

**Files:** Create `scripts/cloud-agent/setup.sh`, `scripts/cloud-agent/gate.sh`, `scripts/cloud-agent/cloud-agent.test.ts`.

**Вхід, який контролер дає в диспатчі (не в плані, бо його треба дістати з журналів проб):** як саме в пробі П6 отримано `python3` ≥ 3.12 і непривілейованого користувача з доступом до чекауту — з `get_run_log` рутини `trig_01Q7K984PTwrKjnBCorDRVPL`. Без цього входу задача не диспатчиться.

- `setup.sh` — джерело поля «Setup script» середовища `wbb-agent` (root, Ubuntu 24.04, кешується): `sqlite3`, `rsync`, `xz-utils`; Node 24 з перевіркою sha256 у `/opt/node24`; `python3` ≥ 3.12 зміряним способом; користувач `wbbagent` без пароля й sudo. Ідемпотентний. У шапці: «на хості бота не запускати».
- `gate.sh [--only test|typecheck|build]` — запускається з кореня чекауту. Від root: готує копію чекауту, доступну `wbbagent` (спосіб — зі зміряної конфігурації), і перезапускає себе від `wbbagent`; не від root: виконує напряму. Ставить `/opt/node24/bin` першим у `PATH`; відмовляє з кодом 3 і назвою причини, якщо `node -v` не 24.x або `python3` < 3.12 (ніколи не «пропускає» гейт); запускає `npm ci`, `npm test`, `npm run typecheck`, `npm run build`; останній рядок stdout — `GATE: PASS` або `GATE: FAIL <крок>`; код виходу — код кроку, що впав.
- [ ] **Step 1: тести** (зразок обв'язки — `scripts/data-agent-smoke.test.ts`: тимчасова тека з підмінними `node`, `npm`, `python3`, `id`, `su`/`runuser` у `PATH`, журнал викликів): порядок кроків; `GATE: PASS`; падіння `npm test` → `GATE: FAIL test`, код кроку, наступні кроки не запускались; Node 22 → код 3; Python 3.11 → код 3; `--only typecheck` запускає лише його; невідомий прапорець → usage, код 2; від root — перезапуск від `wbbagent` з тими самими аргументами; `bash -n` обох файлів.
- [ ] **Step 2: реалізація**, тести зелені.
- [ ] **Step 3: повний гейт, коміт** `feat(cloud-agent): setup script and gate wrapper reproducing the measured green configuration`.
- [ ] **Step 4 (контролер, після пушу): проба в хмарі** — `bash scripts/cloud-agent/gate.sh` на гілці; у ledger: останній рядок, тривалість, числа тестів. Якщо setup script середовища треба оновити — це крок власника (вставити новий текст у налаштування середовища), назвати його в описі PR.

### Task 4: Димовий тест каже, чого йому бракує

**Files:** `scripts/data-agent-smoke.sh`, `scripts/data-agent-smoke.test.ts`, `docs/data-agent.md` §2.

- Перед першою перевіркою: якщо `sudo -n -u wbb-data-agent true` не проходить і stdin не термінал — один рядок `cannot run: this script needs sudo -u wbb-data-agent, and sudo wants a password — run it in a terminal` і код 2, без жодного `FAIL`. Якщо stdin термінал — як зараз (sudo спитає пароль).
- Перед `snapshot`: якщо в чекауті немає `node_modules/@a2a-js/sdk/package.json` — `FAIL snapshot: the checkout has no dependencies installed — run npm ci`, і залежні перевірки `snapshot-tables`, `replay-links` звітують як зараз.
- [ ] **Step 1: тести** на обидва випадки (точні рядки, код виходу, журнал: жодного виклику клієнта) і на незмінність звичайного прогону.
- [ ] **Step 2: реалізація; `bash -n`; повний гейт; коміт** `fix(data-agent-smoke): say "needs a terminal" and "run npm ci" instead of failing as if the service were down`.

### Task 5 (інлайн): документи

**Files:** `docs/data-agent.md`, `spec.md`, дизайн-спека (поправка 3).

- `docs/data-agent.md`: поле `revision` у `/healthz`, `codeRevision` у відповідях, команда `deployed --contains` з кодами 0/20/21, рядок у таблиці рішень «закриття: спершу `deployed --contains <merge-коміт фіксу>`; 20 → чекати деплою; 21 → не закривати, коментар»; прибрати пункт «не видно, яку ревізію виконує сервер» із §5.5; `NODE_USE_ENV_PROXY` (одне речення); нові повідомлення димового тесту.
- `spec.md`: розділ data-agent — те саме коротко.
- Дизайн-спека, поправка 3: §8 рядок «Вердикт по рядку» — замість «яку ревізію виконує сервер, не видно (PR 2)» що тепер записано й що це доводить («сервіс назвав sha, з якого `deploy.sh` зібрав `dist/`; що байти `dist/` відповідають цьому sha, не доведено»); §4.1 — проксі й `gate.sh` як зміряні факти; §10 — проби П13 (клієнт за проксі), П14 (вкладене рев'ю, результат задачі 0), П15 (гейт обгорткою). Секцію «Для власника» не чіпати.
- [ ] Перевірити кожне твердження документів проти коду цієї гілки (grep), повний гейт, коміт `docs: data-agent revision, deployed check, cloud proxy; design spec amendment 3`.

---

## Після ядра

Наскрізне рев'ю ядра (найсильніша модель), одна хвиля правок, потім план обв'язки (`…-triage-fixer-stage2-harness.md`): `docs/agent/triage-fixer.md` (порядок вибору роботи §4.2, таблиця рішень, шаблон блоку «Доказ реплею», правило `deployed --contains` перед закриттям, ліміт довільних пошуків на прогін), мітки `agent:*`, рутина за розкладом, `replay:issue --max-rows`, `callsPerRow` у відповідях, тест `replay:links` з підмінним `matchPrepared`, рядок про юніт у щоденному звіті.

## Self-review

- Покриття спеки: §9 п. 2 «`gate.sh`, setup script» — задача 3; «проба вкладеного cross-review» — задача 0; «інструкція, мітки, рутина» — свідомо в обв'язці. Блокер стадії 2 з наскрізного рев'ю обв'язки В — задача 1. Знахідки розгортання 1–3 — задачі 2 і 4.
- Узгодженість імен: `readDeployedRevision`, `DeployedRevision`, поле `revision` у `/healthz`, поле `codeRevision` у відповідях навичок, команда `deployed --contains`, коди 20/21 — однакові в задачах 1 і 5.
- Спільні файли: `docs/data-agent.md` правлять задачі 2, 4 і 5 — різні розділи; задача 5 іде останньою й звіряє цілий документ. `scripts/data-agent-client/cli.ts` — лише задача 1; `package.json` — лише задача 2.

---

### Task 6 (додано після наскрізного рев'ю; рішення власника 02.12): закриття чекає, поки деплой устоїться

**Чому.** `deployed --contains` відповідав «так», щойно data-agent перезапустився на новому коді. Автодеплой (`deploy/autodeploy.sh`, `WINDOW_S=600`) ще 10 хвилин може відкотити код і базу, а закрите issue він не відкриє: бот прочитає закриття як «фікс приїхав». Відкат іде через `deploy.sh` старого коміту, який перезапускає data-agent, тож після відкату ревізія інша, а час роботи процесу скинутий. Сам відкат триває кілька хвилин після кінця вікна, тому поріг — 20 хвилин, а не 10.

**Files:** `src/data-agent/server.ts`, `src/data-agent/start.ts` (+ тести), `scripts/data-agent-client/cli.ts` (+ `cli.test.ts`), `docs/data-agent.md`, `spec.md`, дизайн-спека (поправка 3: новий рядок §8 «Фікс задеплоєно й устоявся»).

- `/healthz` → `{"ok":true,"revision":…,"uptimeSeconds":<ціле ≥ 0>}`. Час рахує сервер монотонним годинником від старту процесу (ін'єктований `now` для тесту); годинник клієнта не бере участі.
- Клієнт: `export const SETTLE_SECONDS = 1200` (закріплює один тест, з коментарем про `WINDOW_S=600` і тривалість відкату). `deployed --contains`:
  - `contains: true` і `uptimeSeconds ≥ 1200` → stdout `{"revision":"…","contains":true,"settled":true,"uptimeSeconds":N}`, код 0;
  - `contains: true` і `uptimeSeconds < 1200` → `"settled":false`, код 22, stderr `data-agent: the fix is deployed but not settled — wait <1200−N> s (a failed deploy is rolled back within this window)`;
  - `contains: true`, а `uptimeSeconds` немає або воно не ціле ≥ 0 → `"settled":null`, код 21, stderr називає причину;
  - `contains: false` (код 20) і `null` (код 21) — як раніше; поля `settled` і `uptimeSeconds` присутні завжди (`null`, коли невідомі).
- Межі в тестах: 1199 → 22 (чекати 1 с), 1200 → 0, 0 → 22, поле відсутнє → 21, дробове чи від'ємне → 21.
- Документи: таблиця кодів (0/20/21/22), рядок у таблиці рішень «22 → чекати названий час і повторити; не закривати», відоме обмеження: якщо відкат сам зламався посередині (`rollback_failed`), data-agent може лишитись на новому коді — у цьому стані бот зупинений і власник має алерт автодеплою; механіка цього не розрізняє.
- [ ] тести → реалізація → повний гейт → коміт `feat(data-agent): closure waits for the deploy to settle — uptime in /healthz, exit 22 in the client`.
