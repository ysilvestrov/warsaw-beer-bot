import fs from 'fs';
import type { DB } from './db';
import { getJobState } from './job_state';
import { getUsageForDate } from './api_usage';
import { installDayStats } from './install_stats';
import { countLinkedExits } from './orphan_exits';
import { inactiveLegacyOrphanPredicate, orphanNotOnTapPredicate } from './beers';
import { warsawDateAndHour, previousDate } from '../domain/warsaw-time';

export interface StatusMetrics {
  lastScrapeHoursAgo: number | null;
  pubsScraped24h: number;
  beersTotal: number;
  beersMatched: number;
  orphansPending: number;
  // #368/#486: розмір черги relay-дренажу — orphan'и, яких enrich-крон бачить ЛИШЕ через
  // relay-пул (не на крані зараз), за винятком not_a_beer/retired. Той самий предикат, що
  // й у listRelayLookupCandidates, мінус backoff. Назва «offCron» була неправдою: цей
  // лічильник ніколи не міряв cron-недосяжність — недосяжних за побудовою партиції немає
  // (замок і вичерпаний backoff — окремі, свідомі фільтри поверх неї).
  orphansRelayQueue: number;
  ratingsMissing: number;
  /** #616: злінковані рядки зі штампом звірки рейтингу, свіжішим за 30 днів — покриття циклу гідратора. */
  ratingsChecked30d: number;
  snapshots: number;
  taps: number;
  dbSizeMb: number | null;
  usersTotal: number;
  usersLinked: number;
  onTapDistinct: number;
  onTapPubs: number;
  newOnTap24h: number;
  enrichMatched24h: number;
  enrichFailures24h: number;
  untappdSearchHealthy: boolean;
  extMatchRequests: number;   // total /match requests, previous Warsaw day
  extMatchAnon: number;       // anonymous subset
  extMatchBeers: number;      // sum of beers, previous Warsaw day
  mcpMatchRequests: number;   // MCP match_beers tool calls, previous Warsaw day
  mcpMatchBeers: number;      // sum of beers submitted through MCP, previous Warsaw day
  // #923 §2.6: extension installs without Telegram, previous Warsaw day (installs, not people).
  installsActive: number;
  installMisses: number;
  installEnrichLinks: number;
  installRegistrations: number;
  installRegistrationsRejected: number;
  installsEnrichCapped: number;
  // #377 part B. Two of these can refute the design that produced them:
  // `sealUnidentifiableReobserved` at 0 means the rows are formally back in a pool but
  // the cron never reaches them — the mechanism is dead. A high re-observed count with
  // a FLAT `sealUnidentifiable` means it runs and buys nothing. Counting seals *lifted*
  // is impossible after the fact: the auto-unseal in recordEnrichFailure nulls
  // review_class AND reviewed_at, erasing the evidence the row was ever sealed.
  sealUnidentifiable: number;
  sealUnidentifiableReobserved: number;
  sealNotABeer: number;
  sealNotABeer7d: number;
  // retired_at claims "a shipped fix resolved this". If it had, clearEnrichFailure
  // would have deleted the row outright — so a retired row that is still an orphan is
  // an assertion falsified by its own existence. Growth means retired_at is being
  // written as blindly as wontfix was.
  sealRetiredFalsified: number;
  // #421. Each falsifies a premise of the fix-keyed lock. `lockedRows` is the quota the
  // lock is saving; a number that only grows means fixes are not shipping, which is a
  // backlog signal rather than a mechanism failure. `unlocked7d` at zero across a week in
  // which issues closed means the mechanism is DEAD — the same shape as part B's signal.
  // `verdictsOutlived7d` near the unlock count means our fixes never cover the rows that
  // motivated them, i.e. the lock buys reversibility with nothing behind it.
  lockedRows: number;
  unlocked7d: number;
  verdictsOutlived7d: number;
  // #558. `unrescuedRows` робить новий стан видимим, а не мовчазним. `unlockedUnadjudicated7d`
  // — міра ДОТРИМАННЯ правила: рядок, чий вердикт пережив свій фікс (beat 2 residue: клас
  // очищено, issue_number лишився) і на якого досі нема вердикту адюдикації. Правило
  // застосовують — цифра мала; тихо пропускають — росте. Обидві дешеві й не потребують
  // знімка стану: порівнювати outcome+candidates_count до/після перезарядки було б
  // неможливо без двох додаткових колонок, бо recordEnrichFailure їх перезаписує.
  //
  // Review finding #2 (2026-09-02): перша редакція ключувалась на `unlocked_at`, який
  // beat 2 нулить на найближчому ж провалі — а щойно перезаряджений рядок (лічильник = 0)
  // сортується ПЕРШИМ в обох пулах, тож до дайджесту о ~09:00 рядок майже завжди вже встиг
  // і спалити спробу, і покинути колонку. Цифра читалась як ~0 незалежно від того,
  // дотримались правила чи ні — вона не могла впасти гучно. Це була помилка дизайну, не
  // лише реалізації: замінено на `verdictsOutlived7d`-подібний запит (той самий залишок:
  // клас очищено, issue_number лишився), звужений до рядків без `unrescued_at` — цей стан
  // живе повний тиждень.
  unrescuedRows: number;
  unlockedUnadjudicated7d: number;
  // Spec 2026-12-26-factory-outcome-status-design. Null only in a snapshot older than these fields.
  /** Different beers on the latest snapshots of pubs read within three days, but those nobody will link. */
  onTapBeers: number | null;
  /** Those of them without a link to Untappd. */
  onTapOrphans: number | null;
  /** Pubs whose latest snapshot is within three days. */
  freshPubs: number | null;
  /** Rows of an issue that left it because their beer got a link. */
  rowsLinked24h: number | null;
  rowsLinked7d: number | null;
}

