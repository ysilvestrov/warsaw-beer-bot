import { openDb } from './db';
import { migrate, V24_NOT_A_BEER_IDS, V46_CANONICALIZE_WFP22_SQL } from './schema';
import { restoreV40History } from './history-v40.testing';
import { upsertPub } from './pubs';
import { createSnapshot, insertTaps } from './snapshots';

// Minimal beer row so the enrich_failures FK (beer_id -> beers.id) is satisfiable.
// normalized_name/normalized_brewery are NOT NULL on beers (migration v1) even though
// the brief's helper omitted them; filled here with the same values as name/brewery.
function seedBeer(db: ReturnType<typeof openDb>, id: number): void {
  db.prepare(
    'INSERT INTO beers (id, brewery, name, normalized_brewery, normalized_name) VALUES (?, ?, ?, ?, ?)',
  ).run(id, `brewery-${id}`, `name-${id}`, `brewery-${id}`, `name-${id}`);
}

function insertFailure(
  db: ReturnType<typeof openDb>,
  id: number,
  outcome: 'not_found' | 'blocked',
  reviewClass: string | null,
): void {
  seedBeer(db, id);
  db.prepare(
    `INSERT INTO enrich_failures
       (beer_id, brewery, name, search_url, source_url, outcome,
        candidates_count, candidates_summary, fail_count, last_at, review_class)
     VALUES (?, 'b', 'n', '', '', ?, 0, '', 1, '2026-08-01T00:00:00.000Z', ?)`,
  ).run(id, outcome, reviewClass);
}

function dropV36ProofColumns(db: ReturnType<typeof openDb>): void {
  db.exec('DROP TRIGGER clear_rescue_on_retriage');
  for (const name of [
    'rescued_issue', 'rescued_at', 'rescued_bid', 'rescued_brewery', 'rescued_name',
    'rescued_abv', 'rescued_lookup_count', 'rescued_lookup_at', 'rescued_rearm_count',
    'rescued_probed_at',
  ]) db.exec(`ALTER TABLE enrich_failures DROP COLUMN ${name}`);
}

function dropV39AuditColumns(db: ReturnType<typeof openDb>): void {
  restoreV40History(db);
  // Replays of v39 or earlier must also undo all later column additions.
  db.exec('ALTER TABLE fests DROP COLUMN target_name_patterns');
  db.exec('ALTER TABLE fests DROP COLUMN target_min_abv');
  db.exec('ALTER TABLE untappd_had DROP COLUMN user_rating');
  db.exec('ALTER TABLE user_profiles DROP COLUMN untappd_link_revision');
  db.exec('ALTER TABLE bug_reports DROP COLUMN related_json');
  db.exec('ALTER TABLE bug_reports DROP COLUMN jev_json');
  dropV52InstallColumns(db);
  dropV54DecisionColumn(db);
}

// v54 re-runs in every rewind window below it.
function dropV54DecisionColumn(db: ReturnType<typeof openDb>): void {
  db.exec('ALTER TABLE enrich_failures DROP COLUMN decision_id');
}

// v52 (#923) re-runs in every rewind window below it and ALTERs api_usage; its tables are
// CREATE IF NOT EXISTS and survive a replay.
function dropV52InstallColumns(db: ReturnType<typeof openDb>): void {
  db.exec('ALTER TABLE api_usage DROP COLUMN install_requests');
}

function dropV37ObservationColumns(db: ReturnType<typeof openDb>): void {
  db.exec('ALTER TABLE enrich_failures DROP COLUMN rescued_real_failure_count');
  db.exec('ALTER TABLE enrich_failures DROP COLUMN real_failure_count');
}

