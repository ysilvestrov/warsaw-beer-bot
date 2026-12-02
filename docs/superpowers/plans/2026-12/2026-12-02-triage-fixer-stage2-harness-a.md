# Triage fixer, стадія 2 — обв'язка А: те, без чого інструкція агента не працює

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Закрити в коді прогалини, які знайшли наскрізне рев'ю ядра стадії 2 і AI-рев'ю PR #1020, так щоб інструкція агента (обв'язка Б) описувала механізми, які справді тримають: ревізія не бреше при ручному деплої, гейт прив'язаний до коміту, пара реплеїв `main`/гілка вміщується в бюджет, клієнт відрізняє «коміт не з `main`» від «не задеплоєно».

**Architecture:** Жодного нового компонента. Чотири точкові зміни в `deploy/deploy.sh`, `scripts/cloud-agent/gate.sh`, `scripts/replay/*`, `scripts/data-agent-client/cli.ts`, одна — у відповіді `adjudicate`. Інструкція `docs/agent/triage-fixer.md`, мітки й рутина — план обв'язки Б, після наскрізного рев'ю цього плану.

**Tech Stack:** як у ядрі стадії 2.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§3, §4.1, §4.2, §8; поправка 3).

**Вхід:** `.superpowers/sdd/2026-12-02-triage-fixer-stage2-core/final-review.md` у worktree `triage-fixer-stage2` (PART 4 і розділ HARNESS) та другий коментар із розбором AI-рев'ю на PR #1020 (знахідки 3, 16, 17).

**Нарізка на PR:** обв'язки А і Б ідуть одним PR 2б, якщо наскрізне рев'ю А не знайде причини ділити. `deploy/deploy.sh` не є hold-шляхом (перевірено в ядрі), тож `[deploy:hold]` не очікується; виконавець задачі 1 перевіряє це ще раз.

## Global Constraints

- Усі обмеження плану ядра стадії 2 чинні (`2026-12-02-triage-fixer-stage2-core.md`, розділ «Global Constraints»).
- `deploy.sh`: жоден наявний рядок, який закріплюють `deploy/sudoers.d/*`, не змінюється; новий код не може завалити деплой бота; сумнів про те, який коміт зібрано, завжди дає `dirty`, ніколи sha.
- Реплей не стверджує більше, ніж виміряв: кожне число має поруч знаменник і лічильники непробуваного.
- Тести: точні асерти, без умов, межі й помилки покриті, очікуване не обчислюється продакшн-логікою; жодних справжніх мережевих викликів, `sudo`, `systemctl`.
- Кожна задача закінчується повним гейтом (`npm test && npm run typecheck && npm run build`, для bash — `bash -n`) і комітом із рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

---

### Task 0 (spike, нічого не комітить): маркер `detent cross-review` у хмарі після `git fetch --unshallow`

Виконує контролер рутиною `trig_012yvdwurQhy1P2rq8YocUjd` (спершу `update`, потім `run`).

