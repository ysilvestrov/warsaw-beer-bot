# Результати агентів у щоденному статусі — план периферії

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** агент Claude відмічає кожен прогін (`run-start`), а документація описує нове ядро.

**Architecture:** ядро (`agent_runs`, скіл `run-start`, читач GitHub, підсистема «Агенти») уже на гілці, наскрізне рев'ю закрите комітом `a8408dd1`. Периферія — текст інструкції агента з тестом, `spec.md`, `docs/data-agent.md` і smoke-скрипт data-agent.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-12-agent-daily-metrics-design.md`

## Global Constraints

- Крок відмітки — після кроку 4 розділу 2 (`npm ci` у `/home/user/wbb-main`), до вибору роботи; без повтору; будь-який код — прогін триває; таблиця розділу 12 до нього не застосовується.
- §1: «у прод пишеш рівно три речі» — `apply`, `decide`, `run-start --agent claude` (лише крок 4а, раз на прогін).
- Гейт кожної задачі: `npm test && npm run typecheck`.

## Вхід із наскрізного рев'ю ядра

Знахідки 1–5 виправлено в `a8408dd1` (одна збірка звіту на дату в процесі, тести зупинки гортання й меж вікна, регістр логіна, тіло спеки звірено з кодом). Нове, знайдене під час цього плану: `scripts/data-agent-smoke.sh` пінить список скілів картки — без `run-start` у ньому наступний ручний smoke впав би на `agent-card`.

---

### Task 1 (інлайн): smoke-скрипт знає `run-start`

**Files:** `scripts/data-agent-smoke.sh`, `scripts/data-agent-smoke.test.ts`

- [ ] Очікуваний список картки — `adjudicate,apply,closeout,decide,run-start,search,snapshot`; дефолтна картка тестів — сім скілів; новий тест: картка без `run-start` — `FAIL agent-card`, обидва списки названо.
- [ ] Гейт, коміт.

### Task 2 (інлайн): інструкція агента

**Files:** `docs/agent/triage-fixer.md`, `scripts/agent-instruction.test.ts`

- [ ] §1 «рівно дві речі» → «рівно три речі» з `run-start`; «Коли зупинятися» — виняток для кроку 4а.
- [ ] §2 крок 4а з командою
  `. /tmp/wbb-agent/env.sh && cd /home/user/wbb-main && npm run -s data-agent -- run-start --agent claude > /tmp/wbb-agent/run-start.json 2> /tmp/wbb-agent/run-start.err; echo "exit $?"`;
  «Слід» розділу 2 називає рядок `agent_runs`.
- [ ] §12: речення, що крок 4а таблиці не підкоряється.
- [ ] Тести: команда рівно один раз і з `--agent claude`; «рівно дві речі» відсутнє, «рівно три речі» з `run-start` є; виняток у §12 і в «Коли зупинятися».
- [ ] Гейт, коміт.

### Task 3 (інлайн): `spec.md` і `docs/data-agent.md`

- [ ] `spec.md`: рядок `dailyStatus` — підсистема «Агенти» і розділ «Агенти»; розділ Data-agent — скіл `run-start` і три записувачі; таблиця `agent_runs` (міграція 53).
- [ ] `docs/data-agent.md`: §1 (скіли, три записувачі), §2 очікуваний список картки, §5.2 команда й відповідь, §5.3 коди 11/19 для `run-start`.
- [ ] Гейт, коміт.