describe('schema migrations', () => {
  it('v40 upgrades existing had rows without inventing personal ratings', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 40').get())
      .toEqual({ version: 40 });
    restoreV40History(db);
    db.exec('ALTER TABLE untappd_had DROP COLUMN user_rating');
    db.exec('ALTER TABLE user_profiles DROP COLUMN untappd_link_revision');
    db.exec('ALTER TABLE fests DROP COLUMN target_min_abv'); // v48 re-runs after the rewind below
    db.exec('ALTER TABLE fests DROP COLUMN target_name_patterns'); // and so does v49
    dropV52InstallColumns(db); // and v52
    dropV54DecisionColumn(db); // and v54
    db.prepare('DELETE FROM schema_version WHERE version = 40').run();
    seedBeer(db, 1);
    db.prepare('INSERT INTO user_profiles (telegram_id, untappd_username) VALUES (42, ?)').run('beerfan');
    db.prepare('INSERT INTO untappd_had (telegram_id, beer_id, last_seen_at) VALUES (42, 1, ?)')
      .run('2026-09-03T03:00:00Z');
    migrate(db);
    migrate(db);
    expect(db.prepare('SELECT telegram_id, untappd_username, untappd_link_revision FROM user_profiles').all())
      .toEqual([{ telegram_id: 42, untappd_username: 'beerfan', untappd_link_revision: 0 }]);
    expect(db.prepare('SELECT telegram_id, beer_id, last_seen_at, user_rating FROM untappd_had').all())
      .toEqual([{ telegram_id: 42, beer_id: 1, last_seen_at: '2026-09-03T03:00:00Z', user_rating: null }]);
    expect(() => db.prepare('UPDATE untappd_had SET user_rating = 5.1').run()).toThrow(/CHECK/);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('upgrades an already-recorded v36 database with a distinct observation generation', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 37').get())
      .toEqual({ version: 37 });
    db.exec('ALTER TABLE enrich_failures DROP COLUMN rescued_real_failure_count');
    db.exec('ALTER TABLE enrich_failures DROP COLUMN real_failure_count');
    dropV39AuditColumns(db);
    db.prepare('DELETE FROM schema_version WHERE version >= 37').run();
    migrate(db);
    const columns = (db.prepare('PRAGMA table_info(enrich_failures)').all() as { name: string }[])
      .map((column) => column.name);
    expect(columns).toContain('real_failure_count');
    expect(columns).toContain('rescued_real_failure_count');
  });

  it('v35 keeps inactive legacy-card decisions unique while retaining reopened history', () => {
    const db = openDb(':memory:');
    migrate(db);
    const insert = db.prepare(`INSERT INTO legacy_orphan_dispositions
      (beer_id, issue_number, card_brewery, card_name, card_abv,
       brewery_text, name_text, abv_key, failure_source_url,
       reason, evidence_url, operator, inactive_at)
      VALUES (?, 677, 'De Cam', 'Abrikoos 2018', 6,
              'de cam', 'abrikoos 2018', '6', '',
              'No defensible bid', 'https://example.com/evidence', 'maintainer',
              '2026-09-23T00:00:00Z')`);
    insert.run(29955);
    expect(() => insert.run(29955)).toThrow();
    expect(() => db.prepare(`UPDATE legacy_orphan_dispositions
      SET reopened_at = '2026-09-24T00:00:00Z' WHERE beer_id = 29955`).run()).toThrow();
    expect(() => db.prepare(`INSERT INTO legacy_orphan_dispositions
      (beer_id, issue_number, card_brewery, card_name, card_abv,
       brewery_text, name_text, abv_key, failure_source_url,
       reason, evidence_url, operator, inactive_at)
      VALUES (29956, 677, 'De Cam', 'Abrikoos 2018', 6,
              'de cam', 'abrikoos 2018', '6', '',
              'Another row', 'https://example.com/evidence', 'maintainer',
              '2026-09-23T00:00:00Z')`).run()).toThrow();
    db.prepare(`UPDATE legacy_orphan_dispositions SET reopened_at = '2026-09-24T00:00:00Z',
      reopening_reason = 'New evidence', reopening_evidence_url = 'https://example.com/new',
      reopening_operator = 'maintainer' WHERE beer_id = 29955`).run();
    insert.run(29955);
    expect(db.prepare('SELECT COUNT(*) AS n FROM legacy_orphan_dispositions').get()).toEqual({ n: 2 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  it('creates all tables in an empty db', () => {
    const db = openDb(':memory:');
    migrate(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'beers', 'pubs', 'tap_snapshots', 'taps', 'checkins',
        'match_links', 'user_profiles', 'user_filters', 'pub_distances',
        'schema_version', 'api_tokens',
      ]),
    );
  });

  it('is idempotent', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
  });

  // The ONLY assertion on the schema head: bump it here when a migration is added.
  // Tests of an individual migration assert that THEIR version is recorded, never
  // the head — a head pinned inside such a test silently collides with any branch
  // that adds a migration in parallel (#701 pinned 34 while #695 was adding v35).
  it('records every migration 1..55 on a fresh db, with no gaps', () => {
    const db = openDb(':memory:');
    migrate(db);
    const versions = (db.prepare('SELECT version FROM schema_version ORDER BY version').all() as { version: number }[])
      .map((r) => r.version);
    expect(versions).toEqual(Array.from({ length: 55 }, (_, i) => i + 1));
    db.close();
  });

  it('migration v52 records its version and creates the install tables and api_usage.install_requests', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 52').get())
      .toEqual({ version: 52 });
    const tables = (db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
         ('extension_installs', 'install_usage_daily', 'install_registrations_daily', 'match_misses')
       ORDER BY name`,
    ).all() as { name: string }[]).map((r) => r.name);
    expect(tables).toEqual(['extension_installs', 'install_registrations_daily', 'install_usage_daily', 'match_misses']);
    const usageCols = (db.prepare('PRAGMA table_info(api_usage)').all() as { name: string; dflt_value: string | null }[])
      .filter((c) => c.name === 'install_requests');
    expect(usageCols).toEqual([expect.objectContaining({ name: 'install_requests', dflt_value: '0' })]);
    db.close();
  });

  it('migration v38 records its version and creates the four bug report tables', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 38').get())
      .toEqual({ version: 38 });
    const columns = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
    expect(columns('bug_report_drafts')).toEqual([
      'telegram_id', 'step', 'source', 'category', 'text', 'media_json', 'updated_at',
    ]);
    expect(columns('bug_reports').slice(0, 18)).toEqual([
      'id', 'telegram_id', 'chat_id', 'status_message_id', 'locale', 'city', 'source',
      'category', 'text', 'status', 'attempts', 'last_error', 'candidates_truncated',
      'deferred_notified', 'verdict', 'issue_number', 'created_at', 'processed_at',
    ]);
    expect(columns('bug_report_media')).toEqual([
      'report_id', 'idx', 'kind', 'path', 'bytes', 'pruned_at',
    ]);
    expect(columns('bug_report_bans')).toEqual(['telegram_id', 'banned_at']);
    db.close();
  });

  it('migration v39 records its version and appends the two audit columns to bug_reports', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 39').get())
      .toEqual({ version: 39 });
    const columns = (db.prepare('PRAGMA table_info(bug_reports)').all() as { name: string }[])
      .map((column) => column.name);
    expect(columns.slice(18)).toEqual(['jev_json', 'related_json']);
    db.close();
  });

  it('v20 renames the quota table and the per-beer stamp to provider-neutral names', () => {
    const db = openDb(':memory:');
    migrate(db);

    const cols = (db.prepare(`PRAGMA table_info(beers)`).all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('web_tried_at');
    expect(cols).not.toContain('google_tried_at');

    const quotaCols = (db.prepare(`PRAGMA table_info(web_search_quota)`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(quotaCols).toEqual(['day', 'count']);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((t) => t.name);
    expect(tables).not.toContain('google_quota');

    expect(db.prepare('SELECT version FROM schema_version WHERE version = 20').get()).toEqual({ version: 20 });
    db.close();
  });

  it('migration v3 adds user_profiles.language column', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db
      .prepare("PRAGMA table_info(user_profiles)")
      .all() as { name: string; type: string; dflt_value: unknown }[];
    const lang = cols.find((c) => c.name === 'language');
    expect(lang).toBeDefined();
    expect(lang?.type).toBe('TEXT');
    expect(lang?.dflt_value).toBeNull();
  });

  test('migration v4 creates untappd_had table', () => {
    const db = openDb(':memory:');
    migrate(db);
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='untappd_had'",
      )
      .get();
    expect(row).toEqual({ name: 'untappd_had' });
    const idx = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_untappd_had_telegram'",
      )
      .get();
    expect(idx).toEqual({ name: 'idx_untappd_had_telegram' });
  });

  test('migration v5 adds beers.untappd_lookup_at + untappd_lookup_count columns', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db
      .prepare('PRAGMA table_info(beers)')
      .all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];

    const lookupAt = cols.find((c) => c.name === 'untappd_lookup_at');
    expect(lookupAt).toBeDefined();
    expect(lookupAt?.type).toBe('TEXT');
    expect(lookupAt?.notnull).toBe(0);

    const lookupCount = cols.find((c) => c.name === 'untappd_lookup_count');
    expect(lookupCount).toBeDefined();
    expect(lookupCount?.type).toBe('INTEGER');
    expect(lookupCount?.notnull).toBe(1);
    expect(String(lookupCount?.dflt_value)).toBe('0');
  });

  test('migration v6 adds beers.rating_refresh_at + rating_refresh_count columns', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db
      .prepare('PRAGMA table_info(beers)')
      .all() as { name: string; type: string; notnull: number; dflt_value: unknown }[];

    const refreshAt = cols.find((c) => c.name === 'rating_refresh_at');
    expect(refreshAt).toBeDefined();
    expect(refreshAt?.type).toBe('TEXT');
    expect(refreshAt?.notnull).toBe(0);

    const refreshCount = cols.find((c) => c.name === 'rating_refresh_count');
    expect(refreshCount).toBeDefined();
    expect(refreshCount?.type).toBe('INTEGER');
    expect(refreshCount?.notnull).toBe(1);
    expect(String(refreshCount?.dflt_value)).toBe('0');
  });

  it('migration v7 is registered and resets only orphan lookup backoff', () => {
    const db = openDb(':memory:');
    migrate(db);

    // (a) v7 is registered — this is the fail-first hook (maxV is 6 before v7).
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 7').get()).toEqual({ version: 7 });

    // (b) the v7 statement: orphans (untappd_id NULL) get backoff cleared,
    //     matched beers (untappd_id set) are left untouched.
    db.prepare(
      `INSERT INTO beers (name, brewery, normalized_name, normalized_brewery,
         untappd_id, untappd_lookup_at, untappd_lookup_count)
       VALUES ('Wocky Talky', 'JBW Brewery', 'wocky talky', 'jbw',
         NULL, '2026-05-31T21:30:08.061Z', 3)`,
    ).run();
    db.prepare(
      `INSERT INTO beers (name, brewery, normalized_name, normalized_brewery,
         untappd_id, untappd_lookup_at, untappd_lookup_count)
       VALUES ('Atak Chmielu', 'Pinta', 'atak chmielu', 'pinta',
         12345, '2026-05-31T21:30:08.061Z', 2)`,
    ).run();
    db.exec("UPDATE beers SET untappd_lookup_at = NULL, untappd_lookup_count = 0 WHERE untappd_id IS NULL");

    const orphan = db.prepare(
      "SELECT untappd_lookup_at AS at, untappd_lookup_count AS cnt FROM beers WHERE untappd_id IS NULL",
    ).get() as { at: string | null; cnt: number };
    const matched = db.prepare(
      "SELECT untappd_lookup_at AS at, untappd_lookup_count AS cnt FROM beers WHERE untappd_id = 12345",
    ).get() as { at: string | null; cnt: number };
    expect(orphan).toEqual({ at: null, cnt: 0 });
    expect(matched).toEqual({ at: '2026-05-31T21:30:08.061Z', cnt: 2 });
  });

  it('migration v8 creates api_tokens table with token_hash PK', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db
      .prepare("PRAGMA table_info(api_tokens)")
      .all() as { name: string; pk: number; notnull: number }[];
    const names = cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['token_hash', 'telegram_id', 'created_at']),
    );
    expect(cols.find((c) => c.name === 'token_hash')?.pk).toBe(1);
    expect(cols.find((c) => c.name === 'token_hash')?.notnull).toBe(1);

    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='api_tokens'")
      .all() as { name: string }[];
    expect(idx.map((i) => i.name)).toContain('idx_api_tokens_telegram');
  });

  it('api_tokens enforces the telegram_id foreign key (reject + CASCADE)', () => {
    const db = openDb(':memory:');
    migrate(db);

    // Reject: a token for a non-existent user violates the FK.
    expect(() =>
      db
        .prepare('INSERT INTO api_tokens (token_hash, telegram_id) VALUES (?, ?)')
        .run('hash-orphan', 999),
    ).toThrow(/FOREIGN KEY/);

    // CASCADE: deleting the owning profile removes its token.
    db.prepare('INSERT INTO user_profiles (telegram_id) VALUES (?)').run(42);
    db.prepare('INSERT INTO api_tokens (token_hash, telegram_id) VALUES (?, ?)').run('hash-42', 42);
    db.prepare('DELETE FROM user_profiles WHERE telegram_id = ?').run(42);
    const remaining = db
      .prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE telegram_id = ?')
      .get(42) as { n: number };
    expect(remaining.n).toBe(0);
  });

  it('migration v9 creates extension_releases with version PK and nullable file_id', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db
      .prepare('PRAGMA table_info(extension_releases)')
      .all() as { name: string; pk: number; notnull: number }[];
    const names = cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['version', 'sha256', 'notes', 'file_id', 'published_at', 'attached_by']),
    );
    expect(cols.find((c) => c.name === 'version')?.pk).toBe(1);
    expect(cols.find((c) => c.name === 'sha256')?.notnull).toBe(1);
    expect(cols.find((c) => c.name === 'file_id')?.notnull).toBe(0);
  });

  test('migration v10 creates enrich_failures table with beer_id PK', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db.prepare('PRAGMA table_info(enrich_failures)').all() as { name: string; pk: number }[];
    const names = cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'beer_id', 'brewery', 'name', 'search_url', 'outcome',
        'candidates_count', 'candidates_summary', 'fail_count', 'last_at',
      ]),
    );
    expect(cols.find((c) => c.name === 'beer_id')?.pk).toBe(1);
  });

  test('enrich_failures has a source_url column defaulting to empty string', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db.prepare(`PRAGMA table_info(enrich_failures)`).all() as Array<{
      name: string;
      dflt_value: string | null;
      notnull: number;
    }>;
    const col = cols.find((c) => c.name === 'source_url');
    expect(col).toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(col!.dflt_value).toBe("''"); // backfills existing rows on the additive migration
  });

  test('enrich_failures has nullable review columns', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db.prepare(`PRAGMA table_info(enrich_failures)`).all() as Array<{
      name: string;
      notnull: number;
    }>;
    for (const name of ['review_class', 'review_note', 'reviewed_at']) {
      const col = cols.find((c) => c.name === name);
      expect(col).toBeDefined();
      expect(col!.notnull).toBe(0); // nullable
    }
  });

  test('migration v14 adds city columns with correct constraints', () => {
    const db = openDb(':memory:');
    migrate(db);

    type ColInfo = { name: string; notnull: number; dflt_value: unknown };
    const info = (table: string) =>
      db.prepare(`PRAGMA table_info(${table})`).all() as ColInfo[];

    const pubCity = info('pubs').find((c) => c.name === 'city');
    expect(pubCity).toBeDefined();
    expect(pubCity!.notnull).toBe(1);
    expect(pubCity!.dflt_value).toBe("'warszawa'");

    const userCity = info('user_profiles').find((c) => c.name === 'city');
    expect(userCity).toBeDefined();
    expect(userCity!.notnull).toBe(0);
  });

  test('existing pubs default to warszawa', () => {
    const db = openDb(':memory:');
    migrate(db);
    db.prepare("INSERT INTO pubs (slug, name) VALUES ('x', 'X')").run();
    const row = db.prepare("SELECT city FROM pubs WHERE slug = 'x'").get() as { city: string };
    expect(row.city).toBe('warszawa');
  });

  test('migration 18 adds nullable retired_at to enrich_failures', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db.prepare(`PRAGMA table_info(enrich_failures)`).all() as { name: string; notnull: number }[];
    const retired = cols.find((c) => c.name === 'retired_at');
    expect(retired).toBeDefined();
    expect(retired!.notnull).toBe(0);
  });

  it('v21 adds the merge stamp to match_links', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = (db.prepare('PRAGMA table_info(match_links)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('merged_at');
  });

  describe('migration v22 — untappd_id_source', () => {
    it('adds the column, enforces the CHECK, and backfills exactly the pinned rows', () => {
      const db = openDb(':memory:');
      migrate(db);

      // Rewind past v22 so we can populate fixtures on a v21 schema, then let the
      // real migration (not a hand-typed copy of its SQL) run over populated data.
      // Everything from 22 up must be rewound, not just 22: migrate() compares against
      // MAX(version), so leaving a LATER row in place would make it skip v22 entirely
      // and this test would silently assert nothing.
      db.exec('ALTER TABLE beers DROP COLUMN untappd_id_source');
      db.exec('DROP TRIGGER clear_rescue_on_retriage');
      db.exec('DROP TRIGGER orphan_exit'); // v55 re-creates it in this rewind window
      db.exec('ALTER TABLE enrich_failures DROP COLUMN issue_number');
      // v26 (#379) also re-runs in this rewind window (>= 22) but ALTERs
      // user_profiles, untouched by anything else rewound here. Drop it too, or
      // the second migrate() call fails with "duplicate column name".
      db.exec('ALTER TABLE user_profiles DROP COLUMN announce_opt_out');
      // v28 (#576) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо
      // з тієї ж причини, що й рядок вище.
      db.exec('ALTER TABLE beers DROP COLUMN rearm_count');
      // v30 (MCP wiring task 1) теж перезапускається у вікні відкату і ALTER'ить
      // api_usage — скидаємо з тієї ж причини, що й рядки вище.
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_requests');
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_beers');
      // v31 (#616) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо з тієї ж причини.
      db.exec('ALTER TABLE beers DROP COLUMN rating_checked_at');
      dropV39AuditColumns(db);
      db.prepare('DELETE FROM schema_version WHERE version >= 22').run();

      // Two beers: one pinned via match_links, one not.
      db.prepare(
        `INSERT INTO beers (id, untappd_id, name, brewery, normalized_name, normalized_brewery)
         VALUES (1, 111, 'Pinned', 'B', 'pinned', 'b'), (2, 222, 'Plain', 'B', 'plain', 'b')`,
      ).run();
      db.prepare(
        `INSERT INTO match_links (ontap_ref, untappd_beer_id, confidence, reviewed_by_user)
         VALUES ('ref-1', 1, 1.0, 1), ('ref-2', 2, 0.9, 0)`,
      ).run();

      // MAX(version) is now 21, so this re-applies only v22 — this time over populated
      // tables — and its backfill UPDATE is what has to produce the result below.
      migrate(db);

      const rows = db.prepare('SELECT id, untappd_id_source FROM beers ORDER BY id').all();
      expect(rows).toEqual([
        { id: 1, untappd_id_source: 'curated' },
        { id: 2, untappd_id_source: null },
      ]);

      expect(() =>
        db.prepare('UPDATE beers SET untappd_id_source = ? WHERE id = 2').run('bogus'),
      ).toThrow(/CHECK constraint failed/);
    });

  });

  describe('migration v23 — enrich_failures.issue_number', () => {
    it('adds the column and backfills it from the legacy note suffix', () => {
      const db = openDb(':memory:');
      migrate(db);

      // Rewind v23 and populate on a v22 schema, so the real migration runs over
      // populated data rather than a hand-typed copy of its SQL.
      // Rewind >= 23, not = 23: migrate() compares against MAX(version), so leaving a
      // LATER row (v24+) in place would make it skip v23 entirely and this test would
      // silently assert nothing against the dropped column (see #377 v22 test history).
      db.exec('DROP TRIGGER clear_rescue_on_retriage');
      db.exec('DROP TRIGGER orphan_exit'); // v55 re-creates it in this rewind window
      db.exec('ALTER TABLE enrich_failures DROP COLUMN issue_number');
      // v26 (#379) also runs in this rewind window (>= 23) but isn't touched by the
      // v24 rebuild below (it ALTERs user_profiles, not enrich_failures), so its
      // column survives from the first migrate() call above. Drop it too, or the
      // second migrate() call fails with "duplicate column name" when v26 re-runs.
      db.exec('ALTER TABLE user_profiles DROP COLUMN announce_opt_out');
      // v28 (#576) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо
      // з тієї ж причини, що й рядок вище.
      db.exec('ALTER TABLE beers DROP COLUMN rearm_count');
      // v30 (MCP wiring task 1) теж перезапускається у вікні відкату і ALTER'ить
      // api_usage — скидаємо з тієї ж причини, що й рядки вище.
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_requests');
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_beers');
      // v31 (#616) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо з тієї ж причини.
      db.exec('ALTER TABLE beers DROP COLUMN rating_checked_at');
      dropV39AuditColumns(db);
      db.prepare('DELETE FROM schema_version WHERE version >= 23').run();

      db.prepare(
        `INSERT INTO beers (id, name, brewery, normalized_name, normalized_brewery)
         VALUES (1, 'A', 'B', 'a', 'b'), (2, 'C', 'B', 'c', 'b'), (3, 'D', 'B', 'd', 'b')`,
      ).run();
      db.prepare(
        `INSERT INTO enrich_failures
           (beer_id, brewery, name, search_url, outcome, candidates_count, candidates_summary,
            last_at, review_note)
         VALUES
           (1, 'B', 'A', 'u', 'not_found', 0, '', '2026-08-01T00:00:00Z', 'alias gap → #347'),
           (2, 'B', 'C', 'u', 'not_found', 0, '', '2026-08-01T00:00:00Z',
            'moved → #405 (re-routed 2026-08-14 from #347)'),
           (3, 'B', 'D', 'u', 'not_found', 0, '', '2026-08-01T00:00:00Z', 'no issue here')`,
      ).run();

      migrate(db);

      const rows = db.prepare('SELECT beer_id, issue_number FROM enrich_failures ORDER BY beer_id')
        .all();
      expect(rows).toEqual([
        { beer_id: 1, issue_number: 347 },
        // The 2026-08-14 re-routing notes broke the clean suffix; CAST stops at the
        // first non-digit, so they still resolve instead of being lost.
        { beer_id: 2, issue_number: 405 },
        { beer_id: 3, issue_number: null },
      ]);
    });

    it('registers version 23', () => {
      const db = openDb(':memory:');
      migrate(db);
      expect(db.prepare('SELECT version FROM schema_version WHERE version = 23').get()).toEqual({ version: 23 });
    });
  });

  describe('v24 triage vocabulary', () => {
    it('accepts the new class set and rejects wontfix', () => {
      const db = openDb(':memory:');
      migrate(db);
      seedBeer(db, 900);
      const write = (cls: string) =>
        db.prepare(
          `INSERT INTO enrich_failures
             (beer_id, brewery, name, search_url, source_url, outcome,
              candidates_count, candidates_summary, fail_count, last_at, review_class)
           VALUES (900, 'b', 'n', '', '', 'not_found', 0, '', 1, '2026-08-01T00:00:00.000Z', ?)
           ON CONFLICT(beer_id) DO UPDATE SET review_class = excluded.review_class`,
        ).run(cls);

      for (const cls of ['parser_bug', 'matcher_bug', 'not_on_untappd', 'unidentifiable', 'not_a_beer']) {
        expect(() => write(cls)).not.toThrow();
      }
      expect(() => write('wontfix')).toThrow(/CHECK/i);
    });

    it('refuses any class on a row we could not ask about (outcome != not_found)', () => {
      const db = openDb(':memory:');
      migrate(db);
      seedBeer(db, 901);
      const insertBlocked = (cls: string | null) =>
        db.prepare(
          `INSERT INTO enrich_failures
             (beer_id, brewery, name, search_url, source_url, outcome,
              candidates_count, candidates_summary, fail_count, last_at, review_class)
           VALUES (901, 'b', 'n', '', '', 'blocked', 0, '', 1, '2026-08-01T00:00:00.000Z', ?)
           ON CONFLICT(beer_id) DO UPDATE SET review_class = excluded.review_class`,
        ).run(cls);

      expect(() => insertBlocked(null)).not.toThrow();
      // The point of the constraint: this must fail for RAW SQL, not only via the chokepoint.
      expect(() => insertBlocked('unidentifiable')).toThrow(/CHECK/i);
    });

    it('rewrites legacy wontfix rows during the rebuild', () => {
      const db = openDb(':memory:');
      // Rewind to v23 so the v24 migration runs against real legacy data.
      db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);`);
      migrate(db);
      dropV39AuditColumns(db);
      db.prepare('DELETE FROM schema_version WHERE version >= 24').run();
      // v26 (#379) also re-runs in this rewind window (>= 24) but ALTERs
      // user_profiles, not enrich_failures, so the manual rebuild below doesn't
      // erase its column the way it erases enrich_failures' v25 column. Drop it
      // too, or the second migrate() call fails with "duplicate column name".
      db.exec('ALTER TABLE user_profiles DROP COLUMN announce_opt_out');
      // v28 (#576) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо
      // з тієї ж причини, що й рядок вище.
      db.exec('ALTER TABLE beers DROP COLUMN rearm_count');
      // v30 (MCP wiring task 1) теж перезапускається у вікні відкату і ALTER'ить
      // api_usage — скидаємо з тієї ж причини, що й рядки вище.
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_requests');
      db.exec('ALTER TABLE api_usage DROP COLUMN mcp_beers');
      // v31 (#616) теж перезапускається у вікні відкату і ALTER'ить beers — скидаємо з тієї ж причини.
      db.exec('ALTER TABLE beers DROP COLUMN rating_checked_at');
      db.exec(`
        DROP TABLE enrich_failures;
        CREATE TABLE enrich_failures (
          beer_id INTEGER NOT NULL PRIMARY KEY REFERENCES beers(id) ON DELETE CASCADE,
          brewery TEXT NOT NULL, name TEXT NOT NULL, search_url TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('not_found','blocked')),
          candidates_count INTEGER NOT NULL, candidates_summary TEXT NOT NULL,
          fail_count INTEGER NOT NULL DEFAULT 1, last_at TEXT NOT NULL,
          source_url TEXT NOT NULL DEFAULT '',
          review_class TEXT CHECK (review_class IN ('parser_bug','matcher_bug','not_on_untappd','wontfix')),
          review_note TEXT, reviewed_at TEXT, retired_at TEXT, issue_number INTEGER
        );
      `);

      const notABeer = V24_NOT_A_BEER_IDS[0];
      insertFailure(db, notABeer, 'not_found', 'wontfix');       // enumerated non-beer
      insertFailure(db, 777001, 'not_found', 'wontfix');          // survivor -> re-triage
      insertFailure(db, 777002, 'blocked', 'wontfix');            // sealed with no evidence
      insertFailure(db, 777003, 'not_found', 'matcher_bug');      // untouched
      db.prepare(`UPDATE enrich_failures SET review_note = 'old note', reviewed_at = '2026-06-19T00:00:00.000Z'
                   WHERE beer_id IN (?, ?)`).run(notABeer, 777001);

      migrate(db);

      const cls = (id: number) =>
        (db.prepare('SELECT review_class AS c FROM enrich_failures WHERE beer_id = ?').get(id) as { c: string | null }).c;
      expect(cls(notABeer)).toBe('not_a_beer');
      expect(cls(777001)).toBeNull();
      expect(cls(777002)).toBeNull();
      expect(cls(777003)).toBe('matcher_bug');

      // A voided verdict must not leave a reviewed_at behind: the row has to look
      // untriaged to listUntriagedFailures, not merely unclassified.
      const voided = db.prepare('SELECT reviewed_at AS r, review_note AS n FROM enrich_failures WHERE beer_id = ?')
        .get(777001) as { r: string | null; n: string };
      expect(voided.r).toBeNull();
      expect(voided.n).toContain('old note');   // audit trail preserved
      expect(voided.n).toContain('#377');

      // not_a_beer keeps its verdict: it was re-derived from the product itself.
      const kept = db.prepare('SELECT reviewed_at AS r FROM enrich_failures WHERE beer_id = ?')
        .get(notABeer) as { r: string | null };
      expect(kept.r).not.toBeNull();

      // The rewind deleted v24's record; the second migrate() must have re-recorded it.
      expect(db.prepare('SELECT version FROM schema_version WHERE version = 24').get()).toEqual({ version: 24 });
    });
  });

  describe('migration v25 — enrich_failures.unlocked_at', () => {
    // Red if migration 25 is removed or renamed (the column is the only local fact
    // the pool queries may read about an unlock), OR if v25's entry is placed before
    // v24's rebuild in MIGRATIONS: migrate() computes its starting version once,
    // before iterating (schema.ts's `current`), so array position — not the
    // `version` field — decides run order within a single migrate() call on a fresh
    // DB. A misordered v25 would have its ALTER run first and then get silently
    // erased by v24's rebuild, which copies a fixed column list. This assertion
    // inspects the schema that survives the *whole* migrate() run, so it catches
    // that regardless of which migration caused the drop.
    it('v25 adds enrich_failures.unlocked_at, nullable and NULL for every existing row', () => {
      const db = openDb(':memory:');
      migrate(db);
      const cols = db.prepare(`PRAGMA table_info(enrich_failures)`).all() as {
        name: string; type: string; notnull: number; dflt_value: string | null;
      }[];
      const col = cols.find((c) => c.name === 'unlocked_at');
      expect(col).toBeDefined();
      expect(col!.type).toBe('TEXT');
      expect(col!.notnull).toBe(0);
      expect(col!.dflt_value).toBeNull();
    });

    // Red only if the v25 entry is never added to MIGRATIONS at all (migrate()
    // would then stop recording at 24). This does NOT detect misordering within
    // MIGRATIONS: migrate() compares each migration's `version` field against a
    // `current` value computed once before the loop starts (schema.ts:416-417), so
    // on a fresh DB every migration's `version > 0` regardless of array position —
    // a v25 entry placed before v24's rebuild would still run, and schema_version
    // would still end up with both 24 and 25, and MAX(version) would still be 25.
    // The column-presence test above is what actually pins ordering.
    //
    // Deviation from the brief: uses this project's own schema_version table rather
    // than PRAGMA user_version. migrate() (src/storage/schema.ts) never sets SQLite's
    // user_version pragma — it tracks the applied version in schema_version instead
    // (see the other "registers version N" checks in this file) — so the
    // pragma would read 0 regardless of migration state and could never go red/green
    // on the thing this test is meant to check.
    it('v25 is reachable and recorded in schema_version', () => {
      const db = openDb(':memory:');
      migrate(db);
      expect(db.prepare('SELECT version FROM schema_version WHERE version = 25').get()).toEqual({ version: 25 });
    });
  });

  describe('migration v33 — match_links keyed by the tap brewery + name pair (#632)', () => {
    it('splits links by the breweries seen in snapshots, keeps only proven pins and stamps, drops dead links', () => {
      const db = openDb(':memory:');
      migrate(db);
      // Відкат лише v33: стара форма таблиці (ключ — сама назва), дані — поверх неї, далі справжня міграція.
      db.exec(`
        DROP TABLE match_links;
        CREATE TABLE match_links (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ontap_ref TEXT NOT NULL UNIQUE,
          untappd_beer_id INTEGER REFERENCES beers(id),
          confidence REAL NOT NULL,
          reviewed_by_user INTEGER NOT NULL DEFAULT 0,
          merged_at TEXT
        );
      `);
      dropV37ObservationColumns(db);
      dropV36ProofColumns(db);
      dropV39AuditColumns(db);
      db.prepare('DELETE FROM schema_version WHERE version >= 33').run();
      for (const id of [1, 2, 3, 4]) seedBeer(db, id);

      const pubA = upsertPub(db, { slug: 'a', name: 'A', address: null, lat: null, lon: null, city: 'warszawa' });
      const pubB = upsertPub(db, { slug: 'b', name: 'B', address: null, lat: null, lon: null, city: 'warszawa' });
      const pubC = upsertPub(db, { slug: 'c', name: 'C', address: null, lat: null, lon: null, city: 'warszawa' });
      const tap = (beer_ref: string, brewery_ref: string | null) =>
        ({ tap_number: 1, beer_ref, brewery_ref, abv: null, ibu: null, style: null, u_rating: null });
      // Сплячий паб: його останній знімок старший за вікно збереження (MAX 09-02 − 13 днів = 08-20) — ретеншн лишає такі назавжди.
      insertTaps(db, createSnapshot(db, pubC, '2026-04-27T00:00:00Z'), [tap('Dormant', 'Dormant Brewery')]);
      insertTaps(db, createSnapshot(db, pubA, '2026-09-01T00:00:00Z'), [
        tap('Solo', 'Solo Brewery'), tap('Hefeweizen', 'Friedenfelser Brewery'), tap('No Brewery', null),
      ]);
      insertTaps(db, createSnapshot(db, pubB, '2026-09-02T00:00:00Z'), [
        tap('Hefeweizen', 'Brauerei Rittmayer Hallerndorf Brewery'), tap('Old Stamp', 'Old Brewery'),
      ]);
      db.prepare(
        `INSERT INTO match_links (ontap_ref, untappd_beer_id, confidence, reviewed_by_user, merged_at) VALUES
           ('Solo', 1, 1.0, 1, '2026-09-05T00:00:00Z'),
           ('Old Stamp', 2, 1.0, 0, '2026-08-01T00:00:00Z'),
           ('Hefeweizen', 3, 1.0, 1, '2026-09-05T00:00:00Z'),
           ('No Brewery', 4, 0.9, 0, NULL),
           ('Dead', 1, 1.0, 1, '2026-09-05T00:00:00Z'),
           ('Dormant', 2, 1.0, 1, '2026-06-01T00:00:00Z')`,
      ).run();

      migrate(db);

      expect(db.prepare(
        `SELECT ontap_ref, brewery_ref, untappd_beer_id, confidence, reviewed_by_user, merged_at
           FROM match_links ORDER BY ontap_ref, brewery_ref`,
      ).all()).toEqual([
        // Штамп старший за вікно і пін без знімка у вікні: доказ броварні міг бути видалений — обидва скидаються, хоча merged_at новіший за перший знімок назви.
        { ontap_ref: 'Dormant', brewery_ref: 'Dormant Brewery', untappd_beer_id: 2, confidence: 1, reviewed_by_user: 0, merged_at: null },
        // Кілька броварень: копія на кожну пару, без піна й штампа — інжест перерахує; confidence не вище 0.99, щоб
        // пізніше злиття сироти лише переспрямувало лінк, а не штампувало (mergeIntoCanonical: WHERE confidence >= 1.0).
        { ontap_ref: 'Hefeweizen', brewery_ref: 'Brauerei Rittmayer Hallerndorf Brewery', untappd_beer_id: 3, confidence: 0.99, reviewed_by_user: 0, merged_at: null },
        { ontap_ref: 'Hefeweizen', brewery_ref: 'Friedenfelser Brewery', untappd_beer_id: 3, confidence: 0.99, reviewed_by_user: 0, merged_at: null },
        // Кран без броварні — пара з порожнім текстом.
        { ontap_ref: 'No Brewery', brewery_ref: '', untappd_beer_id: 4, confidence: 0.9, reviewed_by_user: 0, merged_at: null },
        // Штамп поза вікном збереження (08-01 < 08-20): свідок злиття міг бути видалений.
        { ontap_ref: 'Old Stamp', brewery_ref: 'Old Brewery', untappd_beer_id: 2, confidence: 1, reviewed_by_user: 0, merged_at: null },
        // Одна броварня: пін і доведений штамп лишаються. 'Dead' (жодного крана) видалено разом із піном.
        { ontap_ref: 'Solo', brewery_ref: 'Solo Brewery', untappd_beer_id: 1, confidence: 1, reviewed_by_user: 1, merged_at: '2026-09-05T00:00:00Z' },
      ]);

      // Ключ — пара: та сама пара вдруге падає, та сама назва іншої броварні — ні.
      const insert = db.prepare('INSERT INTO match_links (ontap_ref, brewery_ref, untappd_beer_id, confidence) VALUES (?, ?, 1, 1.0)');
      expect(() => insert.run('Solo', 'Solo Brewery')).toThrow(/UNIQUE/);
      expect(() => insert.run('Solo', 'Another Brewery')).not.toThrow();
    });
  });
});