const FRESH_CTE = `
  WITH fresh AS (
    SELECT pub_id, MAX(snapshot_at) AS at FROM tap_snapshots GROUP BY pub_id HAVING MAX(snapshot_at) >= ?)`;

function onTapCounts(db: DB, sinceIso: string): { beers: number; orphans: number } {
  // A tap without a match_links row is empty or nameless: refresh-ontap skips it, and so does this.
  return db.prepare(`${FRESH_CTE},
    pairs AS (
      SELECT DISTINCT t.beer_ref, coalesce(t.brewery_ref, '') AS brewery_ref FROM taps t
      JOIN tap_snapshots s ON s.id = t.snapshot_id
      JOIN fresh f ON f.pub_id = s.pub_id AND f.at = s.snapshot_at)
    SELECT COUNT(*) AS beers, COUNT(*) FILTER (WHERE b.untappd_id IS NULL) AS orphans
      FROM pairs p
      JOIN match_links ml ON ml.ontap_ref = p.beer_ref AND ml.brewery_ref = p.brewery_ref
      LEFT JOIN beers b ON b.id = ml.untappd_beer_id
      LEFT JOIN enrich_failures ef ON ef.beer_id = b.id
     WHERE ef.review_class IS NOT 'not_a_beer' AND ef.retired_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM legacy_orphan_dispositions lod
         WHERE lod.beer_id = b.id AND lod.reopened_at IS NULL)`)
    .get(sinceIso) as { beers: number; orphans: number };
}

