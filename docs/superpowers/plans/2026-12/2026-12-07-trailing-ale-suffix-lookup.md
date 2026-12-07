# Узгодження суфікса «Ale» / «Fruit Ale» у пошуку Untappd (issue #927) — план реалізації

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Додати вузьке уточнення відмови `styleAleSuffixRescue` у `lookupBeer` (`src/domain/untappd-lookup.ts`), щоб рядки з короткою назвою основи й узгодженим ABV знаходили єдиного кандидата з кінцевим суфіксом `Ale` або `Fruit Ale` (`68275` `Mango 15°` → `Mango Fruit Ale`, `68326` `Piernikowe 18°` → `Piernikowe Ale`), не змінюючи глобальний `STYLE_WORDS` і `/match`.

**Architecture:** Чисте уточнення відмови в `lookupBeer` над `refusedStrictPools`, після `colonPrefixRescue` та `movedLetterRescue`, зі спільним прапорцем `rescueDecided`. Перевіряє первинну назву (`identityName`) на відсутність зрізаних `STYLE_WORDS` (`origClean === origIdent.value`), наявність узгодженого ABV з обох боків (`|cand.abv - abv| <= ABV_TOLERANCE`), клас алкоголю, відсутність прямого кандидата в пулі, обрізання виключно кінцевого `/\s+(?:fruit\s+)?ale$/` на базово-нормалізованій назві кандидата (`candClean`) та унікальність `bid`.

**Tech Stack:** TypeScript, Vitest (`npm test`), `replay:links`, `replay:issue`.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-07-trailing-ale-suffix-lookup-design.md`

**Нарізка (`detent-pr-slicing`):** Два малі завдання в одному PR (ядро `untappd-lookup.ts` + тести, далі оновлення `spec.md`, гейт, реплей і cross-review). Обидва виконуються inline, кожне зі своїм комітом і перевіркою.

---

### Task 1: Тести та реалізація `styleAleSuffixRescue` у `lookupBeer`

**Files:**
- Modify: `src/domain/untappd-lookup.test.ts`
- Modify: `src/domain/untappd-lookup.ts`

- [ ] **Step 1:** Додати в `src/domain/untappd-lookup.test.ts` тести з §3 спеки: позитиви для `68275` і `68326`, та негативи (відсутній ABV, суперечливий ABV, проміжний стиль `Session Fruit Ale`, міжстильовий захист `Dead Guy IPA` і `Mango IPA` через `descriptorRetry`, неоднозначність `Mango Ale` + `Mango Fruit Ale`, прямий кандидат `Islay Whisky Cask`, алкогольний клас).
- [ ] **Step 2:** Запустити `npm test -- src/domain/untappd-lookup.test.ts` і переконатися, що нові тести падають (червоні).
- [ ] **Step 3:** Додати `styleAleSuffixRescue(pool)` у `src/domain/untappd-lookup.ts` у `judge()` і в фінальний фолбек `lookupBeer()` після `colonPrefixRescue` і `movedLetterRescue` (спільний `rescueDecided`).
- [ ] **Step 4:** Запустити `npm test -- src/domain/untappd-lookup.test.ts` і переконатися, що всі тести зелені; закомітити з описом механізму.

---

### Task 2: Оновлення `spec.md`, повний гейт і доказ реплею

**Files:**
- Modify: `spec.md`

- [ ] **Step 1:** Додати опис `styleAleSuffixRescue` (#927) у `spec.md` поруч із `colon-prefix series rescue` (#746).
- [ ] **Step 2:** Закомітити `spec.md`, перевірити чисте дерево, виконати `npm run typecheck && npm test`.
- [ ] **Step 3:** Запустити `npm run cross-review -- --author agy`, розібрати знахідки (за потреби виправити й повторити гейт).
- [ ] **Step 4:** На фінальному коміті зібрати `replay:links` + `replay:diff` (`changed: 0`) і `wbb_replay_issue` + `replay:issue-diff` (`68275`, `68326` rescued).
EOF