describe('v31 rating_checked_at (#616)', () => {
  it('adds a nullable beers.rating_checked_at with no backfill', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = db.prepare('PRAGMA table_info(beers)').all() as { name: string; notnull: number; dflt_value: unknown }[];
    const col = cols.find((c) => c.name === 'rating_checked_at');
    expect(col).toBeDefined();
    expect(col!.notnull).toBe(0);
    expect(col!.dflt_value).toBeNull();
    db.prepare(`INSERT INTO beers (untappd_id, name, brewery, rating_global, normalized_name, normalized_brewery)
                VALUES (4473, 'Guinness Draught', 'Guinness', 3.77, 'guinness draught', 'guinness')`).run();
    const row = db.prepare('SELECT rating_checked_at FROM beers WHERE untappd_id = 4473').get() as { rating_checked_at: string | null };
    expect(row.rating_checked_at).toBeNull();
  });

  it('resets the legacy HTML-job backoff and turns stored zeros into NULL', () => {
    // Рядки, записані до v31: бекоф старої джоби (count/at мали інший зміст) і рейтинг 0.
    const db = openDb(':memory:');
    migrate(db);
    db.exec('ALTER TABLE beers DROP COLUMN rating_checked_at');
    dropV37ObservationColumns(db);
    dropV36ProofColumns(db);
    dropV39AuditColumns(db);
    db.prepare('DELETE FROM schema_version WHERE version >= 31').run();
    db.prepare(`INSERT INTO beers (id, untappd_id, name, brewery, rating_global, normalized_name, normalized_brewery, rating_refresh_at, rating_refresh_count)
                VALUES (1, 6869890, 'Prototype', 'Funky Fluid', 0, 'prototype', 'funky fluid', '2026-09-12T01:30:00.000Z', 4),
                       (2, 4473, 'Guinness Draught', 'Guinness', 3.77, 'guinness draught', 'guinness', '2026-09-12T01:30:00.000Z', 0)`).run();
    migrate(db);
    const rows = db.prepare('SELECT id, rating_global, rating_refresh_at, rating_refresh_count FROM beers ORDER BY id').all();
    expect(rows).toEqual([
      { id: 1, rating_global: null, rating_refresh_at: null, rating_refresh_count: 0 },
      { id: 2, rating_global: 3.77, rating_refresh_at: null, rating_refresh_count: 0 },
    ]);
  });
});

