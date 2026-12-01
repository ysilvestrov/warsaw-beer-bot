# Triage fixer, стадія 1 — ядро: каркас data-agent, зліпок, клієнт

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Окремий процес `wbb-data-agent` відкриває прод-БД лише на читання, говорить A2A v1.0 за Bearer-токеном і віддає зліпок allowlist-таблиць; CLI-клієнт у репо цей зліпок забирає й перевіряє.

**Architecture:** Чиста функція `buildSnapshot` будує зліпок конструктивно з allowlist колонок. Express-застосунок на `@a2a-js/sdk` маршрутизує A2A-повідомлення на іменовані skills; у ядрі skill один — `snapshot`. Клієнт — тонка обгортка над SDK-клієнтом плюс CLI.

**Tech Stack:** Node 24, TypeScript (CommonJS, `module: nodenext`), better-sqlite3, zod, pino, `@a2a-js/sdk` 1.3.0, express, Vitest.

**Spec:** `docs/superpowers/specs/2026-12/2026-12-01-autonomous-triage-fixer-design.md` (§1, §2.1, §2.2 `snapshot`, §7, §8).

Це **ядро** стадії 1. Обв'язка — skills `search`, `adjudicate`, `closeout`, `replay:links`, `replay:issue`, юніт systemd, `deploy.sh`, `spec.md` — пишеться окремим планом після наскрізного рев'ю ядра. PR відкривається після обв'язки, не після ядра.

## Global Constraints

- Тести запускаються лише через `npm test -- <шляхи>`; прямий Vitest відхиляється. `WBB_TEST_TMPDIR` не задавати.
- Гейт після кожної задачі: `npm test && npm run typecheck`.
- Стандарти тестів — п. 5 блоку detent у `CLAUDE.md`: точні асерти, жодної умовної логіки, жодних тавтологій, межі й помилки покриті, очікуване значення не обчислюється логікою продакшну.
- БД data-agent відкриває лише `readonly: true`. Жодна задача ядра не пише в `bot.db`.
- Data-agent не викликає `loadEnv` бота (`src/config/env.ts`).
- Зліпок: нова таблиця чи колонка не потрапляє в нього, доки її не додано до allowlist; колонка джерела поза allowlist — помилка, а не мовчазний пропуск.
- Рекурсивних видалень у коді й командах немає (п. 8 блоку detent); файли прибираються по одному через `fs.unlinkSync`.
- Коміти закінчуються рядком `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Файли

| Файл | Відповідальність |
|---|---|
| `src/data-agent/snapshot-allowlist.ts` | перелік таблиць і політика кожної колонки |
| `src/data-agent/snapshot.ts` | `buildSnapshot`: конструктивна побудова зліпка |
| `src/data-agent/env.ts` | вузька схема оточення сервісу |
| `src/data-agent/auth.ts` | перевірка Bearer за сталий час |
| `src/data-agent/db.ts` | відкриття БД лише на читання |
| `src/data-agent/skills/snapshot-skill.ts` | skill `snapshot`: файл, gzip, sha256, ретенція |
| `src/data-agent/server.ts` | Express + A2A, маршрутизація skills, роздача файлів |
| `src/data-agent/index.ts` | точка входу процесу |
| `scripts/data-agent-client/client.ts` | `runSkill`, `downloadFile` поверх SDK-клієнта |
| `scripts/data-agent-client/cli.ts` | `npm run data-agent -- snapshot --out <файл>` |

---

### Task 1: Конструктивний зліпок за allowlist

**Files:**
- Create: `src/data-agent/snapshot-allowlist.ts`
- Create: `src/data-agent/snapshot.ts`
- Test: `src/data-agent/snapshot.test.ts`

**Interfaces:**
- Consumes: `openDb` (`src/storage/db.ts`), `migrate` (`src/storage/schema.ts`), `seedBeer` (`src/storage/seed-beer.testing.ts`) — лише в тестах.
- Produces:
  - `type ColumnPolicy = 'copy' | { replace: string | number | null }`
  - `type SnapshotAllowlist = Record<string, Record<string, ColumnPolicy>>`
  - `const SNAPSHOT_ALLOWLIST: SnapshotAllowlist`
  - `function buildSnapshot(src: DB, outPath: string, allowlist?: SnapshotAllowlist): SnapshotReport`
  - `interface SnapshotReport { tables: Record<string, number>; schemaVersion: number }`

- [ ] **Step 1: Написати тести, що падають**

`src/data-agent/snapshot.test.ts`:

```ts
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { seedBeer } from '../storage/seed-beer.testing';
import { buildSnapshot } from './snapshot';
import { SNAPSHOT_ALLOWLIST } from './snapshot-allowlist';

function source() {
  const db = openDb(':memory:');
  migrate(db);
  const beerId = seedBeer(db, {
    name: 'Atak Chmielu', brewery: 'PINTA', style: 'IPA', abv: 6.1, rating_global: 3.9,
    normalized_name: 'atak chmielu', normalized_brewery: 'pinta',
  });
  db.prepare(`UPDATE beers SET untappd_id = 4242, untappd_id_source = 'checkin' WHERE id = ?`).run(beerId);
  return { db, beerId };
}

const outFile = () => join(mkdtempSync(join(tmpdir(), 'wbb-snap-')), 'snap.db');

const tablesOf = (path: string) => {
  const db = new Database(path, { readonly: true });
  const names = (db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  ).all() as { name: string }[]).map((r) => r.name);
  db.close();
  return names;
};

test('copies an allowlisted column verbatim', () => {
  const { db, beerId } = source();
  const out = outFile();
  buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT name, brewery, abv, untappd_id FROM beers WHERE id = ?').get(beerId))
    .toEqual({ name: 'Atak Chmielu', brewery: 'PINTA', abv: 6.1, untappd_id: 4242 });
});

test('replaces a redacted column instead of copying it', () => {
  const { db, beerId } = source();
  const out = outFile();
  buildSnapshot(db, out);
  const snap = new Database(out, { readonly: true });
  expect(snap.prepare('SELECT untappd_id_source FROM beers WHERE id = ?').get(beerId))
    .toEqual({ untappd_id_source: null });
});

test('holds exactly the allowlisted tables, none of the others', () => {
  const { db } = source();
  const out = outFile();
  buildSnapshot(db, out);
  expect(tablesOf(out)).toEqual([
    'beer_aliases', 'beers', 'enrich_failures', 'legacy_orphan_dispositions', 'match_links',
    'pubs', 'schema_version', 'tap_snapshots', 'taps',
  ]);
});

