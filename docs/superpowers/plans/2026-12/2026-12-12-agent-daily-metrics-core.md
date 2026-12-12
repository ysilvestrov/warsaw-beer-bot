# Результати агентів у щоденному статусі — план ядра

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** таблиця `agent_runs`, скіл data-agent `run-start` з клієнтом, читач записів агентів на GitHub і підсистема «Агенти» щоденного статусу.

**Architecture:** data-agent пише рядок прогону короткоживучим записуваним хендлом (як `apply`). Бот перед складанням статусу асинхронно читає GitHub REST (PR і коментарі за попередню варшавську добу) і передає результат як `Avail` у синхронний `collectStatusInputs`, який сам рахує прогони з `agent_runs`. Класифікація записів GitHub — чисті функції в `src/domain/agent-activity.ts`.

**Tech Stack:** TypeScript, better-sqlite3, zod, Vitest, GitHub REST через `fetch`.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-12-agent-daily-metrics-design.md`

## Global Constraints

- Агенти: `'claude' | 'agy'`; відстежувані прогони — `TRACKED_AGENTS = ['claude']` у `src/domain/status/rules.ts`.
- Доба — попередня варшавська календарна доба `[from, to)`, `to = warsawDayStartUtc(now)`.
- Вид PR — за всією частиною гілки після `issue-<N>-`: рівно `spec`/`spec-2`/`spec-3` — специфікація; рівно `decision` чи `decision-<k>`, `k` = 2…99 — рішення; інше — PR.
- Claude: `user.login` = власник репо, `author_association` `OWNER`, `performed_via_github_app.slug` `claude` (для PR — з `GET /issues/<n>`). AGY: `user.login` `wbb-triage-fixer[bot]` (для коментарів ще й `app` `wbb-triage-fixer`).
- Закриття — коментар-запис агента, що починається `**triage-fixer: закриття**`, `created_at` у вікні; issue раз на агента.
- 🟡 лише: 0 прогонів у відстежуваного агента; прогони чи GitHub не прочитано. Червоного немає.
- Тести: точні асерти, без розгалужень, межі вікна. Гейт кожної задачі: `npm test && npm run typecheck`.
- Міграція — expand; асерт версії лише своєї (`WHERE version = 53`).

---

### Task 1: таблиця `agent_runs` і сховище

**Files:**
- Modify: `src/storage/schema.ts` (міграція 53)
- Create: `src/domain/agents.ts`, `src/storage/agent_runs.ts`
- Test: `src/storage/agent_runs.test.ts`

**Interfaces:**
- Produces: `AGENT_IDS`, `type AgentId`, `AGENT_LABEL: Record<AgentId,string>` (`Claude`, `AGY`); `recordAgentRun(db, agent, atIso): number`; `countAgentRuns(db, fromIso, toIso): Record<AgentId, number>`; `pruneAgentRuns(db, beforeIso): void`.

- [ ] Тест: міграція пише v53 і таблицю; `CHECK` відкидає `'other'`; `countAgentRuns` рахує `[from, to)` (рядок рівно на `to` не входить, на `from` входить) і дає нулі для агента без рядків; `pruneAgentRuns` видаляє лише строго старші.
- [ ] Міграція:
  ```sql
  CREATE TABLE IF NOT EXISTS agent_runs (
    id         INTEGER PRIMARY KEY,
    agent      TEXT NOT NULL CHECK (agent IN ('claude', 'agy')),
    started_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs (started_at);
  ```
- [ ] Сховище: три функції вище, `started_at` порівнюється як ISO-рядок (усі пишуться `toISOString()`).
- [ ] Гейт, коміт.

### Task 2: скіл `run-start` і клієнт

**Files:**
- Create: `src/data-agent/skills/run-start-skill.ts` + тест
- Modify: `src/data-agent/skills/apply-skill.ts` (експорт `refusalOf` як `sqliteRefusal`), `src/data-agent/start.ts` (реєстрація після `decide`), `src/data-agent/start.test.ts` (список скілів), `scripts/data-agent-client/cli.ts` + `cli.test.ts`

**Interfaces:**
- Consumes: `recordAgentRun`, `AGENT_IDS`.
- Produces: скіл `run-start`, вхід `z.strictObject({ agent: z.enum(AGENT_IDS) })`, `maxConcurrent` 2, відповідь `{ runId: number, agent, startedAt }`; CLI `run-start --agent <claude|agy>`.

- [ ] Тест скіла: запис рядка з часом із `now`; `openWritable` кидає `SQLITE_READONLY` → `refused db_not_writable`, рядка немає; `sameDatabase()` false → `db_not_writable`, `openWritable` не викликано; хендл закрито.
- [ ] Скіл за зразком `applySkill`: `sameDatabase` до й після open, `finally close`.
- [ ] CLI: `COMMANDS['run-start'] = { '--agent': { required: true } }`, значення поза `claude|agy` — UsageError; payload `{ skill: 'run-start', agent }`; рядок у `USAGE`. Тести парсера: валідний, невідомий агент, без прапорця.
- [ ] Гейт, коміт.

### Task 3: класифікація й читач GitHub

**Files:**
- Create: `src/domain/agent-activity.ts` + тест, `src/jobs/agent-activity.ts` + тест

**Interfaces:**
- Produces:
  ```ts
  export interface AgentCounts { specs: number; prs: number; decisions: number; closed: number }
  export type PrKind = 'spec' | 'decision' | 'pr';
  export function agentBranch(ref: string): { agent: AgentId; issue: number; kind: PrKind } | null;
  export interface RawPull { number: number; created_at: string; head: { ref: string; repo: { full_name: string } | null }; user: { login: string } | null; body: string | null }
  export interface RawIssueMeta { user: { login: string } | null; author_association: string; performed_via_github_app: { slug: string } | null }
  export interface RawComment { created_at: string; issue_url: string; body: string | null; user: { login: string } | null; author_association: string; performed_via_github_app: { slug: string } | null }
  export function isAgentRecord(agent: AgentId, rec: RawIssueMeta, owner: string): boolean;
  // jobs:
  export async function readAgentActivity(cfg: { token: string; repo: string; fetchImpl?: typeof fetch }, from: string, to: string): Promise<Avail<Record<AgentId, AgentCounts>>>;
  ```
- [ ] Тести `agentBranch`: `claude/issue-964-spec` spec; `agy/issue-961-spec-2` spec; `claude/issue-942-decision` / `-decision-12` decision; `claude/issue-964-parser-design-spec` pr; `claude/issue-1-decision-1` → `null` (`k` лише 2…99, а як `<slug>` перше слово `decision` заборонене); `claude/issue-0x-foo` null; `feature/x` null; `claude/issue-964-spec-4` null (суфікс 4 не існує, а перше слово `spec` заборонене).
- [ ] Тести `isAgentRecord`: claude з маркером — так; власник без маркера — ні; AGY бот — так; AGY коментар з іншим app — ні.
- [ ] Читач (фейковий `fetch` з маршрутами): сторінкування PR до `created_at < from`; межі вікна; PR власника на `claude/…` без маркера не рахується; перший рядок тіла з іншим `#N` не рахується; чужий repo голови не рахується; два коментарі «закриття» одного issue — одне; коментар до `from` (оновлений пізніше) не рахується; HTTP 500 → `{ ok:false, reason:'GitHub 500' }`.
- [ ] Гейт, коміт.

### Task 4: підсистема й розділ «Агенти»

**Files:**
- Modify: `src/domain/status/types.ts` (`SubsystemId` += `'agents'`, `AgentsInputs`, поле `agents` у `StatusInputs`), `rules.ts` (`TRACKED_AGENTS`), `evaluate.ts` (`evaluateAgents`, у `evaluateAll` перед `infra`), `render.ts` (назва, розділ «Агенти» після «Події»), `test-inputs.ts`, `src/jobs/status-inputs.ts` (прогони, опція `agentsGithub`), `src/jobs/daily-status.ts` (асинхронне читання перед `buildDailyReport`, `pruneAgentRuns`), `src/index.ts` (токен у deps)
- Create: `src/domain/status/agents.ts` (`agentLines`, `pluralUk`) + тест
- Test: `evaluate.test.ts`, `render.test.ts`, `daily-status.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 3.
- Produces: `interface AgentsInputs { runs: Avail<Record<AgentId, number>>; github: Avail<Record<AgentId, AgentCounts>> }`; `StatusInputOptions.agentsGithub?: Avail<…>` (без нього — `{ ok:false, reason:'GitHub не налаштовано' }`).

- [ ] `pluralUk(n, ['специфікація','специфікації','специфікацій'])`: 0→ій, 1→я, 2→ї, 5→ій, 11→ій, 21→я, 22→ї, 112→ій.
- [ ] `agentLines`: `Claude: 1 специфікація, 1 PR, 0 рішень, 2 issue closed (3 runs)`; GitHub не прочитано — `Claude: PR — нема даних (3 runs)`; невідстежуваний — `… (runs не відстежуються)`.
- [ ] `evaluateAgents`: 🟡 `Claude: 0 runs за добу`; 🟡 `нема даних: GitHub — <reason>`; 🟡 `нема даних: прогони — <reason>`; невідстежуваний з 0 — 🟢.
- [ ] `dailyStatus`: `readAgentActivity` лише коли є токен; виняток читача — `{ok:false}`; час читання обмежено таймаутом клієнта.
- [ ] Гейт, коміт.

Наскрізне рев'ю ядра — субагентом, з цим планом і специфікацією; потім план периферії (інструкція агента §1/§2 і її тест, `spec.md`, `docs/data-agent.md`).