describe('v32 beer_aliases (#614)', () => {
  it('creates beer_aliases keyed by the exact card text of brewery and name and the card ABV', () => {
    const db = openDb(':memory:');
    migrate(db);
    const cols = (db.prepare('PRAGMA table_info(beer_aliases)').all() as { name: string }[])
      .map((c) => c.name);
    expect(cols).toEqual([
      'id', 'beer_id', 'brewery', 'name', 'brewery_text', 'name_text', 'abv_key', 'created_at',
    ]);
    db.prepare(`INSERT INTO beers (id, untappd_id, name, brewery, normalized_name, normalized_brewery)
                VALUES (8, 5940, 'Leffe Blonde / Blond', 'Abbaye de Leffe', 'leffe blonde blond', 'leffe'),
                       (10, 2948556, 'Leffe Blonde / Blond 0,0%', 'Abbaye de Leffe', 'leffe blonde blond 0 0', 'leffe')`).run();
    const insert = db.prepare(
      `INSERT INTO beer_aliases (beer_id, brewery, name, brewery_text, name_text, abv_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-09-14T07:13:20Z')`,
    );
    insert.run(8, 'LEFFE', 'BLONDE', 'leffe', 'blonde', '6.6');
    // Той самий текст з іншим ABV — інший ключ: 0%- і алкогольна версія живуть поруч.
    insert.run(10, 'LEFFE', 'BLONDE', 'leffe', 'blonde', '0');
    // Той самий текст і ABV удруге відмовляються.
    expect(() => insert.run(10, 'LEFFE', 'BLONDE', 'leffe', 'blonde', '6.6')).toThrow(/UNIQUE constraint failed/);
  });

  it('drops a beer row\'s aliases together with the row', () => {
    const db = openDb(':memory:');
    migrate(db);
    db.prepare(`INSERT INTO beers (id, untappd_id, name, brewery, normalized_name, normalized_brewery)
                VALUES (2815, 3548624, 'Black Bean', 'Varvar Brew', 'black bean', 'varvar brew')`).run();
    db.prepare(
      `INSERT INTO beer_aliases (beer_id, brewery, name, brewery_text, name_text, abv_key, created_at)
       VALUES (2815, 'VARVAR', 'BLACK BEAN IS', 'varvar', 'black bean is', '', '2026-09-14T07:13:20Z')`,
    ).run();
    db.prepare('DELETE FROM beers WHERE id = 2815').run();
    const left = db.prepare('SELECT COUNT(*) AS n FROM beer_aliases').get() as { n: number };
    expect(left.n).toBe(0);
  });
});