test('reports the row count of each table and the schema version', () => {
  const { db } = source();
  const report = buildSnapshot(db, outFile(), { beers: SNAPSHOT_ALLOWLIST.beers, schema_version: { version: 'copy' } });
  const head = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
  expect(report).toEqual({ tables: { beers: 1, schema_version: head }, schemaVersion: head });
});

test('refuses a source column that the allowlist does not name', () => {
  const { db } = source();
  db.exec('ALTER TABLE beers ADD COLUMN secret_note TEXT');
  expect(() => buildSnapshot(db, outFile()))
    .toThrow('snapshot: beers has columns outside the allowlist: secret_note');
});

test('refuses an allowlisted column that the source does not have', () => {
  const { db } = source();
  expect(() => buildSnapshot(db, outFile(), { pubs: { slug: 'copy', owner_phone: 'copy' } }))
    .toThrow('snapshot: pubs lacks allowlisted columns: owner_phone');
});

test('refuses an allowlisted table that the source does not have', () => {
  const { db } = source();
  expect(() => buildSnapshot(db, outFile(), { no_such_table: { id: 'copy' } }))
    .toThrow('snapshot: table no_such_table is missing in the source');
});

test('copies nothing when a table is empty', () => {
  const { db } = source();
  const report = buildSnapshot(db, outFile(), { pubs: SNAPSHOT_ALLOWLIST.pubs });
  expect(report.tables).toEqual({ pubs: 0 });
});
```

Тест «reports the row count…» навмисно читає голову схеми з джерела: `schema_version` тримає по рядку на міграцію, тож число рядків дорівнює голові, а голову схеми в цьому репо фіксує рівно один інший тест.

- [ ] **Step 2: Переконатися, що тести падають**

Run: `npm test -- src/data-agent/snapshot.test.ts`
Expected: FAIL — `Cannot find module './snapshot'`.

- [ ] **Step 3: Написати allowlist**

`src/data-agent/snapshot-allowlist.ts`:

```ts
// The snapshot leaves the production node, so a column gets into it only by being named here.
// 'copy' ships the value; { replace } ships a constant in its place (the column stays, so code
// that selects it still runs on the snapshot). A source column missing from this map makes
// buildSnapshot throw: a new migration must decide, in this file, whether its column may leave.
export type ColumnPolicy = 'copy' | { replace: string | number | null };
export type SnapshotAllowlist = Record<string, Record<string, ColumnPolicy>>;

const copy = (...names: string[]): Record<string, ColumnPolicy> =>
  Object.fromEntries(names.map((n) => [n, 'copy' as const]));

export const SNAPSHOT_ALLOWLIST: SnapshotAllowlist = {
  beers: {
    ...copy('id', 'untappd_id', 'name', 'brewery', 'style', 'abv', 'rating_global',
      'normalized_name', 'normalized_brewery', 'untappd_lookup_at', 'untappd_lookup_count',
      'rating_refresh_at', 'rating_refresh_count', 'web_tried_at', 'rearm_count',
      'rating_checked_at'),
    // 'checkin' on a row says "one of our users drank this" (spec probe П1).
    untappd_id_source: { replace: null },
  },
  beer_aliases: copy('id', 'beer_id', 'brewery', 'name', 'brewery_text', 'name_text', 'abv_key',
    'created_at'),
  enrich_failures: copy('beer_id', 'brewery', 'name', 'search_url', 'outcome', 'candidates_count',
    'candidates_summary', 'fail_count', 'last_at', 'source_url', 'review_class', 'review_note',
    'reviewed_at', 'retired_at', 'issue_number', 'unlocked_at', 'unrescued_at', 'unrescued_issue',
    'rescued_issue', 'rescued_at', 'rescued_bid', 'rescued_brewery', 'rescued_name', 'rescued_abv',
    'rescued_lookup_count', 'rescued_lookup_at', 'rescued_rearm_count', 'rescued_probed_at',
    'real_failure_count', 'rescued_real_failure_count'),
  match_links: copy('id', 'ontap_ref', 'brewery_ref', 'untappd_beer_id', 'confidence',
    'reviewed_by_user', 'merged_at'),
  taps: copy('id', 'snapshot_id', 'tap_number', 'beer_ref', 'brewery_ref', 'abv', 'ibu', 'style',
    'u_rating'),
  tap_snapshots: copy('id', 'pub_id', 'snapshot_at'),
  pubs: copy('id', 'slug', 'name', 'address', 'lat', 'lon', 'city'),
  legacy_orphan_dispositions: {
    ...copy('id', 'beer_id', 'issue_number', 'card_brewery', 'card_name', 'card_abv',
      'brewery_text', 'name_text', 'abv_key', 'failure_source_url', 'reason', 'evidence_url',
      'inactive_at', 'reopened_at', 'reopening_reason', 'reopening_evidence_url'),
    // The owner's logins (spec probe П1).
    operator: { replace: 'redacted' },
    reopening_operator: { replace: null },
  },
  schema_version: copy('version'),
};
```

Перед комітом звір перелік колонок із `migrate`: тест «holds exactly the allowlisted tables…» разом із «refuses a source column…» упаде на свіжій схемі, якщо список відстав. Розбіжність виправляється **тут**, рішенням «copy чи replace» для кожної нової колонки; якщо колонка може нести дані про людину — `replace`.

- [ ] **Step 4: Написати `buildSnapshot`**

`src/data-agent/snapshot.ts`:

```ts
import Database from 'better-sqlite3';
import type { DB } from '../storage/db';
import { SNAPSHOT_ALLOWLIST, type SnapshotAllowlist } from './snapshot-allowlist';

