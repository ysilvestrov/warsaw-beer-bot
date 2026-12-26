# Щоденний статус показує результат фабрики — план

**Спека:** `docs/superpowers/specs/2026-12/2026-12-26-factory-outcome-status-design.md`. Один PR, виконується в цій
самій сесії.

1. **Виходи з issue** (`src/storage/schema.ts` v54, `src/storage/orphan_exits.ts`): таблиця, тригер, підрахунок,
   прибирання; `cleanup-polluted-ontap.ts` забирає вихід при злитті сироти із сиротою.
2. **Лічильники** (`src/storage/stats.ts`, `status_snapshots.ts`): крани, свіжі паби, злінковані рядки; необов'язкові
   поля знімка.
3. **GitHub** (`src/jobs/factory-activity.ts`; спільний запит із дедлайном — `src/infra/github-get.ts`; `agent-activity.ts` лишається зі своїм,
   бо рефакторинг іде окремим PR).
4. **Правило й розділ** (`src/domain/status/factory.ts`, `evaluate.ts`, `agents.ts`, `render.ts`, `daily-status.ts`).
5. **Документи**: `spec.md`, статус спеки.

Б теж додає міграцію 54: хто мерджиться другим, бере наступний номер.