export function collectStatus(db: DB, now: Date): StatusMetrics {
  const nowMs = now.getTime();
  const cutoff24 = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const cutoff7d = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  const cutoff30d = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();

  const count = (sql: string, params: unknown[] = []): number =>
    (db.prepare(sql).get(...params) as { c: number }).c;

  const canaryRaw = getJobState(db, 'untappd_search_canary');
  // A malformed canary must never read as healthy; it also must not take the whole collector down.
  let canaryOk = true;
  if (canaryRaw) {
    try {
      const parsed = JSON.parse(canaryRaw) as { ok?: unknown } | null;
      canaryOk = parsed !== null && typeof parsed === 'object' && parsed.ok === true;
    } catch { canaryOk = false; }
  }
  const circuitOpenUntil = getJobState(db, 'untappd_circuit_open_until');
  const circuitOpen = circuitOpenUntil != null && Date.parse(circuitOpenUntil) > nowMs;

  const maxAt = (db.prepare('SELECT MAX(snapshot_at) AS m FROM tap_snapshots').get() as { m: string | null }).m;
  const lastScrapeHoursAgo = maxAt === null ? null : (nowMs - Date.parse(maxAt)) / 3600000;

  const latestCte = `
    WITH latest AS (
      SELECT s.id AS id, s.pub_id AS pub_id FROM tap_snapshots s
      INNER JOIN (SELECT pub_id, MAX(snapshot_at) AS m FROM tap_snapshots GROUP BY pub_id) x
        ON x.pub_id = s.pub_id AND x.m = s.snapshot_at
    )`;

  let dbSizeMb: number | null = null;
  if (db.name && db.name !== ':memory:') {
    try { dbSizeMb = Math.round(fs.statSync(db.name).size / 1e5) / 10; } catch { dbSizeMb = null; }
  }

  const yesterday = previousDate(warsawDateAndHour(now).date);
  const usage = getUsageForDate(db, yesterday);
  const installs = installDayStats(db, yesterday);
  const cutoff3d = new Date(nowMs - 3 * 24 * 3600 * 1000).toISOString();
  const onTap = onTapCounts(db, cutoff3d);

  return {
    lastScrapeHoursAgo,
    pubsScraped24h: count('SELECT COUNT(DISTINCT pub_id) AS c FROM tap_snapshots WHERE snapshot_at >= ?', [cutoff24]),
    beersTotal: count('SELECT COUNT(*) AS c FROM beers'),
    beersMatched: count('SELECT COUNT(*) AS c FROM beers WHERE untappd_id IS NOT NULL'),
    orphansPending: count(
      `SELECT COUNT(*) AS c FROM beers b
        WHERE b.untappd_id IS NULL
          AND NOT ${inactiveLegacyOrphanPredicate}
          AND NOT EXISTS (
            SELECT 1 FROM enrich_failures ef
            WHERE ef.beer_id = b.id AND ef.retired_at IS NOT NULL
          )`,
    ),
    orphansRelayQueue: count(
      `SELECT COUNT(*) AS c FROM beers b WHERE ${orphanNotOnTapPredicate}`,
    ),
    sealUnidentifiable: count(
      `SELECT COUNT(*) AS c FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ef.review_class = 'unidentifiable' AND b.untappd_id IS NULL`,
    ),
    // "Looked up since the verdict was written" — the only observable proof that
    // un-sealing actually put the row back in front of the cron.
    sealUnidentifiableReobserved: count(
      `SELECT COUNT(*) AS c FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ef.review_class = 'unidentifiable' AND b.untappd_id IS NULL
          AND ef.reviewed_at IS NOT NULL AND b.untappd_lookup_at > ef.reviewed_at`,
    ),
    // Deliberately NOT joined to beers: this is a debt counter about the ingest filter,
    // not about orphan reachability, so a row that later acquired a bid still counts.
    sealNotABeer: count(
      `SELECT COUNT(*) AS c FROM enrich_failures WHERE review_class = 'not_a_beer'`,
    ),
    sealNotABeer7d: count(
      `SELECT COUNT(*) AS c FROM enrich_failures
        WHERE review_class = 'not_a_beer' AND reviewed_at > ?`,
      [cutoff7d],
    ),
    // #421 audit — see the StatusMetrics comment for what each number can refute. The
    // retired_at exclusion mirrors listLockedRows: a retired row keeps its class for audit
    // but is held out of the pools by retired_at, so counting it here would overstate the
    // quota the lock saves and hide the retired-orphan debt sealRetiredFalsified reports.
    lockedRows: count(
      `SELECT COUNT(*) AS c FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ef.review_class IN ('matcher_bug','parser_bug')
          AND ef.issue_number IS NOT NULL AND ef.unlocked_at IS NULL
          AND ef.retired_at IS NULL
          AND b.untappd_id IS NULL
          AND NOT ${inactiveLegacyOrphanPredicate}`,
    ),
    // Beat 1 firing. Counts only rows still IN FLIGHT: beat 2 clears unlocked_at, so a row
    // that settles within the same week leaves this count and appears in the next one. The
    // two numbers partition the week's unlocks between "still being tested" and "fix
    // disproved" — a row that matched left the table entirely (clearEnrichFailure).
    unlocked7d: count(
      `SELECT COUNT(*) AS c FROM enrich_failures WHERE unlocked_at >= ?`,
      [cutoff7d],
    ),
    // Beat 2 firing. It cannot be counted directly — beat 2 nulls the very columns that
    // would prove it fired — so this reads the residue it deliberately leaves: issue_number
    // survives, so an untriaged row still naming an issue is one whose fix was tested and
    // did not cover it. Slight overcount by construction (the 0<->>0 clause can also clear
    // a verdict that carried an issue); accepted, because both readings mean the same
    // thing — a shipped fix did not settle this row.
    verdictsOutlived7d: count(
      `SELECT COUNT(*) AS c FROM enrich_failures
        WHERE review_class IS NULL AND issue_number IS NOT NULL AND last_at >= ?`,
      [cutoff7d],
    ),
    sealRetiredFalsified: count(
      `SELECT COUNT(*) AS c FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ef.retired_at IS NOT NULL AND b.untappd_id IS NULL`,
    ),
    unrescuedRows: count(
      'SELECT COUNT(*) AS c FROM enrich_failures WHERE unrescued_at IS NOT NULL',
    ),
    // Review finding #2 (2026-09-02): the ORIGINAL query keyed on `unlocked_at >= cutoff7d`,
    // but `unlocked_at` is exactly the column beat 2 nulls on the row's very next failure —
    // and a just-re-armed row (untappd_lookup_count = 0) sorts FIRST in both pool queries.
    // Unlock runs ~00:20 Warsaw, enrich-orphans every 3h, the digest reads at ~09:00: by then
    // the row has almost always already spent its retry and left the column, so the number
    // read ~0 whether the rule was honoured or silently skipped — it could not fail loud.
    // The fix keys on the same durable residue `verdictsOutlived7d` already reads (beat 2
    // clears review_class but LEAVES issue_number), restricted to rows nobody has since
    // given a negative marker. Since #697 the positive proof is separate, so this historical
    // metric is not a count of rows lacking adjudication; it is only "without unrescued".
    // `retired_at IS NULL` is defensive rather than load-bearing: retireEnrichFailure PRESERVES
    // review_class, and both pools hold retired rows out, so a retired row can never be re-queried
    // into the beat-2 state this counts. Kept anyway for the reason every sibling metric carries
    // the same clause — a retired row is settled, and debt it cannot owe should not be countable
    // if some future path does clear a retired row's verdict.
    unlockedUnadjudicated7d: count(
      `SELECT COUNT(*) AS c FROM enrich_failures
        WHERE review_class IS NULL AND issue_number IS NOT NULL
          AND last_at >= ? AND unrescued_at IS NULL AND retired_at IS NULL`,
      [cutoff7d],
    ),
    ratingsMissing: count('SELECT COUNT(*) AS c FROM beers WHERE untappd_id IS NOT NULL AND rating_global IS NULL'),
    ratingsChecked30d: count(
      'SELECT COUNT(*) AS c FROM beers WHERE untappd_id IS NOT NULL AND rating_checked_at >= ?',
      [cutoff30d],
    ),
    snapshots: count('SELECT COUNT(*) AS c FROM tap_snapshots'),
    taps: count('SELECT COUNT(*) AS c FROM taps'),
    dbSizeMb,
    usersTotal: count('SELECT COUNT(*) AS c FROM user_profiles'),
    usersLinked: count('SELECT COUNT(*) AS c FROM user_profiles WHERE untappd_username IS NOT NULL'),
    onTapDistinct: count(`${latestCte} SELECT COUNT(DISTINCT t.beer_ref) AS c FROM taps t WHERE t.snapshot_id IN (SELECT id FROM latest)`),
    onTapPubs: count(`${latestCte} SELECT COUNT(DISTINCT l.pub_id) AS c FROM latest l WHERE l.id IN (SELECT snapshot_id FROM taps)`),
    newOnTap24h: count(
      `SELECT COUNT(*) AS c FROM (
         SELECT DISTINCT t.beer_ref FROM taps t JOIN tap_snapshots s ON s.id = t.snapshot_id
         WHERE s.snapshot_at >= ?
           AND t.beer_ref NOT IN (
             SELECT t2.beer_ref FROM taps t2 JOIN tap_snapshots s2 ON s2.id = t2.snapshot_id
             WHERE s2.snapshot_at < ?
           )
       )`, [cutoff24, cutoff24]),
    enrichMatched24h: count('SELECT COUNT(*) AS c FROM beers WHERE untappd_id IS NOT NULL AND untappd_lookup_at >= ?', [cutoff24]),
    enrichFailures24h: count('SELECT COUNT(*) AS c FROM enrich_failures WHERE last_at >= ?', [cutoff24]),
    untappdSearchHealthy: canaryOk && !circuitOpen,
    extMatchRequests: usage.anonRequests + usage.authedRequests + usage.installRequests,
    extMatchAnon: usage.anonRequests,
    extMatchBeers: usage.beers,
    mcpMatchRequests: usage.mcpRequests,
    mcpMatchBeers: usage.mcpBeers,
    installsActive: installs.active,
    installMisses: installs.misses,
    installEnrichLinks: installs.enrichLinks,
    installRegistrations: installs.registrations,
    installRegistrationsRejected: installs.registrationsRejected,
    installsEnrichCapped: installs.enrichCapped,
    onTapBeers: onTap.beers,
    onTapOrphans: onTap.orphans,
    freshPubs: count(`${FRESH_CTE} SELECT COUNT(*) AS c FROM fresh`, [cutoff3d]),
    rowsLinked24h: countLinkedExits(db, cutoff24),
    rowsLinked7d: countLinkedExits(db, cutoff7d),
  };
}