export interface SnapshotReport {
  tables: Record<string, number>;
  schemaVersion: number;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

// Builds the snapshot constructively: an empty database that receives only the columns the
// allowlist names. Never "copy everything, then delete" — a bug in the deleting half would ship
// the whole production database.
export function buildSnapshot(
  src: DB,
  outPath: string,
  allowlist: SnapshotAllowlist = SNAPSHOT_ALLOWLIST,
): SnapshotReport {
  const out = new Database(outPath);
  try {
    out.pragma('journal_mode = DELETE');
    const tables: Record<string, number> = {};
    // One read transaction: every table is read from the same point in time.
    src.transaction(() => {
      for (const [table, policy] of Object.entries(allowlist)) {
        const meta = src.prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
        ).get(table) as { sql: string } | undefined;
        if (!meta) throw new Error(`snapshot: table ${table} is missing in the source`);
        const actual = (src.pragma(`table_info(${quote(table)})`) as { name: string }[]).map((c) => c.name);
        const outside = actual.filter((name) => !(name in policy));
        if (outside.length > 0) {
          throw new Error(`snapshot: ${table} has columns outside the allowlist: ${outside.join(', ')}`);
        }
        const lacking = Object.keys(policy).filter((name) => !actual.includes(name));
        if (lacking.length > 0) {
          throw new Error(`snapshot: ${table} lacks allowlisted columns: ${lacking.join(', ')}`);
        }
        out.exec(meta.sql);
        const copied = actual.filter((name) => policy[name] === 'copy');
        const replaced = actual.filter((name) => policy[name] !== 'copy');
        const select = src.prepare(`SELECT ${copied.map(quote).join(', ')} FROM ${quote(table)}`).raw();
        const columns = [...copied, ...replaced];
        const insert = out.prepare(
          `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        );
        const constants = replaced.map((name) => (policy[name] as { replace: string | number | null }).replace);
        let count = 0;
        out.transaction(() => {
          for (const row of select.iterate() as IterableIterator<unknown[]>) {
            insert.run(...row, ...constants);
            count += 1;
          }
        })();
        tables[table] = count;
        const indexes = src.prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        ).all(table) as { sql: string }[];
        for (const index of indexes) out.exec(index.sql);
      }
    })();
    const head = src.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number };
    return { tables, schemaVersion: head.v };
  } finally {
    out.close();
  }
}
```

- [ ] **Step 5: Прогнати тести**

Run: `npm test -- src/data-agent/snapshot.test.ts`
Expected: PASS, 8 тестів.

- [ ] **Step 6: Доказ, що тест ловить витік**

Тимчасово заміни в `snapshot.ts` рядок `const copied = actual.filter((name) => policy[name] === 'copy');` на `const copied = actual;` і `const replaced = …` на `const replaced: string[] = [];`. Запусти `npm test -- src/data-agent/snapshot.test.ts`.
Expected: FAIL саме в «replaces a redacted column instead of copying it» (`untappd_id_source` дорівнює `'checkin'`). Поверни рядки.

- [ ] **Step 7: Повний гейт і коміт**

Run: `npm test && npm run typecheck`
Expected: обидва зелені.

```bash
git add src/data-agent/snapshot-allowlist.ts src/data-agent/snapshot.ts src/data-agent/snapshot.test.ts
git commit -m "feat(data-agent): snapshot built constructively from a column allowlist"
```

---

### Task 2: Оточення, автентифікація, хендл лише на читання

**Files:**
- Create: `src/data-agent/env.ts`, `src/data-agent/auth.ts`, `src/data-agent/db.ts`
- Test: `src/data-agent/env.test.ts`, `src/data-agent/auth.test.ts`, `src/data-agent/db.test.ts`

**Interfaces:**
- Produces:
  - `function loadDataAgentEnv(source?: NodeJS.ProcessEnv): DataAgentEnv`
  - `interface DataAgentEnv { DATA_AGENT_TOKEN: string; DATA_AGENT_PORT: number; DATA_AGENT_PUBLIC_URL: string; DATA_AGENT_STATE_DIR: string; DATABASE_PATH: string; LOG_LEVEL: 'trace' | 'debug' | 'info' | 'warn' | 'error' }`
  - `function isAuthorized(header: string | undefined, token: string): boolean`
  - `function openReadOnlyDb(path: string): DB`

- [ ] **Step 1: Написати тести, що падають**

`src/data-agent/env.test.ts`:

```ts
import { loadDataAgentEnv } from './env';

const base = {
  DATA_AGENT_TOKEN: 'a'.repeat(32),
  DATA_AGENT_PUBLIC_URL: 'https://data-agent.example.org',
  DATABASE_PATH: '/var/lib/warsaw-beer-bot/bot.db',
};

test('fills in the defaults', () => {
  expect(loadDataAgentEnv(base)).toEqual({
    ...base, DATA_AGENT_PORT: 3100, DATA_AGENT_STATE_DIR: '/var/lib/wbb-data-agent', LOG_LEVEL: 'info',
  });
});

test('does not ask for the bot\'s own keys', () => {
  expect(Object.keys(loadDataAgentEnv(base)).sort()).toEqual([
    'DATABASE_PATH', 'DATA_AGENT_PORT', 'DATA_AGENT_PUBLIC_URL', 'DATA_AGENT_STATE_DIR',
    'DATA_AGENT_TOKEN', 'LOG_LEVEL',
  ]);
});

test('refuses a token shorter than 32 characters', () => {
  expect(() => loadDataAgentEnv({ ...base, DATA_AGENT_TOKEN: 'a'.repeat(31) })).toThrow();
});

test('refuses a missing token', () => {
  expect(() => loadDataAgentEnv({ DATA_AGENT_PUBLIC_URL: base.DATA_AGENT_PUBLIC_URL, DATABASE_PATH: base.DATABASE_PATH })).toThrow();
});

test('refuses a public URL with a trailing slash', () => {
  expect(() => loadDataAgentEnv({ ...base, DATA_AGENT_PUBLIC_URL: 'https://data-agent.example.org/' })).toThrow();
});
```

`src/data-agent/auth.test.ts`:

```ts
import { isAuthorized } from './auth';

const token = 't'.repeat(32);

test('accepts the exact bearer header', () => {
  expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
});

test('refuses a missing header', () => {
  expect(isAuthorized(undefined, token)).toBe(false);
});

test('refuses a token that differs in the last character', () => {
  expect(isAuthorized(`Bearer ${'t'.repeat(31)}u`, token)).toBe(false);
});

test('refuses a token of another length', () => {
  expect(isAuthorized(`Bearer ${'t'.repeat(33)}`, token)).toBe(false);
});

test('refuses the bare token without the scheme', () => {
  expect(isAuthorized(token, token)).toBe(false);
});
```

`src/data-agent/db.test.ts`:

```ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../storage/db';
import { migrate } from '../storage/schema';
import { openReadOnlyDb } from './db';

function fileDb() {
  const path = join(mkdtempSync(join(tmpdir(), 'wbb-ro-')), 'bot.db');
  const writer = openDb(path);
  migrate(writer);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  return { path, writer };
}

test('reads what the writer committed', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(db.prepare('SELECT slug, name FROM pubs').all()).toEqual([{ slug: 'p', name: 'Pub' }]);
});

test('sees a row the writer adds while the handle is open', () => {
  const { path, writer } = fileDb();
  const db = openReadOnlyDb(path);
  writer.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('q', 'Second', 'warszawa')`).run();
  expect(db.prepare('SELECT COUNT(*) AS n FROM pubs').get()).toEqual({ n: 2 });
});

test('refuses an INSERT', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(() => db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('x', 'X', 'warszawa')`).run())
    .toThrow('attempt to write a readonly database');
});

test('refuses DDL', () => {
  const { path } = fileDb();
  const db = openReadOnlyDb(path);
  expect(() => db.exec('CREATE TABLE zz_probe (x)')).toThrow('attempt to write a readonly database');
});

test('refuses a path that does not exist instead of creating a database', () => {
  expect(() => openReadOnlyDb(join(tmpdir(), 'wbb-no-such-dir', 'bot.db'))).toThrow();
});
```

- [ ] **Step 2: Переконатися, що тести падають**

Run: `npm test -- src/data-agent/env.test.ts src/data-agent/auth.test.ts src/data-agent/db.test.ts`
Expected: FAIL — модулів не існує.

- [ ] **Step 3: Реалізація**

`src/data-agent/env.ts`:

```ts
import { z } from 'zod';

// The data-agent's own, narrow environment. It deliberately does not reuse the bot's loadEnv:
// that one requires the Telegram token and the bot's other keys, none of which belong here.
const Schema = z.object({
  DATA_AGENT_TOKEN: z.string().min(32),
  DATA_AGENT_PORT: z.coerce.number().int().positive().default(3100),
  DATA_AGENT_PUBLIC_URL: z.string().url().refine((u) => !u.endsWith('/'), 'no trailing slash'),
  DATA_AGENT_STATE_DIR: z.string().min(1).default('/var/lib/wbb-data-agent'),
  DATABASE_PATH: z.string().min(1),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
});

export type DataAgentEnv = z.infer<typeof Schema>;

export function loadDataAgentEnv(source: NodeJS.ProcessEnv = process.env): DataAgentEnv {
  return Schema.parse(source);
}
```

`src/data-agent/auth.ts`:

```ts
import { timingSafeEqual } from 'node:crypto';

export function isAuthorized(header: string | undefined, token: string): boolean {
  const got = Buffer.from(header ?? '');
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
```

`src/data-agent/db.ts`:

```ts
import Database from 'better-sqlite3';
import type { DB } from '../storage/db';

// The one way the data-agent opens bot.db. Read-only at the SQLite level: no skill, however
// wrong, can write through this handle (spec probe П4).
export function openReadOnlyDb(path: string): DB {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  return db;
}
```

- [ ] **Step 4: Прогнати тести**

Run: `npm test -- src/data-agent/env.test.ts src/data-agent/auth.test.ts src/data-agent/db.test.ts`
Expected: PASS, 15 тестів. Якщо текст помилки SQLite в «refuses an INSERT»/«refuses DDL» інший — виправ очікування на точний текст, який дає better-sqlite3 13.x, і запиши його в повідомленні коміту; на `toThrow()` без аргументу не послаблюй.

- [ ] **Step 5: Повний гейт і коміт**

Run: `npm test && npm run typecheck`

```bash
git add src/data-agent/env.ts src/data-agent/auth.ts src/data-agent/db.ts src/data-agent/env.test.ts src/data-agent/auth.test.ts src/data-agent/db.test.ts
git commit -m "feat(data-agent): narrow env, constant-time bearer check, read-only DB handle"
```

---

### Task 3: A2A-сервер зі skill `snapshot` і бібліотека клієнта

**Files:**
- Modify: `package.json` (залежності)
- Create: `src/data-agent/skills/snapshot-skill.ts`, `src/data-agent/server.ts`, `src/data-agent/index.ts`
- Create: `scripts/data-agent-client/client.ts`
- Modify: `tsconfig.scripts.json` (додати `scripts/data-agent-client/client.ts` і його тест у `include`)
- Test: `src/data-agent/skills/snapshot-skill.test.ts`, `scripts/data-agent-client/client.test.ts`

**Interfaces:**
- Consumes: `buildSnapshot`, `SnapshotReport` (Task 1); `isAuthorized`, `openReadOnlyDb`, `loadDataAgentEnv` (Task 2).
- Produces:
  - `interface SnapshotFile { id: string; path: string; sha256: string; bytes: number; report: SnapshotReport }`
  - `function createSnapshotFile(db: DB, stateDir: string, keep?: number): SnapshotFile`
  - `function snapshotFilePath(stateDir: string, id: string): string | null`
  - `interface DataAgentDeps { db: DB; token: string; publicUrl: string; stateDir: string; log: pino.Logger }`
  - `function createDataAgentApp(deps: DataAgentDeps): express.Express`
  - `interface SkillResult { state: string; data: unknown[]; files: { url: string; sha256: string; bytes: number }[] }`
  - `function runSkill(baseUrl: string, token: string, payload: Record<string, unknown>, opts?: { pollMs?: number }): Promise<SkillResult>`
  - `function downloadFile(url: string, token: string): Promise<Buffer>`

- [ ] **Step 1: Залежності й звірка типів SDK**

```bash
npm install --save-exact @a2a-js/sdk@1.3.0 express
npm install --save-dev --save-exact @types/express
git diff --stat package.json package-lock.json
```

Якщо `npm install` зрізає поля `libc` у `package-lock.json` для пакетів, яких ця команда не чіпала, — це дрейф версії npm; такі хунки поверни (`git checkout -p package-lock.json`), лишивши тільки нові пакети.

Код нижче перенесено з проби П8, де він працював як CommonJS-JavaScript проти `@a2a-js/sdk` 1.3.0. Перед тим як писати, відкрий `node_modules/@a2a-js/sdk/dist/` (`index.d.ts`, `server/index.d.ts`, `server/express/index.d.ts`, `client/index.d.ts`) і звір імена й типи: `AGENT_CARD_PATH`, `TaskState`, `Role`, `DefaultRequestHandler`, `InMemoryTaskStore`, `AgentEvent`, `agentCardHandler`, `jsonRpcHandler`, `restHandler`, `UserBuilder`, `ClientFactory`, `JsonRpcTransportFactory`, `RestTransportFactory`. Якщо тип вимагає поля, якого нижче немає, — додай його; **форму подій і порядок публікації не міняй**, вони пройшли живу пробу. Про кожну розбіжність напиши рядок у звіті задачі.

- [ ] **Step 2: Тести skill-а, що падають**

`src/data-agent/skills/snapshot-skill.test.ts`:

```ts
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openDb } from '../../storage/db';
import { migrate } from '../../storage/schema';
import { createSnapshotFile, snapshotFilePath } from './snapshot-skill';

function setup() {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  return { db, stateDir: mkdtempSync(join(tmpdir(), 'wbb-state-')) };
}

test('writes a gzip whose checksum and size it reports', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  const bytes = readFileSync(file.path);
  expect({ sha256: file.sha256, bytes: file.bytes })
    .toEqual({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
});

test('the gzip unpacks into a database holding the copied rows', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  const unpacked = join(stateDir, 'check.db');
  writeFileSync(unpacked, gunzipSync(readFileSync(file.path)));
  const snap = new Database(unpacked, { readonly: true });
  expect(snap.prepare('SELECT slug, name, city FROM pubs').all())
    .toEqual([{ slug: 'p', name: 'Pub', city: 'warszawa' }]);
});

test('leaves only the gzip behind, not the uncompressed database', () => {
  const { db, stateDir } = setup();
  const file = createSnapshotFile(db, stateDir);
  expect(readdirSync(join(stateDir, 'snapshots'))).toEqual([`${file.id}.db.gz`]);
});

test('keeps the newest files up to the limit and removes the older ones', () => {
  const { db, stateDir } = setup();
  const first = createSnapshotFile(db, stateDir, 2);
  const second = createSnapshotFile(db, stateDir, 2);
  const third = createSnapshotFile(db, stateDir, 2);
  expect({
    first: snapshotFilePath(stateDir, first.id),
    second: snapshotFilePath(stateDir, second.id),
    third: snapshotFilePath(stateDir, third.id),
  }).toEqual({ first: null, second: second.path, third: third.path });
});

test('resolves no path for an id that is not a UUID', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '../../etc/passwd')).toBe(null);
});

test('resolves no path for a UUID that was never issued', () => {
  const { stateDir } = setup();
  expect(snapshotFilePath(stateDir, '00000000-0000-4000-8000-000000000000')).toBe(null);
});
```

Run: `npm test -- src/data-agent/skills/snapshot-skill.test.ts` → FAIL (модуля немає).

- [ ] **Step 3: Реалізація skill-а**

`src/data-agent/skills/snapshot-skill.ts`:

```ts
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { DB } from '../../storage/db';
import { buildSnapshot, type SnapshotReport } from '../snapshot';

export interface SnapshotFile {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
  report: SnapshotReport;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dirOf = (stateDir: string) => join(stateDir, 'snapshots');

export function createSnapshotFile(db: DB, stateDir: string, keep = 3): SnapshotFile {
  const dir = dirOf(stateDir);
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const raw = join(dir, `${id}.db`);
  const path = join(dir, `${id}.db.gz`);
  let report: SnapshotReport;
  try {
    report = buildSnapshot(db, raw);
    writeFileSync(path, gzipSync(readFileSync(raw)));
  } finally {
    if (existsSync(raw)) unlinkSync(raw);
  }
  const packed = readFileSync(path);
  // Retention: newest `keep` by mtime, id as the tie-break so the order is total.
  const all = readdirSync(dir).filter((name) => name.endsWith('.db.gz'))
    .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || (a.name === `${id}.db.gz` ? -1 : b.name === `${id}.db.gz` ? 1 : 0));
  for (const old of all.slice(keep)) unlinkSync(join(dir, old.name));
  return { id, path, sha256: createHash('sha256').update(packed).digest('hex'), bytes: packed.length, report };
}

export function snapshotFilePath(stateDir: string, id: string): string | null {
  if (!UUID.test(id)) return null;
  const path = join(dirOf(stateDir), `${id}.db.gz`);
  return existsSync(path) ? path : null;
}
```

Run: `npm test -- src/data-agent/skills/snapshot-skill.test.ts` → PASS, 6 тестів. Якщо «keeps the newest files…» нестабільний через однаковий `mtime` трьох файлів, створених за одну мілісекунду, — не додавай `sleep` у тест: заміни порядок ретенції на лічильник у назві файлу (`<послідовний номер>-<uuid>.db.gz`, номер = найбільший наявний + 1) і онови `snapshotFilePath` так, щоб він шукав файл за суфіксом `-<uuid>.db.gz`.

- [ ] **Step 4: Сервер**

`src/data-agent/server.ts`:

```ts
import express from 'express';
import { randomUUID } from 'node:crypto';
import type pino from 'pino';
import { AGENT_CARD_PATH, Role, TaskState } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { UserBuilder, agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express';
import type { DB } from '../storage/db';
import { isAuthorized } from './auth';
import { createSnapshotFile, snapshotFilePath } from './skills/snapshot-skill';

export interface DataAgentDeps {
  db: DB;
  token: string;
  publicUrl: string;
  stateDir: string;
  log: pino.Logger;
}

type Part = Record<string, unknown>;
type Skill = (request: Record<string, unknown>) => Promise<Part[]>;

export function createDataAgentApp(deps: DataAgentDeps): express.Express {
  const skills: Record<string, Skill> = {
    snapshot: async () => {
      const file = createSnapshotFile(deps.db, deps.stateDir);
      return [{
        content: { $case: 'url', value: `${deps.publicUrl}/files/snapshots/${file.id}` },
        metadata: { sha256: file.sha256, bytes: file.bytes, schemaVersion: file.report.schemaVersion, tables: file.report.tables },
        filename: 'snapshot.db.gz',
        mediaType: 'application/gzip',
      }];
    },
  };

  const card = {
    name: 'wbb-data-agent',
    description: 'Warsaw Beer Bot: deterministic data-side agent (no LLM). Named operations only.',
    version: '1.0.0',
    provider: undefined,
    supportedInterfaces: [
      { url: `${deps.publicUrl}/a2a/jsonrpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: '' },
      { url: `${deps.publicUrl}/a2a/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant: '' },
    ],
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    securitySchemes: {
      bearer: { scheme: { $case: 'httpAuthSecurityScheme', value: { description: 'static token', scheme: 'Bearer', bearerFormat: '' } } },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json', 'application/gzip'],
    skills: Object.keys(skills).map((id) => ({
      id, name: id, description: `{"skill":"${id}"}`, tags: [], examples: [], inputModes: [], outputModes: [],
    })),
    signatures: [],
  };

  const status = (ctx: { taskId: string; contextId: string }, state: TaskState, text: string) =>
    AgentEvent.statusUpdate({
      taskId: ctx.taskId, contextId: ctx.contextId, metadata: undefined,
      status: {
        state, timestamp: new Date().toISOString(),
        message: {
          messageId: randomUUID(), contextId: ctx.contextId, taskId: ctx.taskId, role: Role.ROLE_AGENT,
          parts: [{ content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
          metadata: undefined, extensions: [], referenceTaskIds: [],
        },
      },
    });

  const executor = {
    async execute(ctx: any, bus: any): Promise<void> {
      const part = ctx.userMessage.parts.find((p: any) => p.content?.$case === 'data');
      const request = (part?.content.value ?? {}) as Record<string, unknown>;
      bus.publish(AgentEvent.task({
        id: ctx.taskId, contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() },
        artifacts: [], history: [], metadata: undefined,
      }));
      const skill = typeof request.skill === 'string' && Object.hasOwn(skills, request.skill)
        ? skills[request.skill] : undefined;
      if (!skill) {
        bus.publish(status(ctx, TaskState.TASK_STATE_REJECTED, `unknown skill: ${String(request.skill)}`));
        bus.finished();
        return;
      }
      bus.publish(status(ctx, TaskState.TASK_STATE_WORKING, 'started'));
      try {
        const parts = await skill(request);
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId, contextId: ctx.contextId, append: false, lastChunk: true, metadata: undefined,
          artifact: { artifactId: randomUUID(), name: String(request.skill), description: '', parts, metadata: undefined, extensions: [] },
        }));
        bus.publish(status(ctx, TaskState.TASK_STATE_COMPLETED, 'done'));
      } catch (err) {
        deps.log.error({ err, skill: request.skill }, 'data-agent: skill failed');
        bus.publish(status(ctx, TaskState.TASK_STATE_FAILED, err instanceof Error ? err.message : String(err)));
      }
      bus.finished();
    },
    async cancelTask(): Promise<void> {},
  };

  const handler = new DefaultRequestHandler(card as any, new InMemoryTaskStore(), executor as any);
  const app = express();
  const auth: express.RequestHandler = (req, res, next) => {
    if (!isAuthorized(req.headers.authorization, deps.token)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
  app.get('/files/snapshots/:id', auth, (req, res) => {
    const path = snapshotFilePath(deps.stateDir, String(req.params.id));
    if (!path) { res.status(404).json({ error: 'not found' }); return; }
    res.type('application/gzip').sendFile(path);
  });
  app.use('/a2a/jsonrpc', auth, jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  app.use('/a2a/rest', auth, restHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  return app;
}
```

`any` на `ctx`, `bus`, `card` і `executor` — стартова точка з проби. Заміни кожен на справжній тип SDK, знайдений у кроці 1 (`RequestContext`, `ExecutionEventBus`, `AgentCard`, `AgentExecutor` або як вони названі в 1.3.0); `any` у фінальному коді лишається тільки там, де тип SDK не експортовано, з коментарем, який саме.

`src/data-agent/index.ts`:

```ts
import pino from 'pino';
import { loadDataAgentEnv } from './env';
import { openReadOnlyDb } from './db';
import { createDataAgentApp } from './server';

const env = loadDataAgentEnv();
const log = pino({ level: env.LOG_LEVEL });
const db = openReadOnlyDb(env.DATABASE_PATH);
const app = createDataAgentApp({
  db, token: env.DATA_AGENT_TOKEN, publicUrl: env.DATA_AGENT_PUBLIC_URL,
  stateDir: env.DATA_AGENT_STATE_DIR, log,
});
const server = app.listen(env.DATA_AGENT_PORT, '127.0.0.1', () => {
  log.info({ port: env.DATA_AGENT_PORT }, 'data-agent listening');
});
const stop = () => { server.close(() => { db.close(); process.exit(0); }); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
```

- [ ] **Step 5: Бібліотека клієнта**

`scripts/data-agent-client/client.ts`:

```ts
import { randomUUID } from 'node:crypto';
import { Role, TaskState } from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

export interface SkillResult {
  state: string;
  data: unknown[];
  files: { url: string; sha256: string; bytes: number }[];
}

const withToken = (token: string) => (url: string | URL | Request, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` } });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runSkill(
  baseUrl: string,
  token: string,
  payload: Record<string, unknown>,
  opts: { pollMs?: number } = {},
): Promise<SkillResult> {
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: withToken(token) })],
    preferredTransports: ['JSONRPC'],
    clientConfig: { polling: true },
  } as any);
  const client = await factory.createFromUrl(baseUrl);
  let task: any = await client.sendMessage({
    tenant: '', metadata: undefined, configuration: undefined,
    message: {
      messageId: randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER,
      metadata: undefined, extensions: [], referenceTaskIds: [],
      parts: [{ content: { $case: 'data', value: payload }, metadata: undefined, filename: '', mediaType: 'application/json' }],
    },
  } as any);
  while (task.status.state === TaskState.TASK_STATE_SUBMITTED || task.status.state === TaskState.TASK_STATE_WORKING) {
    await sleep(opts.pollMs ?? 3000);
    task = await client.getTask({ tenant: '', id: task.id } as any);
  }
  const result: SkillResult = { state: TaskState[task.status.state], data: [], files: [] };
  for (const artifact of task.artifacts ?? []) {
    for (const part of artifact.parts) {
      if (part.content.$case === 'data') result.data.push(part.content.value);
      if (part.content.$case === 'url') {
        result.files.push({ url: part.content.value, sha256: part.metadata.sha256, bytes: part.metadata.bytes });
      }
    }
  }
  return result;
}

