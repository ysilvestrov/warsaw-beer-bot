# Розпізнавання скороченого ювілейного токена «<N>Y» (issue #953) — план реалізації

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Додати спільне розширення скороченого ювілейного токена `<N>Y` → `<N> years` (`1…99`) у `normalizeName` та `digitIdentity` з окремою перевіркою `anniversaryYears`, щоб рядок #953 (`68428`: `Moersleutel Brewery / 10Y Recovery 40°`) і майбутні крани з `<N>Y` узгоджувалися з `<N> Years` і в `lookupBeer`, і в `matchPrepared`, не плутаючи різні роки навіть за взаємного перекриття градусами Плато й не змінюючи `cleanSearchQuery`.

**Architecture:** Єдиний перетворювач `expandAnniversaryYearAbbrev(s)` у `src/domain/normalize.ts` (шаблон `/(?<![\p{L}\p{N}.,])([1-9]\d?)y(?![\p{L}\p{N}]|[.,]\p{N})/giu` → `' $1 years '`). `normalizeName` викликає його після `preserveDecimalIdentifiers(stripSearchNoise(s))` до `baseNormalize`; `cleanSearchQuery` не змінюється. У `src/domain/digit-identity.ts` `NameDigits` дістає необов'язкове поле `anniversaryYears?: string[]` (опускається, коли порожнє), `readOrdinaryNameDigits` викликає `expandAnniversaryYearAbbrev` після вирізання `ABV`/`ABV_LABELLED`/`GRADE` і `YEAR_APOSTROPHE_*`, а `digitIdentity` перевіряє `differentNonEmptySets` для `anniversaryYears` до порівняння градусів і звичайних чисел.

**Tech Stack:** TypeScript, Vitest (`npm test`), `replay:links`, `replay:issue`.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-08-anniversary-y-token-design.md`

**Нарізка (`detent-pr-slicing`):** Чотири малі завдання в одному PR (нормалізатор + тести, `digit-identity` + тести, інтеграційні тести `lookupBeer`/`matchPrepared`, оновлення `spec.md` + гейт + `cross-review` + доказ реплею). Усі виконуються inline зі своїми комітами.

---

### Task 1: Розширення `<N>Y` у `src/domain/normalize.ts`

**Files:**
- Modify: `src/domain/normalize.test.ts`
- Modify: `src/domain/normalize.ts`

- [ ] **Step 1:** Додати тести в `src/domain/normalize.test.ts` (позитивні `10Y Recovery 40°`, `10 Years: Recovery`, `(10Y) Recovery`, `3Y Anniversary Beer`, межі `1Y`/`99Y`; негативні `0Y`, `05Y`, `100Y`, `2024Y`, `WFP10Y`, `1.5y`, `10y.5`, `10yo`; незмінний `cleanSearchQuery('Moersleutel Brewery', '10Y Recovery 40°')`).
- [ ] **Step 2:** Переконатися, що `npm test -- src/domain/normalize.test.ts` падає на нових тестах.
- [ ] **Step 3:** Додати `expandAnniversaryYearAbbrev` у `src/domain/normalize.ts` та підключити в `normalizeName`.
- [ ] **Step 4:** Переконатися, що `npm test -- src/domain/normalize.test.ts` зелений; закомітити з описом механізму.

---

### Task 2: `anniversaryYears` та розширення `<N>Y` у `src/domain/digit-identity.ts`

**Files:**
- Modify: `src/domain/digit-identity.test.ts`
- Modify: `src/domain/digit-identity.ts`

- [ ] **Step 1:** Додати тести в `src/domain/digit-identity.test.ts` (`readNameDigits` для `10Y Recovery 40°`, `3Y Anniversary`, `10Y`, `10° Years`; `digitIdentity` для `10Y Recovery 40°` vs `10 Years: Recovery`, `12 Years: Recovery`, `3Y Recovery 5°` vs `5 Years: Recovery 3°`, `10Y Recovery` vs `Recovery 12°`; граничні `WFP10Y`, `1.5y`, `10y.5`, `2024y`, `0Y`, `10yo`).
- [ ] **Step 2:** Переконатися, що `npm test -- src/domain/digit-identity.test.ts` падає на нових тестах.
- [ ] **Step 3:** Додати `anniversaryYears?: string[]` до `NameDigits`, витягування й `expandAnniversaryYearAbbrev` у `readOrdinaryNameDigits`, та перевірку `differentNonEmptySets` у `digitIdentity`.
- [ ] **Step 4:** Переконатися, що `npm test -- src/domain/digit-identity.test.ts` зелений; закомітити з описом механізму.

---

### Task 3: Інтеграційні тести `lookupBeer` і `matchPrepared`

**Files:**
- Modify: `src/domain/untappd-lookup.test.ts`
- Modify: `src/domain/matcher.test.ts`

- [ ] **Step 1:** Додати тести сценарію #953 (`68428`) і негативні тести (`12 Years: Recovery`, `3Y Recovery 5°` проти `5 Years: Recovery 3°`) у `src/domain/untappd-lookup.test.ts` і `src/domain/matcher.test.ts`.
- [ ] **Step 2:** Переконатися, що `npm test -- src/domain/untappd-lookup.test.ts src/domain/matcher.test.ts` зелений; закомітити.

---

### Task 4: Оновлення `spec.md`, повний гейт, cross-review і доказ реплею

**Files:**
- Modify: `spec.md`

- [ ] **Step 1:** Оновити `spec.md` (розділ про `normalizeName` і #636 про `anniversaryYears` та незмінність `cleanSearchQuery`).
- [ ] **Step 2:** Закомітити `spec.md`, перевірити `git fetch origin main` і при потребі рібейс.
- [ ] **Step 3:** Запустити повний гейт `npm run typecheck && npm test`.
- [ ] **Step 4:** Запустити `npm run cross-review -- --author agy` і розібрати всі знахідки (після будь-яких правок повторити повний гейт).
- [ ] **Step 5:** На остаточному коміті прогнати `replay:links` + `replay:diff` (`changed: 0`) та `wbb_replay_issue` + `replay:issue-diff` (`68428` rescued), перевірити захищені шляхи, запушити гілку `agy/issue-953-anniversary-y-token` через `github_app_git_push` і відкрити PR (`Refs #953`).
