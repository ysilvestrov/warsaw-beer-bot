import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { loadEnv } from '../src/config/env';
import { openDb } from '../src/storage/db';
import { loadOperatorEnv } from './operator-env';
import { probeIssueRows, summarizeProbe } from '../src/jobs/adjudicate-issue-rows';
import {
  parseVerdictFile, applyVerdicts, refuseVerdictFile, summarizeVerdictFile,
} from '../src/jobs/adjudicate-apply';
import { parseAdjudicateArgs } from '../src/jobs/adjudicate-args';
import { lookupBeer } from '../src/domain/untappd-lookup';
import { CANARY_QUERY } from '../src/jobs/enrich-orphans';
import { ALGOLIA_DEFAULTS, createAlgoliaSearch } from '../src/sources/untappd/algolia';
import { isCircuitOpen } from '../src/domain/untappd-circuit';
import { deployedTreeRevision } from '../src/release/deployed-revision';

const ROOT = join(__dirname, '..');

loadOperatorEnv();

async function main(argv: string[]): Promise<number> {
  // #576 (рев'ю PR #580): друк usage не має залежати ні від оточення, ні від бази. Раніше
  // `npm run adjudicate` без аргументів на машині без DATABASE_PATH падав у loadEnv/openDb —
  // тобто рівно там, де людина шукала підказку, вона отримувала стек.
  const parsed = parseAdjudicateArgs(argv);
  if (parsed.mode === 'usage') { console.error(parsed.reason); return 2; }

  const log = pino({ level: 'info' });
  const db = openDb(loadEnv().DATABASE_PATH);
  try {

    if (parsed.mode === 'apply') {
      const file = parseVerdictFile(JSON.parse(readFileSync(parsed.path, 'utf8')));
      const nowIso = new Date().toISOString();
      // #576 I3: show the operator exactly what they are about to apply BEFORE writing anything —
      // which run, how old, what it contains. A bare "marked N, already marked M" after the fact
      // told them nothing about which file they'd just trusted.
      console.log(summarizeVerdictFile(file, nowIso));
      const refusal = refuseVerdictFile(file, { nowIso, force: parsed.force, revision: deployedTreeRevision(ROOT) });
      if (refusal !== null) { console.error(refusal); return 1; }
      const report = applyVerdicts(db, file, nowIso);
      console.log(`unrescued marked ${report.marked}, already marked ${report.alreadyMarked}; rescued marked ${report.rescuedMarked}, already marked ${report.rescuedAlreadyMarked}`);
      for (const s of report.skipped) console.log(`  skipped ${s.beer_id}: ${s.reason}`);
      return 0;
    }

    // parsed.mode === 'probe'
    const { issue, limit } = parsed;
    const env = loadEnv();
    // Read before the probe: a deploy in the middle must not lend its revision to the old code's verdicts.
    const codeRevision = deployedTreeRevision(ROOT);
    // Композиційний корінь (`src/index.ts:95`) додає сюди ще `refreshKeys`, який тягне свіжі
    // ключі зі сторінки пошуку. Тут він свідомо НЕ потрібен (#576): прогін короткий і ручний, а
    // протухлий ключ проявляється як провал канарки — тобто саме як «нічого не пишемо», що
    // й є безпечним наслідком. Тягнути сюди `untappdSearchHttp` заради цього означало б
    // копіювати половину композиційного кореня в ops-скрипт.
    const search = createAlgoliaSearch({
      appId: env.UNTAPPD_ALGOLIA_APP_ID ?? ALGOLIA_DEFAULTS.appId,
      searchKey: env.UNTAPPD_ALGOLIA_SEARCH_KEY ?? ALGOLIA_DEFAULTS.searchKey,
      proxyUrl: env.WEBSHARE_PROXY,
    });
    // #576 I1: this tool performs NO WRITES AT ALL — not "it only skips onResult", which was the
    // wrong framing that let the bug through review twice. `createPersistentCircuitBreaker`'s
    // `canAttempt` is not a pure read (it calls `deleteJobState` on a malformed or expired
    // persisted value, verified live: an expired `untappd_circuit_open_until` was gone after one
    // probe run). `isCircuitOpen` is the actual read-only primitive; `onResult` here is a no-op
    // only because nothing ever calls it, not because it is safe to call. Same key as the crons'
    // Algolia breaker (`src/index.ts:173-179`) so the shared circuit state stays shared.
    const breaker = {
      canAttempt: (now: Date) => !isCircuitOpen(db, 'untappd_circuit_open_until', now),
      onResult: () => {},
      state: 'closed' as const,
    };
    const out = await probeIssueRows({
      db, log, breaker,
      lookup: (beer) => lookupBeer({ ...beer, search }),
      canary: async () => (await search.search(CANARY_QUERY)).length > 0,
      limit,
    }, issue);

    if (out.status === 'circuit_open') { console.error('circuit open — refusing to probe'); return 1; }
    if (out.status === 'canary_failed') {
      console.error(`canary failed ${out.at} the run — nothing written`);
      return 1;
    }
    const path = `/tmp/adjudicate-${issue}-${Date.now()}.json`;
    writeFileSync(path, JSON.stringify({ ...out.file, code_revision: codeRevision }, null, 2));
    for (const v of out.file.verdicts) console.log(`  ${v.beer_id}  ${v.verdict}  ${v.brewery} / ${v.name}`);
    console.log(summarizeProbe(out.file));
    if (codeRevision === null) {
      console.log('not a deployed tree: --apply will refuse this file if it has rescued verdicts');
    }
    console.log(`\nverdicts written to ${path}`);
    console.log(`apply with: npm run adjudicate -- --apply ${path}`);
    return 0;
  } finally {
    db.close();
  }
}

// Guarded like the other ops commands: the runtime artifact's payload proof loads every
// ops entrypoint with require() and must not run any of them (artifact deployment, spec §3).
if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(err); process.exitCode = 1; });
}