export async function downloadFile(url: string, token: string): Promise<Buffer> {
  const res = await withToken(token)(url);
  if (!res.ok) throw new Error(`data-agent: download failed with HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
```

Про `any` — те саме правило, що й для сервера.

Додай у `tsconfig.scripts.json`, у кінець масиву `include`:

```json
    // Triage fixer: the data-agent client the cloud executor runs from the repo.
    "scripts/data-agent-client/client.ts",
    "scripts/data-agent-client/client.test.ts"
```

- [ ] **Step 6: Наскрізні тести сервера через клієнт**

`scripts/data-agent-client/client.test.ts`:

```ts
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import pino from 'pino';
import { createDataAgentApp } from '../../src/data-agent/server';
import { openDb } from '../../src/storage/db';
import { migrate } from '../../src/storage/schema';
import { downloadFile, runSkill } from './client';

const TOKEN = 'k'.repeat(32);

async function start() {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare(`INSERT INTO pubs (slug, name, city) VALUES ('p', 'Pub', 'warszawa')`).run();
  const stateDir = mkdtempSync(join(tmpdir(), 'wbb-agent-'));
  // The public URL must name the real port, so listen first on a bare server to learn it.
  const probe = (await import('node:net')).createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const app = createDataAgentApp({ db, token: TOKEN, publicUrl: base, stateDir, log: pino({ level: 'silent' }) });
  const server = app.listen(port, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return { base, stateDir, server };
}

let running: Awaited<ReturnType<typeof start>>;
beforeEach(async () => { running = await start(); });
afterEach(async () => { await new Promise<void>((resolve) => running.server.close(() => resolve())); });

test('health answers without a token', async () => {
  const res = await fetch(`${running.base}/healthz`);
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { ok: true } });
});

test('the agent card is public and lists exactly the snapshot skill', async () => {
  const res = await fetch(`${running.base}/.well-known/agent-card.json`);
  const card = await res.json() as { skills: { id: string }[] };
  expect({ status: res.status, skills: card.skills.map((s) => s.id) }).toEqual({ status: 200, skills: ['snapshot'] });
});

test('the JSON-RPC endpoint refuses a request without a token', async () => {
  const res = await fetch(`${running.base}/a2a/jsonrpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(401);
});