describe('v34 legacy_card_repairs (#696)', () => {
  it('retains one durable decision per removed orphan and rejects incomplete audit records', () => {
    const db = openDb(':memory:');
    migrate(db);
    const columns = (db.prepare('PRAGMA table_info(legacy_card_repairs)').all() as { name: string }[])
      .map((column) => column.name);
    expect(columns).toEqual([
      'id', 'orphan_beer_id', 'issue_number', 'card_brewery', 'card_name', 'card_abv',
      'failure_source_url', 'target_bid', 'canonical_beer_id', 'evidence_url',
      'operator', 'reason', 'overwrite_abv', 'prior_canonical_abv',
      'final_canonical_abv', 'applied_at',
    ]);

    const insert = db.prepare(`
      INSERT INTO legacy_card_repairs (
        orphan_beer_id, issue_number, card_brewery, card_name, card_abv,
        failure_source_url, target_bid, canonical_beer_id, evidence_url,
        operator, reason, overwrite_abv, prior_canonical_abv,
        final_canonical_abv, applied_at
      ) VALUES (29955, 677, ?, ?, 6, 'https://flasker.com.ua/', 3615616, 77,
                ?, ?, ?, ?, 6, 7, '2026-09-23T00:00:00Z')
    `);
    const valid = ['De Cam', 'Abrikoos Rabarber 2018', 'https://flasker.com.ua/product/de-cam/',
      'operator-1', 'Shop ABV differs from Untappd'];
    insert.run(...valid, 1);
    expect(() => insert.run(...valid, 1)).toThrow(/UNIQUE constraint failed/);
    for (const invalid of [
      ['', valid[1], valid[2], valid[3], valid[4], 1],
      [valid[0], '', valid[2], valid[3], valid[4], 1],
      [valid[0], valid[1], '', valid[3], valid[4], 1],
      [valid[0], valid[1], valid[2], '', valid[4], 1],
      [valid[0], valid[1], valid[2], valid[3], '', 1],
      [...valid, 2],
    ]) {
      db.prepare('DELETE FROM legacy_card_repairs').run();
      expect(() => insert.run(...invalid)).toThrow(/CHECK constraint failed/);
    }
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 34').get()).toEqual({ version: 34 });
    db.close();
  });
});

