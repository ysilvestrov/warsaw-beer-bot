import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/storage/db';
import { migrate } from '../src/storage/schema';
import { seedBeer } from '../src/storage/seed-beer.testing';
import { recordEnrichFailure, setEnrichFailureReview } from '../src/storage/enrich_failures';

const ROOT = join(__dirname, '..');

// The rule itself is tested in src/jobs/adjudicate-apply.test.ts; this proves the command obeys it.
// The tests run from a git checkout, which is exactly the tree whose revision is not known.
it('--apply --force of a rescued verdict from a git checkout exits 1 and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-adjudicate-'));
  const dbPath = join(dir, 'bot.db');
  const db = openDb(dbPath);
  migrate(db);
  const beerId = seedBeer(db, {
    untappd_id: null, name: 'Row', brewery: 'Mad Brew', style: null, abv: null, rating_global: null,
    normalized_name: 'row', normalized_brewery: 'mad brew',
  });
  recordEnrichFailure(db, {
    beer_id: beerId, brewery: 'Mad Brew', name: 'Row', search_url: '', source_url: '',
    outcome: 'not_found', candidates_count: 0, candidates_summary: '', at: '2026-08-01T00:00:00Z',
  });
  expect(setEnrichFailureReview(db, beerId, 'matcher_bug', 'note', '2026-08-01T01:00:00Z', 900)).toBe('written');
  const verdicts = join(dir, 'verdicts.json');
  writeFileSync(verdicts, JSON.stringify({
    issue: 900, probed_at: new Date(Date.now() - 60_000).toISOString(), code_revision: 'a'.repeat(40),
    verdicts: [{
      beer_id: beerId, brewery: 'Mad Brew', name: 'Row', lookup_count: 0, lookup_at: null, rearm_count: 0,
      verdict: 'rescued', bid: 42, abv: null, real_failure_count: 1,
    }],
  }));

  const run = spawnSync(process.execPath, [
    '--import', 'tsx', join(ROOT, 'scripts/adjudicate-runner.ts'), '--apply', verdicts, '--force',
  ], {
    cwd: ROOT, encoding: 'utf8',
    env: {
      ...process.env, DATABASE_PATH: dbPath, DOTENV_CONFIG_PATH: join(dir, 'none.env'),
      TELEGRAM_BOT_TOKEN: 'test-token-123', OSRM_BASE_URL: 'http://localhost', NOMINATIM_USER_AGENT: 'test',
    },
  });

  expect(run.stderr).toContain('refusing: this file has rescued verdicts');
  expect(run.status).toBe(1);
  expect(db.prepare('SELECT rescued_issue, rescued_at FROM enrich_failures WHERE beer_id = ?').get(beerId))
    .toEqual({ rescued_issue: null, rescued_at: null });
  db.close();
}, 60_000);