test('the REST endpoint refuses a wrong token', async () => {
  const res = await fetch(`${running.base}/a2a/rest/tasks/x`, { headers: { authorization: `Bearer ${'z'.repeat(32)}` } });
  expect(res.status).toBe(401);
});

test('a snapshot file is not served without a token', async () => {
  const res = await fetch(`${running.base}/files/snapshots/00000000-0000-4000-8000-000000000000`);
  expect(res.status).toBe(401);
});

test('an unknown snapshot id is 404 with a token', async () => {
  const res = await fetch(`${running.base}/files/snapshots/00000000-0000-4000-8000-000000000000`, { headers: { authorization: `Bearer ${TOKEN}` } });
  expect(res.status).toBe(404);
});

test('an unknown skill is rejected, with no artifact', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'drop_tables' }, { pollMs: 20 });
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', data: [], files: [] });
});

test('a property of Object.prototype is not a skill', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'constructor' }, { pollMs: 20 });
  expect(result).toEqual({ state: 'TASK_STATE_REJECTED', data: [], files: [] });
});

test('the snapshot skill completes with one file whose bytes match its checksum', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const bytes = await downloadFile(result.files[0].url, TOKEN);
  expect({ state: result.state, files: result.files.length, sha256: result.files[0].sha256, size: result.files[0].bytes })
    .toEqual({ state: 'TASK_STATE_COMPLETED', files: 1, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
});

test('the downloaded snapshot holds the source rows', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  const path = join(running.stateDir, 'downloaded.db');
  writeFileSync(path, gunzipSync(await downloadFile(result.files[0].url, TOKEN)));
  const snap = new Database(path, { readonly: true });
  expect(snap.prepare('SELECT slug, name FROM pubs').all()).toEqual([{ slug: 'p', name: 'Pub' }]);
});

