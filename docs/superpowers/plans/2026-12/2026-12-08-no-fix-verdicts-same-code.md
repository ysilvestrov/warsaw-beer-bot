# План: вердикти без фіксу — `deployed --same-code`

Спека: `docs/superpowers/specs/2026-12/2026-12-08-no-fix-verdicts-same-code-design.md` (затверджено мерджем #1054).
Розмір S, один PR, без `[deploy:hold]`. Виконання: `superpowers:executing-plans`, усе інлайн; рев'ю всієї
гілки — окремий рецензент перед PR.

## Задача 1 — клієнт `deployed --same-code <M>`

Файли: `scripts/data-agent-client/cli.ts`, `scripts/data-agent-client/cli.test.ts`.

- `CliArgs`: варіант `{ command: 'deployed'; sameCode: string }`; у `deployed` обидва прапорці
  необов'язкові, рівно один: жодного — `deployed needs --contains <commit> or --same-code <commit>`,
  обидва — `--contains and --same-code cannot be used together`; правило sha — `<прапорець> must be a full
  40-digit lowercase hex commit sha` (текст для `--contains` не змінюється).
- `DeployedDeps.run(command, args, input?)` — stdin для предиката; `runLocal` передає `input` у
  `spawnSync`. `DeployedDeps.withFiles(files, use)` — приватна тека (`mkdtemp`, файли 0600 `wx`), після
  `use` видаляє рівно ці файли й теку (без рекурсії); реальна реалізація `withPrivateFiles` експортується.
- Спільна преамбула з `--contains` (healthz, `revision`, shallow, «на `origin/main`») виноситься в
  helper без зміни повідомлень і порядку викликів git.
- `runSameCode`: кроки 3–5 спеки; stdout `{revision, sameCode, settled, uptimeSeconds, shipping}` і
  `shippingTruncated: true` лише при обрізанні (20 шляхів).
- Тести: таблиця з тіла спеки («Тести клієнта») на заглушках + `runLocal` передає stdin + один тест на
  справжньому git (тимчасовий репо зі справжніми `deploy/ships.sh` і `deploy/rsync-filter`: документ → 0,
  `src/` → 20, `git mv src/legacy.ts docs/legacy.ts` → 20 зі `src/legacy.ts`).

## Задача 2 — інструкція агента

Файли: `docs/agent/triage-fixer.md` (розділ 4, крок 10) і її тест-охоронець.

- п. 1: `deployed --same-code <M>`, рядок зупинки «вердикти не застосовано: сервіс виконує інший код,
  ніж проба (`deployed --same-code` — код <rc>, `revision` <revision або —>, шляхи: <shipping або —>)»;
  `R` := `revision`.
- Усі «`codeRevision` = `M`» кроку 10 → «= `R`». Розділ 11 не чіпати.
- Охоронець: нова команда й рядок присутні, `jq … same` і `--contains <M>` у кроці 10 відсутні.

## Задача 3 — документи

`spec.md` (абзац «Клієнт»), `docs/data-agent.md` (що доводить `--same-code` і чого ні), `USAGE` клієнта
(зроблено в задачі 1).

Гейт після кожної задачі: `npm test && npm run typecheck`.
