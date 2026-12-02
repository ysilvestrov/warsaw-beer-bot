# Triage fixer, стадія 1 — обв'язка В: `replay:issue`, ревізії в доказі, юніт і деплой, документи

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Стадія 1 стає придатною до розгортання й до використання агентом: доказ реплею називає ревізії коду й уміє пробувати рядки issue кодом гілки; data-agent має юніт systemd, місце в `deploy.sh` і перевірку на хості; контракт для викликача описаний одним документом; `spec.md` і дизайн-спека відповідають коду.

**Architecture:** Реплей лишається на боці клієнта: код гілки, робоча копія зліпка, пошук через skill `search` класу `search`, розмір прогону — за залишком бюджету. Сервіс дістає повторне використання свіжого зліпка і скінченне завершення. Деплой — теперішній rsync + systemd; збій data-agent ніколи не валить деплой бота.

**Tech Stack:** як раніше; bash для деплою й перевірки на хості.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§2, §3, §5, §6, §7, §8).

**Вхід (читати до задачі, яка на нього посилається):** `.superpowers/sdd/2026-12-01-triage-fixer-harness-b/final-review.md` (розділ «HARNESS C input»: таблиця рішень, поправки до спеки, рекомендація щодо бюджету, обмеження для юніта й перевірки на хості) і `.superpowers/sdd/2026-12-01-triage-fixer-harness-b/replay-links-coverage.md`.