test('a download with a wrong token fails loudly', async () => {
  const result = await runSkill(running.base, TOKEN, { skill: 'snapshot' }, { pollMs: 20 });
  await expect(downloadFile(result.files[0].url, 'z'.repeat(32)))
    .rejects.toThrow('data-agent: download failed with HTTP 401');
});
```

Run: `npm test -- scripts/data-agent-client/client.test.ts src/data-agent/skills/snapshot-skill.test.ts`
Expected: PASS, 17 тестів. Вибір порту через тимчасовий `net.Server` має вікно гонки; якщо `listen` падає з `EADDRINUSE`, зроби `createDataAgentApp` таким, щоб `publicUrl` можна було передати функцією (`publicUrl: () => string`), слухай на порту 0 і підстав реальний порт після `listening` — і онови сигнатуру в `DataAgentDeps`, `index.ts` та цьому тесті.

- [ ] **Step 7: Доказ, що тест автентифікації щось ловить**

Тимчасово прибери `auth` з рядка `app.use('/a2a/jsonrpc', …)`. Run: `npm test -- scripts/data-agent-client/client.test.ts`. Expected: FAIL у «the JSON-RPC endpoint refuses a request without a token». Поверни.

- [ ] **Step 8: Повний гейт і коміт**

Run: `npm test && npm run typecheck && npm run build && ls dist/data-agent/index.js`
Expected: усе зелене, файл існує.

```bash
git add package.json package-lock.json tsconfig.scripts.json src/data-agent scripts/data-agent-client
git commit -m "feat(data-agent): A2A server with the snapshot skill and the repo-side client library"
```

---

### Task 4: CLI клієнта

**Files:**
- Create: `scripts/data-agent-client/cli.ts`
- Modify: `package.json` (скрипт `data-agent`), `tsconfig.scripts.json` (додати `cli.ts` і тест)
- Test: `scripts/data-agent-client/cli.test.ts`

**Interfaces:**
- Consumes: `runSkill`, `downloadFile`, `SkillResult` (Task 3).
- Produces:
  - `type CliArgs = { command: 'snapshot'; out: string } | { command: 'usage'; reason: string }`
  - `function parseCliArgs(argv: string[]): CliArgs`
  - `function fetchSnapshot(deps: SnapshotDeps, out: string): Promise<{ bytes: number; sha256: string }>`
  - `interface SnapshotDeps { runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>; downloadFile: (url: string) => Promise<Buffer>; writeFile: (path: string, data: Buffer) => void }`

- [ ] **Step 1: Тести, що падають**

`scripts/data-agent-client/cli.test.ts`:

```ts
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fetchSnapshot, parseCliArgs } from './cli';

