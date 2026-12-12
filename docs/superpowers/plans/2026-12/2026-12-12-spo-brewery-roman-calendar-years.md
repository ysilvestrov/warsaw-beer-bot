# Аліас SPO ↔ Nano Brasserie SPO та римські календарні роки (MMX–MMXXIX) у матчингу (issue #961) — план реалізації

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (- [ ]) syntax for tracking.

**Goal:** Врятувати 68459 (SPO Brewery / Petits Fruits Rogues Du Jardin, 5,7% → Nano Brasserie SPO — Petits Fruits Rouges Du Jardin MMXXV, id 6433389) без регресій на 68475 (дублі на Untappd) і без зміни збережених ключів eers.normalized_name та 
ormalizeBrewery.

**Architecture:**
1. Курований аліас ['spo', 'nano spo'] у src/domain/brewery-aliases.ts (без додавання 
ano у BREWERY_NOISE).
2. Спільні хелпери parseRomanCalendarYear і stripRomanCalendarYears для автономних токенів MMX–MMXXIX (2010–2029) у src/domain/normalize.ts; очищення без # у stripQueryTokenNoise. 
ormalizeName та 
ormalizeBrewery лишаються незмінними.
3. 
ameIdentity (src/domain/name-identity.ts) зрізає римські роки після 
ormalizeName до перевірки hasIdentity (із збереженням fallback на aseNormalize з estored: true).
4. eadOrdinaryNameDigits (src/domain/digit-identity.ts) додає автономні немарковані #/
o./
r. токени MMX–MMXXIX у years і маскує їх пробілом перед hasLetters; extractYear (src/domain/matcher.ts) читає і 19xx/20xx, і parseRomanCalendarYear.

**Tech Stack:** TypeScript, Vitest (
pm test), eplay:links, eplay:issue.

**Spec:** docs/superpowers/specs/2026-12/2026-12-08-spo-brewery-roman-calendar-years-design.md

**Нарізка (detent-pr-slicing):** Чотири малі завдання в одному PR (хелпери + 
ormalize/
ame-identity, digit-identity/matcher/rewery-aliases, інтеграційні тести #961 у untappd-lookup.moved-letter.test.ts, оновлення spec.md + гейт + cross-review + реплей). Усі виконуються inline зі своїми комітами.

---

### Task 1: Хелпери римських років у src/domain/normalize.ts і src/domain/name-identity.ts

**Files:**
- Modify: src/domain/normalize.test.ts
- Modify: src/domain/name-identity.test.ts
- Modify: src/domain/normalize.ts
- Modify: src/domain/name-identity.ts

- [ ] **Step 1:** Додати тести в src/domain/normalize.test.ts (parseRomanCalendarYear / stripRomanCalendarYears для MMX, MMXVI, MMXXV, MMXXIX, MMXXX, MM, IV, MMXXL, mmxxv-foo; незмінність 
ormalizeName('Petits Fruits Rouges Du Jardin MMXXV') і 
ormalizeBrewery('MMXXV Brewery'); stripQueryTokenNoise прибирає MMXXV, зберігає MMXXX і #MMXXV) та в src/domain/name-identity.test.ts (
ameIdentity зрізає MMXXV, зберігає MMXXX, повертає estored: true для 'MMXXV').
- [ ] **Step 2:** Переконатися, що тести падають до правки.
- [ ] **Step 3:** Реалізувати parseRomanCalendarYear, stripRomanCalendarYears, оновлення stripQueryTokenNoise і 
ameIdentity.
- [ ] **Step 4:** Запустити 
pm test -- src/domain/normalize.test.ts src/domain/name-identity.test.ts і закомітити.

---

### Task 2: digitIdentity, extractYear та курований аліас ['spo', 'nano spo']

**Files:**
- Modify: src/domain/digit-identity.test.ts
- Modify: src/domain/matcher.test.ts
- Modify: src/domain/digit-identity.ts
- Modify: src/domain/matcher.ts
- Modify: src/domain/brewery-aliases.ts

- [ ] **Step 1:** Додати тести в src/domain/digit-identity.test.ts (MMXXV ↔ 2025, MMXXV ↔ MMXXIV, MMXXIII (2023) без дубля, #MMXXV не в years, hasLetters: false для 'MMXXV') і в src/domain/matcher.test.ts (extractYear для MMXXV, MMXXX; reweryAliases('SPO Brewery') і reweryAliasesMatch з 'Nano Brasserie SPO').
- [ ] **Step 2:** Переконатися, що тести падають до правки.
- [ ] **Step 3:** Оновити eadOrdinaryNameDigits, extractYear і додати ['spo', 'nano spo'] в ALIAS_PAIRS.
- [ ] **Step 4:** Запустити 
pm test -- src/domain/digit-identity.test.ts src/domain/matcher.test.ts і закомітити.

---

### Task 3: Фікстури #961 у src/domain/untappd-lookup.moved-letter.test.ts та оновлення spec.md

**Files:**
- Modify: src/domain/untappd-lookup.moved-letter.test.ts
- Modify: spec.md

- [ ] **Step 1:** Додати фікстури #961 у src/domain/untappd-lookup.moved-letter.test.ts: 68459 → matched (id 6433389), негативний кейс без/із суперечливим ABV (6.0%) → 
ot_found, 68475 проти 3 кандидатів із дублем → 
ot_found.
- [ ] **Step 2:** Переконатися, що тести проходять (
pm test -- src/domain/untappd-lookup.moved-letter.test.ts) і закомітити.
- [ ] **Step 3:** Оновити spec.md (опис 
ameIdentity, stripQueryTokenNoise і eadNameDigits щодо MMX–MMXXIX) та закомітити.

---

### Task 4: Повний гейт, cross-review і доказ реплею

- [ ] **Step 1:** Перевірити git fetch origin main і за потреби зробити рібейс.
- [ ] **Step 2:** Запустити 
pm run typecheck && npm test.
- [ ] **Step 3:** Запустити 
pm run cross-review -- --author agy, виправити підтверджені знахідки (з повторним повним гейтом).
- [ ] **Step 4:** На остаточному коміті прогнати eplay:links + eplay:diff та wbb_replay_issue + eplay:issue-diff, перевірити захищені шляхи, запушити gy/issue-961-spo-roman-years через github_app_git_push і відкрити PR (Refs #961).