Після цього плану: перебазування на змерджене ядро (PR #1017) з перенесенням двох виправлень клієнта з коміту `40a38f45`, наскрізне рев'ю, cross-review, PR 1б з `[deploy:hold]`.

## Global Constraints

- Усі обмеження обв'язок А і Б чинні (розділи «Global Constraints» у `2026-12-01-triage-fixer-harness-a.md` і `…-harness-b.md`).
- Stdout кожного CLI — рівно один рядок JSON; usage називає форму `npm run -s …`.
- Реплей ніколи не пише в отриманий зліпок і не мігрує його; робоча копія — окремий файл, sha256 оригіналу після прогону той самий.
- Реплей не стверджує більше, ніж виміряв: кожне число у виводі має поруч знаменник і лічильники того, що не пробувалось (`inconclusive`, `unreached`, `marked`).
- Жодна зміна цього плану не додає запису в `bot.db` з боку data-agent і не дає йому Telegram-токена чи ключів бота.
- Деплой: збій встановлення чи рестарту data-agent не змінює коду виходу деплою бота; на хості ніколи не запускається другий екземпляр сервісу на справжній теці стану.
- Файли, що потребують root чи кроку людини (юніт, `sudoers`, `install-*.sh`, env-файл, хостнейм), перелічуються в `docs/data-agent.md` як кроки для людини: PR 1б несе `[deploy:hold]`.
- Коміти закінчуються рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 1: Ревізії коду в доказі, бюджет у клієнті пошуку

**Files:** `scripts/replay/links.ts`, `scripts/replay/diff.ts`, `scripts/replay/cli.ts` + тести; новий `scripts/replay/revision.ts` + тест; `scripts/data-agent-client/remote-search.ts` + тест.

**Produces:**

```ts
// revision.ts
export interface CodeRevision { commit: string; dirty: boolean }
export function readCodeRevision(run?: (args: string[]) => string): CodeRevision; // git rev-parse HEAD; git status --porcelain
// links.ts — LinksReplay gains
codeRevision: CodeRevision;
// remote-search.ts
export function createRemoteSearch(call, opts?: { onBudget?: (remaining: { search: number; adjudicate: number }) => void }): BeerSearch;
```

**Поведінка:**
- `replayLinks` записує `codeRevision` дерева, з якого запущено. `dirty: true` (є незакомічені зміни у відстежуваних файлах) — реплей іде, але `replay:links` друкує в stderr `replay: working tree is dirty — this file does not describe a commit`.
- `diffLinks` відмовляється порівнювати файли з однаковим `codeRevision.commit`: `replay: both files were produced by the same commit <sha7>` (кидає) — крім випадку, коли хоч один із них `dirty` (тоді порівнює, а CLI друкує попередження про брудне дерево). Stdout `replay:diff` дістає поля `before: <sha7>`, `after: <sha7>`, `dirty: boolean`.
- Файл без `codeRevision` (зібраний старішим деревом, наприклад `main` до цього PR) — не помилка: `before` або `after` стає `"unknown"`, перевірка на однаковість пропускається, у stderr — `replay: a file carries no code revision`. Це навмисно: перший PR агента порівнюватиме гілку з `main`, де реплею ще не було б без цього правила.
- `onBudget` викликається з `budgetRemaining` кожної успішної відповіді, де це поле є; відсутнє поле — без виклику.

**Тести (мінімум):** `readCodeRevision` з підставним `run` (чисте, брудне, не git-репозиторій → `data-agent`-незалежна помилка `replay: cannot read the code revision`); формат файла з `codeRevision` (точний текст); однакові коміти → точний текст відмови; один `dirty` → порівнює; файл без ревізії → `unknown` і попередження; `replay:diff` stdout — точний JSON; `onBudget` викликано рівно раз на відповідь із полем і жодного разу без нього.

- [ ] Тести → реалізація → гейт → коміт `feat(replay): replay files name the code revision; diff refuses two files from one commit`.

---

### Task 2: `replay:issue`

**Files:** нові `scripts/replay/issue.ts`, `scripts/replay/issue-diff.ts` + тести; `scripts/replay/cli.ts`; `package.json` (`replay:issue`, `replay:issue-diff`); `tsconfig.scripts.json`.

**Produces:**

```ts
export interface IssueReplay {
  snapshotSha256: string; snapshotSchemaVersion: number; codeSchemaHead: number; codeRevision: CodeRevision;
  issue: number; probedAt: string;
  rows: { beerId: number; verdict: 'rescued' | 'unrescued' | 'inconclusive'; wasMarked: boolean }[];
  counts: { rowsTotal: number; probed: number; rescued: number; unrescued: number; inconclusive: number; unreached: number; marked: number };
  stoppedBy: null | 'budget' | 'refused';
}
export function replayIssue(deps: { snapshotPath: string; workDir: string; issue: number; search: BeerSearch; budget: () => { search: number } | null; callsPerRow: number; now?: () => Date; sleep?: (ms: number) => Promise<void> }): Promise<IssueReplay | { refused: RefusalReason } | { canaryFailed: true }>;
```

```
npm run -s replay:issue -- --snapshot <file> --issue <n> --out <file> [--calls-per-row <n>]
npm run -s replay:issue-diff -- --before <file> --after <file>
```

**Поведінка:**
- Робоча копія: `copyFileSync(snapshot, <workDir>/issue-<n>-<uuid>.db)`; у копії `UPDATE enrich_failures SET unrescued_at = NULL, unrescued_issue = NULL WHERE issue_number = ?` (до цього запам'ятати, які `beer_id` мали маркер → `wasMarked`). Копія видаляється по завершенні (`unlinkSync`), оригінал не змінюється (тест на sha256).
- Проба — наявний `probeIssueRows` кодом цього дерева на копії: `lookup` через `lookupBeer({ ...beer, search })`, `canary` через `search.search(CANARY_QUERY)`, запобіжник — завжди дозволяє (спільний запобіжник живе на проді; відмову шлюзу приносить сам `search`), `beforeRow` — зупинка, коли `budget()` відомий і `budget().search < callsPerRow + 1`. `budget` у CLI — останнє значення з `onBudget` (Task 1); до першої відповіді — `null` (не зупиняє).
- Рядок, під час якого `search` кинув відмову шлюзу (`Error` з текстом `data-agent: search refused: <reason>`), і всі рядки після нього — `unreached`, а не `inconclusive`: той самий принцип, що в skill-і `adjudicate` (обрізати від першого відмовленого рядка). `stoppedBy`: `'budget'` — зупинив `beforeRow`; `'refused'` — відмова шлюзу посеред прогону.
- Канарка не пройшла (порожньо) → `{ canaryFailed: true }`, файл не пишеться, код виходу 14. Канарку відхилено шлюзом → `{ refused }`, код відмови як у `data-agent` CLI (10–14), файл не пишеться.
- `counts`: `rowsTotal` — рядки issue в зліпку (той самий фільтр, що в `countIssueRows`, на копії після зняття маркерів); `unreached = rowsTotal − probed`; `marked` — скільки з `rowsTotal` мали маркер у зліпку.
- CLI пише файл атомарно; stdout — `{ issue, counts, stoppedBy, before?: … }` одним рядком; попередження про брудне дерево, як у Task 1. Коди: 0 — файл записано (також коли `stoppedBy` не `null`); 1 — збій; 2 — usage; 10–14 — відмова/канарка.
- `replay:issue-diff`: відмовляється при різних `snapshotSha256`, різних `issue`, однаковому коміті (правила Task 1). Порівнює **лише рядки, опрацьовані в обох файлах**; stdout: `{ issue, before, after, paired, rescuedBefore, rescuedAfter, newlyRescued: [beerId…], lostRescue: [beerId…], notPaired: <кількість>, inconclusive: { before, after } }`. Код 0 завжди, коли порівняння відбулось; у stderr — `replay: nothing was paired — this result proves nothing`, якщо `paired = 0`.

**Тести (мінімум):** джерело з `migrate` → `buildSnapshot`; issue з трьох рядків, один із маркером `unrescued` у зліпку: усі три пробуються, `wasMarked` правильний, `marked: 1`; оригінал зліпка побайтово той самий; копії в `workDir` після прогону немає (і після збою теж); точні `counts` для: усі знайдено / нічого не знайдено / помилка upstream на одному рядку (`inconclusive`) / відмова шлюзу на другому рядку (`unreached: 2`, `stoppedBy: 'refused'`) / `beforeRow` зупинив перед другим (`stoppedBy: 'budget'`); канарка порожня → `canaryFailed`; канарку відхилено → `refused` з причиною; `issue-diff`: рядок, знайдений лише в `after`, — у `newlyRescued`; знайдений лише в `before` — у `lostRescue`; рядок, якого немає в одному з файлів, — у `notPaired`; три відмови (зліпок, issue, коміт) — точні тексти; CLI: розбір, коди, один рядок JSON.

- [ ] Тести → реалізація → гейт → коміт `feat(replay): replay:issue probes an issue's rows with this tree's lookup on a scratch copy of the snapshot`.

---

### Task 3: Сервіс — повторне використання зліпка, скінченне завершення, невідома відмова

**Files:** `src/data-agent/skills/snapshot-skill.ts`, `src/data-agent/start.ts`, `src/data-agent/index.ts`, `src/data-agent/env.ts`, `scripts/data-agent-client/cli.ts` + тести.

**Поведінка:**
- `snapshot`: якщо найновіший `*.db.gz` молодший за `DATA_AGENT_SNAPSHOT_REUSE_SECONDS` (типово 300, 0..3600; 0 вимикає), skill повертає його (ті самі метадані — зберігаються поруч у `<id>.json`, який пишеться атомарно разом із gzip і прибирається ретенцією та sweep разом із ним) і нічого не будує. Відповідь дістає `reused: boolean`.
- Завершення: на SIGTERM/SIGINT — `server.close()`, а через 5 с — `server.closeAllConnections()`; після закриття — `readDb.close()` і вихід 0. Якщо побудова зліпка ще триває — не чекати на неї (sweep прибере).
- CLI клієнта: відповідь REJECTED з текстом `refused: <щось>`, якого клієнт не знає, — код виходу 15 і stdout `{"refused":"unknown"}` (новіший сервер зі старішим клієнтом); таблиця кодів і її єдиний тест оновлюються.

**Тести (мінімум):** другий виклик у межах вікна повертає той самий `id` і `reused: true`, нова побудова не запускалась (лічильник `openSource`); після вікна — нова; `0` вимикає; метадані повторно використаного файла дорівнюють оригінальним; sweep і ретенція прибирають `.json` разом із `.db.gz` (точні переліки); завершення: відкрите з'єднання, що не закривається, не тримає `close()` довше за ін'єктований таймер (фейковий таймер, без справжніх 5 с); невідома відмова → 15 і точний JSON; єдиний тест-пін списку ключів оточення і таблиці кодів.

- [ ] Тести → реалізація → гейт → коміт `feat(data-agent): reuse a fresh snapshot, bounded shutdown, exit code for an unknown refusal`.

---

### Task 4: Юніт, деплой, перевірка на хості

**Files:** нові `deploy/wbb-data-agent.service`, `deploy/data-agent.env.example`, `deploy/install-data-agent.sh`, `scripts/data-agent-smoke.sh`; зміни в `deploy/deploy.sh`, `deploy/sudoers.d/warsaw-beer-bot` (або окремий файл поруч — як заведено в теці), `scripts/autodeploy/*` і перевірці `deploy-hold` — лише там, де наявні тести цього вимагають; тести поруч з наявними тестами деплою.

**Рішення (не переглядати):**
- Юніт: `User=wbb-data-agent`, `Group=wbb-data-agent`; `WorkingDirectory=/opt/warsaw-beer-bot`; `ExecStart=/usr/bin/node /opt/warsaw-beer-bot/dist/data-agent/index.js`; `EnvironmentFile=/etc/warsaw-beer-bot/data-agent.env`; `Environment=NODE_ENV=production`; `StateDirectory=wbb-data-agent`, `StateDirectoryMode=0700`; `Restart=on-failure`, `RestartSec=5`; `TimeoutStopSec=20`; `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `ReadOnlyPaths=/var/lib/warsaw-beer-bot`; `After=network-online.target warsaw-beer-bot.service`, **без** `Requires`/`PartOf` щодо бота (падіння одного не чіпає іншого).
- `data-agent.env.example`: усі ключі зі схеми `src/data-agent/env.ts` з коментарями; тест звіряє перелік ключів прикладу зі схемою (щоб приклад не відставав); примітка про `DATA_AGENT_ADJUDICATE_RESERVE < DATA_AGENT_SEARCH_DAILY_LIMIT` і про те, що `DATA_AGENT_PUBLIC_URL` — це і є адреса, якою користується клієнт.
- `install-data-agent.sh` (крок людини, раз): створює системного користувача без домашньої теки й оболонки, кладе юніт, перевіряє наявність і права env-файла (600, власник — користувач сервісу), `daemon-reload`, `enable --now`; ідемпотентний; нічого не видаляє.
- `deploy.sh`: після рестарту бота — якщо юніт `wbb-data-agent.service` встановлено (`systemctl cat` успішний), `sudo systemctl restart wbb-data-agent`; збій — попередження в stderr і той самий код виходу деплою, що й без нього. Якщо юніта немає — мовчки пропустити. Правило `sudoers` — рівно на цей рестарт.
- `scripts/data-agent-smoke.sh` (людина, після встановлення; нічого не пише в прод): перевірки зі списку «Host smoke test» у `final-review.md` обв'язки Б, кожна — рядок `ok`/`FAIL` з причиною, код виходу 0 лише коли всі `ok`; токен читає з env-файла через `sudo -u wbb-data-agent`, сам його не друкує; `adjudicate` запускає лише з явним `--issue`, який дає людина, і попереджає, що це витрачає бюджет; другий екземпляр сервісу не стартує ніколи.

**Тести (мінімум):** наявний тестовий набір деплою (`scripts/autodeploy/*.test.ts`, `scripts/deploy-rsync.test.ts`, перевірка `deploy-hold`) лишається зеленим; нові: `deploy.sh` у тестовій обв'язці репо — рестарт data-agent викликається, коли юніт є, і пропускається, коли немає; збій рестарту не змінює код виходу; `sudoers` проходить `visudo -c`-подібну перевірку, якщо така в репо вже є; ключі `data-agent.env.example` = ключі схеми; `install-data-agent.sh` і `data-agent-smoke.sh` проходять `bash -n` і `shellcheck`, якщо він у гейті.

- [ ] Тести → реалізація → гейт → коміт `feat(deploy): wbb-data-agent unit, deploy restart that cannot fail the bot's deploy, host smoke test`.

---

### Task 5: Документи й спеки

**Files:** новий `docs/data-agent.md`; `spec.md`; `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md`; `deploy/README.md` (посилання).

- `docs/data-agent.md` (українською): що це і чого воно не вміє; кроки людини для першого розгортання (користувач, env-файл, `install-data-agent.sh`, хостнейм у дашборді Cloudflare → `127.0.0.1:<порт>`, `data-agent-smoke.sh`, network secret у середовищі `wbb-agent`) — саме вони йдуть в опис PR 1б як кроки hold-у; контракт для викликача: команди CLI, форма stdout, **таблиця рішень** з `final-review.md` (код виходу / поля → що робити далі), одиниця бюджету й класи, типові значення і правило про резерв; доказ реплею: як зібрати (`origin/main` в окремому worktree і гілка, один зліпок), що цитувати в PR, **формулювання покриття** з `replay-links-coverage.md` з виправленнями з `final-review.md`; як людина застосовує сторінку вердиктів на стадіях 1–2 (файли 0600 під користувачем сервісу, вікно свіжості `apply` 4 години); відомі обмеження (рядок, що приєднався нижче курсора; тиха поломка пошуку посеред прогону; спершу напряму з IP сервера).
- `spec.md`: розділ data-agent оновити до фактичного стану (skills, бюджет, CLI, реплей, юніт), без дублювання `docs/data-agent.md`.
- Дизайн-спека: поправка 2 — усі пункти зі списку «Spec amendments» у `final-review.md` для **тіла** спеки (§1, §2.1, §2.2, §3, §5, §7, §8). Рядок секції «Для власника» про доказ реплею міняється **лише якщо власник це затвердив** — контролер скаже в диспатчі; інакше лишити як є й додати в «Питання до власника».

**Перевірка:** `npm run render-docs`, якщо документ потрапляє в рендер; посилання в документах резолвляться (наявний тест документів, якщо є); гейт.

- [ ] Документи → гейт → коміт `docs: data-agent operator and caller contract; spec.md and design spec amendment 2`.

---

## Після обв'язки В

Перебазування на `origin/main` зі змердженим #1017 (`git rebase --onto origin/main cd1a0409`), перенесення двох виправлень клієнта з `40a38f45` у новіший клієнт (дедлайн навколо кожного запиту; читання картки захищеним `fetch`), повний гейт, наскрізне рев'ю всієї гілки, cross-review, PR 1б з `[deploy:hold]` і міткою `deploy:hold`.