const USAGE = 'usage: npm run data-agent -- snapshot --out <file>';

test('parses the snapshot command', () => {
  expect(parseCliArgs(['snapshot', '--out', '/tmp/s.db'])).toEqual({ command: 'snapshot', out: '/tmp/s.db' });
});

test('asks for usage when there is no command', () => {
  expect(parseCliArgs([])).toEqual({ command: 'usage', reason: USAGE });
});

test('asks for usage on an unknown command', () => {
  expect(parseCliArgs(['apply', '--out', '/tmp/s.db'])).toEqual({ command: 'usage', reason: USAGE });
});

test('asks for usage when --out has no value', () => {
  expect(parseCliArgs(['snapshot', '--out'])).toEqual({ command: 'usage', reason: USAGE });
});

const plain = Buffer.from('not really sqlite, but bytes are bytes');
const packed = gzipSync(plain);
const sha256 = createHash('sha256').update(packed).digest('hex');
const done = (over: object = {}) => ({
  state: 'TASK_STATE_COMPLETED', data: [],
  files: [{ url: 'https://agent.example/files/snapshots/1', sha256, bytes: packed.length }], ...over,
});

function deps(result: ReturnType<typeof done>, body: Buffer = packed) {
  const written: { path: string; data: Buffer }[] = [];
  return {
    written,
    deps: {
      runSkill: async () => result,
      downloadFile: async () => body,
      writeFile: (path: string, data: Buffer) => { written.push({ path, data }); },
    },
  };
}

