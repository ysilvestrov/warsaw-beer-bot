# Замок по рядку: ядро

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Кроки — чекбокси.

**Мета:** рядок із чинним позитивним доказом розмикається щогодини сам; `closeout` розуміє рядок у польоті;
ручний `adjudicate --apply` не приймає доказу від чужого коду.

**Архітектура:** `unlockFixedOrphans` ділиться на дві незалежні частини — розмикання (лише БД, щотік) і звіт
`withheld` (GitHub, раз на добу). Стан «у польоті» — окрема функція поруч із `hasCurrentRescueProof`. Рішення
про відмову `--apply` — чиста функція, раннер лише друкує.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-26-per-row-unlock-design.md`

**Поза планом:** `docs/agent/triage-fixer.md` і його тести — план обв'язки, після наскрізного рев'ю ядра.
Виконання: інлайн у цій сесії (задачі ділять одні й ті самі файли сховища).

## Обмеження

- Схема, ключі `job_state` та їхній формат, формат файла вердиктів не міняються; міграцій немає.
- `state` у `closeout` — ті самі три значення; причина рядка в польоті —
  `free retry after positive replay pending`.
- `--force` стосується лише віку файла.

## Review Focus

- Частина 1 падає, а GitHub живий: звіт усе одно виходить, помилка видна у відповіді (задача 1).
- GitHub повернув помилку вже після розмикання: `unlocked` не губиться (задача 1).
- Issue створене між запитом до GitHub і записом звіту: його рядок не потрапляє в `withheld` (задача 1).
- Рядок у польоті перейменовано: `blocked`, а не `rescued` (задача 2).
- `--apply` із git-чекауту, де лежить старий `dist/REVISION`: відмова (задача 3).

### Задача 1: дві частини замка

**Файли:** `src/jobs/unlock-fixed-orphans.ts`, `.test.ts`; коментар над cron у `src/index.ts`; коментар
`lockedRowPredicate` у `src/storage/beers.ts`; коментар `markUnrescued` у `src/storage/enrich_failures.ts`.

**Інтерфейс:** `unlockFixedOrphans(deps): Promise<UnlockOutcome>` — сигнатура та сама. `unlocked` рахує
частину 1 завжди; `error` — тексти обох збоїв через `; `. Функція не кидає.

- [x] Тести: доказ розмикає рядок відкритого issue, сусід без доказу лишається; зміна назви, ABV,
  `untappd_lookup_count`, `rearm_count` — по випадку, не розмикає; `github: null`, помилка GitHub, 100 відкритих,
  `done_today` — рядок розімкнено, `unlocked: 1` і відповідна причина; збій запису звіту не відкочує
  розмикання; збій розмикання не заважає звіту; закрите issue без доказу — `withheld`.
- [x] Побачити їх червоними, реалізувати: транзакція `.immediate()`; до запиту — список замкнених, у транзакції
  звіту лишаються тільки ті з них, хто досі замкнений.
- [x] Зелені; коміт.

### Задача 2: рядок у польоті в `closeout`

**Файли:** `src/storage/enrich_failures.ts` (`isRescueInFlight(db, beerId, issueNumber): boolean`),
`src/jobs/orphan-closeout.ts`, `.test.ts`.

- [x] Тести — рядки таблиці П2 спеки: доведено; після розмикання; після `blocked`; після `not_found`; після
  тріажу назад. Далі: новий `rescued` у польоті лишає `rescued` і другого ретраю не дає; новий `unrescued` —
  `blocked`; перейменований у польоті — `blocked`; ще один ре-арм без нового доказу — `blocked`.
- [x] Реалізувати, зелені, коміт.

### Задача 3: ревізія в ручному `adjudicate`

**Файли:** `src/release/deployed-revision.ts` (`deployedTreeRevision(root: string): DeployedRevision`),
`src/jobs/adjudicate-apply.ts` (`refuseVerdictFile(file, { nowIso, force, revision }): string | null`),
`scripts/adjudicate-runner.ts`, тести обох модулів, `scripts/adjudicate-runner.test.ts`.

- [x] Тести: дерево з `.git` (тека або файл) → `null` навіть із `dist/REVISION`; без `.git` — sha; `rescued` із
  порожньою, відсутньою чи чужою ревізією — відмова і з `force`; невідома власна ревізія — відмова; лише
  `unrescued` без ревізії — без відмови; вік — як досі. Раннер із чекауту: код 1, БД не змінено.
- [x] Реалізувати, зелені, коміт.

### Задача 4: `spec.md` і копія прод-БД

- [x] `spec.md`: `unlocked_at`, «Замок за фіксом», «Адюдикація», «Закриття issue».
- [x] Прогін частини 1 на копії зліпка: розімкнено рівно рядки з чинним доказом (очікувано 34150, 34986, 68459).
- [x] Повний гейт, перехресне рев'ю як наскрізне рев'ю ядра; далі — план обв'язки.
