# Тижневі рішення: ядро (сервіс)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Кроки — чекбокси.

**Мета:** сервіс уміє виконати змерджене «ні», «відкласти» й «повторити», перемап рядка без issue і пробу
таких рядків; інструкція агента про це ще не знає.

**Спека:** `docs/superpowers/specs/2026-12/2026-12-26-weekly-decisions-design.md`

**Поза планом:** `docs/agent/triage-fixer.md`, `src/domain/agent-activity.ts` — план обв'язки, другий PR,
після деплою цього. Виконання: інлайн (задачі ділять схему рішення й сховище).

## Обмеження

- Міграція 54 — одна nullable-колонка, без бекфілу. Нових причин відмови `decide` немає.
- `adjudicate`, `apply` і формат файла вердиктів не міняються.
- Лічильник лукапів змінює лише `retry`.

## Review Focus

- Рядок змінився між читанням і записом: відкочено весь файл (задача 2).
- Відповідь `decide` загубилася: повтор не дає другого безкоштовного лукапу (задача 2).
- `retry`, який уже злінкував рядок, — виконаний, а не застарілий (задача 2).
- Названий для проби рядок має issue: помилка, а не тихий пропуск (задача 4).
- Рядок із «ні», у якого кандидати зникли: клас лишається (задача 1).

### Задача 1: колонка й сховище

`src/storage/schema.ts`, `enrich_failures.ts`, `snapshot-allowlist.ts`.

- [x] `decision_id`; `recordEnrichFailure` не чіпає вердикт, поки вона є; новий вердикт її чистить

### Задача 2: `release` у файлі рішення й `decide`

`src/domain/decision-file.ts`; `src/data-agent/skills/decide-release.ts`:
`examineRelease(db, d): ReleaseState`, `writeRelease(db, d, atIso): number[]`; `decide-skill.ts`.

- [x] Схема, стан до зміни, «вже зроблено», запис усе або нічого

### Задача 3: перемап із `0` і лінтер

`decide-remap.ts` (`issueOf(from)`), `scripts/decisions/lint.ts`, `pr-scope.sh`, `check-remap.ts`.

- [x] Рядок без issue переїжджає; спільна перевірка циклів із вузлом 0

### Задача 4: проба рядків без issue

`src/jobs/adjudicate-issue-rows.ts`: `ProbeScope = number | { beerIds: number[] }`, `probeRows(deps, scope)`;
`scripts/replay/*`: `--beer-ids`.

- [x] Рівно один із `--issue` / `--beer-ids`; `issue: null` у файлі

### Задача 5: документи

- [x] `spec.md`, `docs/data-agent.md`, `decisions/README.md`, `CLAUDE.md`, `AGENTS.md`