test('writes the unpacked snapshot to the requested path', async () => {
  const d = deps(done());
  const report = await fetchSnapshot(d.deps, '/tmp/s.db');
  expect({ report, written: d.written })
    .toEqual({ report: { bytes: plain.length, sha256 }, written: [{ path: '/tmp/s.db', data: plain }] });
});

test('refuses a download whose checksum differs, and writes nothing', async () => {
  const d = deps(done(), gzipSync(Buffer.from('tampered')));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot checksum mismatch');
  expect(d.written).toEqual([]);
});

test('refuses a task that did not complete, and writes nothing', async () => {
  const d = deps(done({ state: 'TASK_STATE_FAILED', files: [] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task ended as TASK_STATE_FAILED');
  expect(d.written).toEqual([]);
});

test('refuses a completed task that carries no file', async () => {
  const d = deps(done({ files: [] }));
  await expect(fetchSnapshot(d.deps, '/tmp/s.db')).rejects.toThrow('data-agent: snapshot task returned 0 files, expected 1');
});
```

Run: `npm test -- scripts/data-agent-client/cli.test.ts` → FAIL (модуля немає).

- [ ] **Step 2: Реалізація**

`scripts/data-agent-client/cli.ts`:

```ts
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { downloadFile, runSkill, type SkillResult } from './client';

const USAGE = 'usage: npm run data-agent -- snapshot --out <file>';

export type CliArgs = { command: 'snapshot'; out: string } | { command: 'usage'; reason: string };

export function parseCliArgs(argv: string[]): CliArgs {
  if (argv.length === 3 && argv[0] === 'snapshot' && argv[1] === '--out' && argv[2].length > 0) {
    return { command: 'snapshot', out: argv[2] };
  }
  return { command: 'usage', reason: USAGE };
}

export interface SnapshotDeps {
  runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>;
  downloadFile: (url: string) => Promise<Buffer>;
  writeFile: (path: string, data: Buffer) => void;
}

export async function fetchSnapshot(deps: SnapshotDeps, out: string): Promise<{ bytes: number; sha256: string }> {
  const result = await deps.runSkill({ skill: 'snapshot' });
  if (result.state !== 'TASK_STATE_COMPLETED') {
    throw new Error(`data-agent: snapshot task ended as ${result.state}`);
  }
  if (result.files.length !== 1) {
    throw new Error(`data-agent: snapshot task returned ${result.files.length} files, expected 1`);
  }
  const [file] = result.files;
  const packed = await deps.downloadFile(file.url);
  if (createHash('sha256').update(packed).digest('hex') !== file.sha256) {
    throw new Error('data-agent: snapshot checksum mismatch');
  }
  const plain = gunzipSync(packed);
  deps.writeFile(out, plain);
  return { bytes: plain.length, sha256: file.sha256 };
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') { console.error(args.reason); return 2; }
  const baseUrl = process.env.DATA_AGENT_URL;
  if (!baseUrl) { console.error('DATA_AGENT_URL is not set'); return 2; }
  // In the cloud the proxy attaches the real bearer and overrides this header (spec probe П5),
  // so the placeholder is enough there; on the owner's host the real token comes from the env.
  const token = process.env.DATA_AGENT_TOKEN ?? 'proxy-injected';
  const report = await fetchSnapshot({
    runSkill: (payload) => runSkill(baseUrl, token, payload),
    downloadFile: (url) => downloadFile(url, token),
    writeFile: (path, data) => writeFileSync(path, data),
  }, args.out);
  console.log(JSON.stringify(report));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(String(err)); process.exit(1); });
}
```

У `package.json`, у `scripts`, після рядка `"close-orphan-issue"`:

```json
    "data-agent": "tsx scripts/data-agent-client/cli.ts",
```

У `tsconfig.scripts.json`, після рядків з Task 3:

```json
    "scripts/data-agent-client/cli.ts",
    "scripts/data-agent-client/cli.test.ts"
```

- [ ] **Step 3: Прогнати тести**

Run: `npm test -- scripts/data-agent-client/cli.test.ts`
Expected: PASS, 8 тестів.

- [ ] **Step 4: Жива перевірка на цьому хості (нічого не пише в прод)**

```bash
npm run build
mkdir -p tmp/data-agent-state
DATA_AGENT_TOKEN=$(openssl rand -hex 32) && export DATA_AGENT_TOKEN
DATA_AGENT_PORT=3100 DATA_AGENT_PUBLIC_URL=http://127.0.0.1:3100 DATA_AGENT_STATE_DIR=$PWD/tmp/data-agent-state \
  DATABASE_PATH=/var/lib/warsaw-beer-bot/bot.db node dist/data-agent/index.js &
AGENT_PID=$!
DATA_AGENT_URL=http://127.0.0.1:3100 npm run -s data-agent -- snapshot --out tmp/snapshot.db
sqlite3 tmp/snapshot.db "SELECT (SELECT COUNT(*) FROM beers), (SELECT COUNT(*) FROM beers WHERE untappd_id_source IS NOT NULL), (SELECT COUNT(DISTINCT operator) FROM legacy_orphan_dispositions), (SELECT group_concat(name) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%')"
kill "$AGENT_PID"
```

Expected: JSON з `bytes` близько 19–20 МБ; рядок sqlite: кількість пива > 60000, **0** рядків із непорожнім `untappd_id_source`, **1** різне значення `operator`, і рівно дев'ять таблиць allowlist. Якщо `buildSnapshot` падає з «columns outside the allowlist» на живій БД — прод-схема має колонку, якої немає в `migrate`; зупинись і повідом, не розширюй allowlist навмання. Числа з цього кроку запиши у звіт задачі. Файли в `tmp/` не видаляй командою — вони підуть зі скриптом прибирання наприкінці зміни.

- [ ] **Step 5: Повний гейт і коміт**

Run: `npm test && npm run typecheck`

```bash
git add scripts/data-agent-client/cli.ts scripts/data-agent-client/cli.test.ts package.json tsconfig.scripts.json
git commit -m "feat(data-agent): client CLI fetches a snapshot and verifies its checksum before writing"
```

---

## Після ядра

Наскрізне рев'ю ядра читає гілку цілком (усі чотири задачі, жодна не інлайнова) і окремо відповідає на три питання: чи може щось, крім `buildSnapshot`, покласти дані в файл, що покидає ноду; чи є шлях до `bot.db` повз `openReadOnlyDb`; чи є маршрут, який відповідає без токена, крім `/healthz` і картки агента. Знахідки рев'ю й фактичний стан ядра — вхід для плану обв'язки (`search`, `adjudicate`, `closeout`, реплей, деплой, `spec.md`).