describe('v46 fest venue slug canonicalization (#809)', () => {
  it('migration v46 canonicalizes obsolete wfp22 venue feed_path and preserves other or newer fests', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(db.prepare('SELECT version FROM schema_version WHERE version = 46').get()).toEqual({ version: 46 });

    // Simulate an existing database that had the obsolete seed
    db.prepare(`
      UPDATE fest_venues
         SET feed_path = '/v/warsaw-beer-festival-warszawski-festiwal-piwa/11142155/activity'
       WHERE venue_id = 11142155
         AND fest_id = (SELECT id FROM fests WHERE slug = 'wfp22')
    `).run();

    // Insert another fest sharing venue 11142155
    db.prepare("INSERT INTO fests (slug, name, menu_venue_id, target_min_rating, target_style_patterns) VALUES ('other', 'Other', 11142155, 3.8, '[]')").run();
    const otherFest = db.prepare("SELECT id FROM fests WHERE slug = 'other'").get() as { id: number };
    db.prepare("INSERT INTO fest_venues (fest_id, venue_id, label, feed_path) VALUES (?, 11142155, 'Other', '/v/other/11142155/activity')").run(otherFest.id);

    // Re-run migration 46 SQL
    db.exec(V46_CANONICALIZE_WFP22_SQL);

    // Obsolete path was canonicalized
    const row = db.prepare("SELECT feed_path FROM fest_venues WHERE venue_id = 11142155 AND fest_id = (SELECT id FROM fests WHERE slug = 'wfp22')").get() as { feed_path: string };
    expect(row.feed_path).toBe('/v/warszawski-festiwal-piwa/11142155/activity');

    // Other fest was untouched
    const otherRow = db.prepare('SELECT feed_path FROM fest_venues WHERE fest_id = ?').get(otherFest.id) as { feed_path: string };
    expect(otherRow.feed_path).toBe('/v/other/11142155/activity');

    // Newer/future path is not regressed
    db.prepare(`
      UPDATE fest_venues
         SET feed_path = '/v/wfp-future/11142155/activity'
       WHERE venue_id = 11142155
         AND fest_id = (SELECT id FROM fests WHERE slug = 'wfp22')
    `).run();
    db.exec(V46_CANONICALIZE_WFP22_SQL);
    const futureRow = db.prepare("SELECT feed_path FROM fest_venues WHERE venue_id = 11142155 AND fest_id = (SELECT id FROM fests WHERE slug = 'wfp22')").get() as { feed_path: string };
    expect(futureRow.feed_path).toBe('/v/wfp-future/11142155/activity');

    db.close();
  });
});
