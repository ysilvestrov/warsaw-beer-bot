# План: CI вимагає «Allow edits by maintainers» у PR із форків

Спека: `docs/superpowers/specs/2026-12/2026-12-12-fork-maintainer-edits-design.md` (затверджено 2026-12-12).
Розмір: S, один PR. Виконання: inline одним автором — усі три задачі малі (повний код у плані/спеці, ≤ 2 файлів плюс тести, без нових рішень).

## Задача 1 — функція рішення і CLI

- `scripts/ci/maintainer-edits.ts`: `decide({ baseRepo, headRepo, headOwnerType, canModify })` → `skip | pass | exempt | fail` з повідомленням (спека §Зміна); CLI-обгортка читає `BASE_REPO`, `HEAD_REPO`, `HEAD_OWNER_TYPE`, `CAN_MODIFY` з env, друкує `::error::`/`::notice::`, код 1 лише на `fail`. Один файл без залежностей і без не-стираних конструкцій TS: його запускає `node` 24 зі зняттям типів.
- `scripts/ci/maintainer-edits.test.ts`: точний асерт на кожну гілку, включно з `headRepo === null`, `canModify === false` і невідомим значенням `CAN_MODIFY`.
- `tsconfig.scripts.json`: додати `scripts/ci/**/*`.

## Задача 2 — job у `ci.yml`

- Job `maintainer-edits` (лише `pull_request`; `permissions: contents: read, pull-requests: read`): checkout, `setup-node` 24, `gh api …/pulls/$N --jq .maintainer_can_modify` → `CAN_MODIFY`, решта полів із payload через env, `node scripts/ci/maintainer-edits.ts`.
- Агрегат `ci`: `needs` + `maintainer-edits`; на `pull_request` — `success`, інакше — `skipped`.

## Задача 3 — документи

- `spec.md` §5.9: новий пункт після «Runtime-образ».
- `.github/pull_request_template.md`, `CONTRIBUTING.md` за спекою.

## Гейт і PR

- `npm test && npm run typecheck` (корінь), рібейс на `origin/main`, гейт наново, `cross-review --author claude`, PR.