- [ ] У свіжій сесії: чи існує користувач `wbbagent` і `/opt/wbb-gate` **до** будь-яких дій (тобто чи власник уже вставив новий setup script); `git fetch --unshallow origin`; локальна гілка з одним тривіальним комітом; `npx --no-install detent cross-review --author claude` — stdout, останні рядки stderr, код виходу.
- [ ] У ledger: точний рядок маркера (`PR marker: …`) і код. Це вхід для інструкції (обв'язка Б) і для речення §4.2 спеки про маркер `failed (…)`.

### Task 1: `deploy.sh` і `gate.sh` — три знахідки рев'ю #1020

**Files:** `deploy/deploy.sh`, `scripts/autodeploy/deploy-data-agent.test.ts`; `scripts/cloud-agent/gate.sh`, `scripts/cloud-agent/cloud-agent.test.ts`; `docs/data-agent.md`, `spec.md` (по реченню).

- **Ревізія при перемиканні коміту (знахідка 3).** У момент запису `dist/REVISION` ще раз прочитати `git rev-parse --verify 'HEAD^{commit}'`; якщо команда впала або результат не дорівнює `TARGET_SHA` — `dirty`. Сценарій тесту: `HEAD` = A при допуску, B при записі, дерево чисте обидва рази → у файлі `dirty`.
- **Базлайн автодеплою (знахідка 16).** Остання перевірка перед `record-deployed.sh` вважає збій `git status` брудним деревом (сьогодні тихий збій дає порожній вивід і читається як «чисто»), і так само порівнює `HEAD` з `TARGET_SHA`: інший коміт → базлайн очищається. Тести на обидва випадки.
- **Маркер і код виходу гейта (знахідка 17).** Батьківський процес звіряє останній рядок дитини з її кодом: `GATE: PASS` лише з кодом 0, `GATE: FAIL …` лише з ненульовим. Розбіжність → батько друкує `GATE: FAIL preflight` останнім рядком, код 3, у stderr — обидва значення.
- **Гейт називає, що він перевіряв.** Перед кроками, в stderr: `gate tree: <sha> clean` або `gate tree: <sha> dirty` (за `git status --porcelain` дерева, з якого запущено; від root — джерельного, до копіювання). Це рядок, який інструкція вимагатиме цитувати поруч із `GATE: PASS`.
- [ ] тести → реалізація → `bash -n` обох → повний гейт → коміт `fix(deploy,cloud-agent): the revision stamp and the baseline follow HEAD, the gate cross-checks its marker and names its tree`.
- [ ] Перевірити `deploy-hold-check.ts` на шляхах цього коміту й записати результат у звіт.

### Task 2: `replay:issue --max-rows <n>`

**Files:** `scripts/replay/cli.ts`, `scripts/replay/issue.ts` (+ тести), `docs/data-agent.md` §6.

**Чому.** Пара прогонів (`main`, потім гілка) ділить один денний клас `search`. Без межі прогін `main` може з'їсти бюджет, і гілці не лишиться рядків для пари — доказ частини 2 виходить непарним.

- Прапорець `--max-rows <n>` (ціле ≥ 1; без нього — як сьогодні). Проба зупиняється після `n` рядків, які **були пробувані** (рядок, пропущений без проби, межу не витрачає); порядок рядків — наявний, детермінований (`beer_id` зростає), тож обидва прогони з тим самим `n` на тому самому зліпку беруть той самий префікс.
- Файл реплею і stdout дістають `maxRows: <n>|null` і `stoppedBy: "max-rows"` (новий варіант поруч із `"budget"`, `"refused"`, `null`); рядки після межі рахуються в `unreached`, як при зупинці за бюджетом. Закриваюча канарка виконується й при зупинці за межею.
- `replay:issue-diff`: якщо `maxRows` двох файлів різні — stderr-попередження `replay: the two runs used different --max-rows (<a> vs <b>) — only rows probed by both are compared`, код виходу не міняється; обидва значення у stdout (`maxRowsBefore`, `maxRowsAfter`).
- Парсер файлу реплею приймає файл без поля `maxRows` (старий формат) як `null`.
- [ ] тести: межа 1 / рівно кількість рядків / більша за неї; пропущений без проби рядок не витрачає межу; `stoppedBy` і `unreached` точні; `--max-rows 0`, `-1`, `1.5`, `abc` → usage, код 2; diff із різними межами; старий файл без поля.
- [ ] `docs/data-agent.md` §6: прапорець, як ділити бюджет (`n` = ⌊(`budgetRemaining.search` − 4) / (2 × K)⌋ з поясненням звідки 4 — дві канарки на прогін — і прикладом на типових 300/90/8), що цитувати в PR.
- [ ] повний гейт → коміт `feat(replay): replay:issue --max-rows — the main and branch runs fit one search budget`.

### Task 3: клієнт і відповіді — три малі речі

**Files:** `scripts/data-agent-client/cli.ts` (+ тест), `src/data-agent/skills/adjudicate-skill.ts` (+ тест), `scripts/replay/links.test.ts`, `docs/data-agent.md`.

- **`deployed --contains`: коміт має бути на `origin/main`.** Перед порівнянням із ревізією сервера: `git --no-replace-objects merge-base --is-ancestor <commit> origin/main`. Не предок (код 1) → код 21, stderr `data-agent: <commit> is not on origin/main — pass the merge commit of the fix (merge_commit_sha), not the branch head`; `origin/main` невідомий (128) → 21 з підказкою `git fetch origin main`. Так голова гілки після rebase-мерджу не читається як «не задеплоєно» (20) назавжди.
- **`adjudicate` називає `callsPerRow`.** Кожна з трьох гілок відповіді дістає `callsPerRow: <число з env сервісу>` — клієнт і інструкція рахують розмір прогону зі значення сервера, а не з типового числа в документі.
- **Борг тесту (спека §7).** `scripts/replay/links.test.ts`: тест із підмінним `matchPrepared`, який на одному й тому самому зліпку дає іншу відповідь для одного лінка → `replay:diff` показує рівно цей лінк у `changed`.
- [ ] тести → реалізація → документ (таблиця кодів `deployed`, поле `callsPerRow`) → повний гейт → коміт `feat(data-agent): deployed refuses a commit that is not on main; adjudicate names callsPerRow; stubbed-matcher replay test`.

---

## Свідомо не в цьому плані

- Рядок про юніт `wbb-data-agent` у щоденному звіті бота: це зміна коду бота (він мав би опитувати чужий юніт), а не обв'язки агента. Лишається в списку стадії 3; до того збій юніта видно в попередженні деплою і з відмови клієнта (код 1), яку агент публікує коментарем.
- `codeRevision` у збереженому файлі вердиктів: потрібне перед `apply` стадії 3 і зачіпає формат, який читає `adjudicate --apply` (сумісність при відкаті) — окрема задача PR 3. На стадії 2 ревізію несе повідомлення агента людині.

## Після цього плану

Наскрізне рев'ю (найсильніша модель), одна хвиля правок, потім план обв'язки Б: `docs/agent/triage-fixer.md` (порядок вибору роботи, послідовність перед закриттям з кодами виходу, гейт, чернетки поза чекаутом, шаблон блоку «Доказ реплею», ліміт довільних пошуків), мітки `agent:*`, рутина за розкладом, поправка 4 до спеки (§4.2 про маркер cross-review за результатом задачі 0, §8 рядок «Повний гейт пройшов» → П15 і прив'язка до дерева).

## Self-review

- Покриття входу: знахідки #1020 № 3, 16, 17 — задача 1; HARNESS 2 — задача 2; HARNESS 3 (гейт і коміт) — задача 1; HARNESS 5 — задача 0; HARNESS 6 і `callsPerRow`, тест із підмінним матчером — задача 3; HARNESS 1, 4, 7 (інструкція, мітки, рутина, шаблон) — обв'язка Б; рядок щоденного звіту і `codeRevision` у файлі вердиктів — названо як відкладені, з причиною.
- Імена: `maxRows`, `maxRowsBefore`/`maxRowsAfter`, `stoppedBy: "max-rows"`, `callsPerRow`, рядок `gate tree: <sha> clean|dirty` — однакові в задачах і в переліку для обв'язки Б.
- Спільні файли: `docs/data-agent.md` правлять задачі 1, 2, 3 — різні розділи (§2/§8, §6, §5); `scripts/data-agent-client/cli.ts` — лише задача 3; `scripts/replay/cli.ts` — лише задача 2.
