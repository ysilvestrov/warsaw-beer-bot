import 'dotenv/config';
import { promises as fs, realpathSync } from 'node:fs';
import { join } from 'node:path';
import cron from 'node-cron';
import pino from 'pino';
import { loadEnv, missingExpectedKeys } from './config/env';
import { openDb } from './storage/db';
import { migrate } from './storage/schema';
import { createHttp } from './sources/http';
import { createRotatingDispatcher } from './sources/proxy-rotator';
import { isBlockStatus, isBlockPage } from './sources/untappd/block';
import { createGeocoder } from './sources/geocoder';
import { createBot } from './bot';
import { cityGate } from './bot/commands/city-gate';
import { startCommand } from './bot/commands/start';
import { linkCommand } from './bot/commands/link';
import { importCommand } from './bot/commands/import';
import { newbeersCommand } from './bot/commands/newbeers';
import { buildNewbeersMessage } from './bot/commands/newbeers-build';
import { beersCommand } from './bot/commands/beers';
import { pubsCommand } from './bot/commands/pubs';
import { routeCommand } from './bot/commands/route';
import { filtersCommand } from './bot/commands/filters';
import { langCommand } from './bot/commands/lang';
import { cityCommand } from './bot/commands/city';
import { createFestCommand } from './bot/commands/fest';
import { extensionCommand } from './bot/commands/extension';
import { announceCommand } from './bot/commands/announce';
import { helpCommand } from './bot/commands/help';
import { statusCommand } from './bot/commands/status';
import { createApiApp, createApiServer } from './api';
import { registerCommandMenu } from './bot/register-command-menu';
import { createRefreshCommand } from './bot/commands/refresh';
import { refreshOntap } from './jobs/refresh-ontap';
import { refreshAllUntappd } from './jobs/refresh-untappd';
import { refreshFestMenu, runFestMenu, runFestPoll } from './jobs/fest-poll';
import { runFestAlerts } from './jobs/fest-alerts';
import { runFestBlindCheck } from './jobs/fest-blind';
import { festNotice, type FestNoticeKey } from './jobs/fest-notice';
import { runFestFriendFeed, runFestMcpKeepalive } from './jobs/fest-friend-feed';
import { runFestMcpVenues } from './jobs/fest-mcp-venues';
import { createFestMcp } from './sources/untappd/mcp-client';
import { parseMcpBeer } from './sources/untappd/mcp-beer';
import { resolveShortLink } from './sources/untappd/beer-link';
import { festPrintUrl } from './bot/commands/fest';
import { dedupeBreweryAliases } from './jobs/dedupe-brewery-aliases';
import { backfillNormalizedBrewery } from './jobs/backfill-normalized-brewery';
import { backfillCheckinAt } from './jobs/backfill-checkin-at';
import { cleanupPollutedOntap } from './jobs/cleanup-polluted-ontap';
import { enrichOrphans } from './jobs/enrich-orphans';
import { hydrateRatings } from './jobs/hydrate-ratings';
import { cleanupOldSnapshots } from './jobs/cleanup-old-snapshots';
import { dailyStatus, dailyStatusEnvDeps } from './jobs/daily-status';
import { deployedCommit } from './release/deployed-revision';
import { orphanTriage } from './jobs/orphan-triage';
import { orphanSeverity } from './jobs/orphan-severity';
import { unlockFixedOrphans } from './jobs/unlock-fixed-orphans';
import { hostUpstream } from './jobs/host-upstream';
import { createRebootCommand, currentRebootSince, rebootKeyboard } from './bot/commands/reboot';
import { createRebootAlertTick, snoozeRebootAlertNow } from './jobs/reboot-alert';
import { writeRebootRequest } from './jobs/reboot-request';
import { readHostPatch } from './jobs/host-patch';
import { announceRelease, ANNOUNCED_VERSION_KEY } from './jobs/announce-release';
import { createReportCommand } from './bot/commands/report';
import { createNotifier } from './bot/bug-report-media';
import { createJevSelector } from './infra/openrouter-decisions';
import { createOpenAiJudge } from './infra/bug-report-llm';
import { createBugReportWorker } from './jobs/bug-report-worker';
import { pruneBugReportMedia } from './jobs/bug-report-prune';
import { bugReportStore } from './storage/bug_reports';
import { getJobState } from './storage/job_state';
import { fetchPublishedVersion } from './sources/cws-version';
import { createTriageLlm } from './infra/triage-llm';
import { createTriageArchive } from './infra/triage-archive';
import { createGithubIssuesClient } from './infra/github-issues';
import { createPersistentCircuitBreaker } from './domain/untappd-circuit';
import { ALGOLIA_DEFAULTS, createAlgoliaSearch, extractAlgoliaKeys } from './sources/untappd/algolia';
import { buildSearchUrl } from './sources/untappd/search';
import type { SearchResult } from './sources/untappd/search';
import { createBraveResolver } from './sources/websearch/resolver';
import { runWebFallback } from './domain/web-fallback';
import { getBeer } from './storage/beers';
import { createShutdown } from './shutdown';
import { interruptActiveProgress } from './bot/active-progress';
import { createTranslator } from './i18n';
import { readReleaseIdentity } from './release/identity';

async function main(): Promise<void> {
  const env = loadEnv(process.env);
  const log = pino({ level: env.LOG_LEVEL });
  for (const { key, disables } of missingExpectedKeys(env)) {
    log.warn({ key }, `env ${key} unset — ${disables} disabled`);
  }
  // Read once, before anything else starts: WBB_RELEASE_REQUIRED=true and no valid release.json ⇒ the
  // throw ends startup with the reason. dist/index.js ⇒ the application root is one level up; realpath,
  // so a later switch of `current` cannot change what this process says it is (spec §10a).
  const identity = readReleaseIdentity({
    root: realpathSync(join(__dirname, '..')),
    required: env.WBB_RELEASE_REQUIRED,
  });
  if (identity.problem) log.warn({ problem: identity.problem }, 'release.json invalid — releaseSha null');
  // Once, for the same reason: during a deploy dist/REVISION is already the next commit's.
  const deployedSha = deployedCommit(identity.releaseSha, __dirname);
  log.info({ releaseSha: identity.releaseSha, deployedSha }, 'release identity');
  const db = openDb(env.DATABASE_PATH);
  migrate(db);
  backfillNormalizedBrewery(db, log);
  backfillCheckinAt(db, log);
  dedupeBreweryAliases(db, log);
  await cleanupPollutedOntap(db, log);
  cleanupOldSnapshots(db, log, env.SNAPSHOT_RETENTION_DAYS);

  const http = createHttp({ userAgent: env.NOMINATIM_USER_AGENT });

  const untappdBlock = (status: number, body: string | null) =>
    isBlockStatus(status) || (body !== null && isBlockPage(body));

  // Untappd search/lookup goes through the Webshare proxy (when configured) on a
  // dedicated, cookie-less client; shop scraping keeps the direct `http`.
  // Cookieless search/lookup client: rotate the WebShare exit IP on EVERY
  // request (HTTPS CONNECT tunnels pin one IP per tunnel, so a fresh agent per
  // request is the only way to actually rotate). See #222.
  const untappdSearchHttp = createHttp({
    userAgent: env.NOMINATIM_USER_AGENT,
    rotator: env.WEBSHARE_PROXY
      ? createRotatingDispatcher({
          proxyUrl: env.WEBSHARE_PROXY,
          mode: 'per-request',
          onRotate: (reason) => log.warn({ reason, client: 'untappd-search' }, 'untappd proxy rotate-on-block'),
        })
      : undefined,
    isBlock: untappdBlock,
    maxBlockRetries: env.UNTAPPD_BLOCK_RETRIES,
  });
  const algoliaSearch = createAlgoliaSearch({
    appId: env.UNTAPPD_ALGOLIA_APP_ID ?? ALGOLIA_DEFAULTS.appId,
    searchKey: env.UNTAPPD_ALGOLIA_SEARCH_KEY ?? ALGOLIA_DEFAULTS.searchKey,
    proxyUrl: env.WEBSHARE_PROXY,
    refreshKeys: async () => {
      // Pull fresh keys from the live search page via the cookie-less proxied client.
      const html = await untappdSearchHttp.get(buildSearchUrl('beer'));
      return extractAlgoliaKeys(html);
    },
  });
  // Web 0-candidate fallback (#139), Brave Search. Enabled only when the API key
  // is set; otherwise null → lookupWithFallback is a passthrough (zero behaviour
  // change). The resolver is built ONCE and hoisted out of the per-beer closure:
  // it owns the 1 req/s serialization gate, which a per-call instance would reset
  // on every invocation and thus never enforce.
  const braveResolver = env.BRAVE_API_KEY ? createBraveResolver({ key: env.BRAVE_API_KEY, log }) : null;
  const webFallback: ((beerId: number) => Promise<SearchResult | null>) | null = braveResolver
    ? (beerId: number) => {
        const beer = getBeer(db, beerId);
        if (!beer) return Promise.resolve(null);
        return runWebFallback(
          { db, resolver: braveResolver, hydrate: algoliaSearch, cap: env.WEB_SEARCH_DAILY_CAP, log },
          { beerId, brewery: beer.brewery, name: beer.name, abv: beer.abv ?? null, style: beer.style },
        );
      }
    : null;

  const geocoder = createGeocoder({ userAgent: env.NOMINATIM_USER_AGENT });

  const untappdHttp = env.UNTAPPD_SESSION_COOKIE
    ? createHttp({
        userAgent: env.NOMINATIM_USER_AGENT,
        cookie: env.UNTAPPD_SESSION_COOKIE,
        redirect: 'manual',
        // Cookie'd session: keep one exit IP (rapid country-hopping of a
        // logged-in session looks like account takeover) and only rotate when
        // actually blocked. See #222.
        rotator: env.WEBSHARE_PROXY
          ? createRotatingDispatcher({
              proxyUrl: env.WEBSHARE_PROXY,
              mode: 'on-block',
              onRotate: (reason) => log.warn({ reason, client: 'untappd-profile' }, 'untappd proxy rotate-on-block'),
            })
          : undefined,
        isBlock: untappdBlock,
        maxBlockRetries: env.UNTAPPD_BLOCK_RETRIES,
      })
    : null;
  if (!untappdHttp) {
    log.warn('untappd profile scraper disabled (UNTAPPD_SESSION_COOKIE not set)');
  }

  const bot = createBot({ db, env, log });

  const bugReportsAvailable = !!(env.OPENROUTER_API_KEY && env.OPENAI_API_KEY
    && env.GITHUB_TOKEN && env.BUG_REPORT_MEDIA_DIR);
  const worker = bugReportsAvailable
    ? createBugReportWorker({
        db, store: bugReportStore,
        github: createGithubIssuesClient({ token: env.GITHUB_TOKEN!, repo: env.GITHUB_REPO }),
        selector: createJevSelector({ apiKey: env.OPENROUTER_API_KEY!, model: env.BUG_REPORT_SELECT_MODEL }),
        judge: createOpenAiJudge({ apiKey: env.OPENAI_API_KEY!, model: env.BUG_REPORT_VERDICT_MODEL }),
        readFile: fs.readFile,
        notify: createNotifier({ telegram: bot.telegram, repo: env.GITHUB_REPO }),
        latestExtensionVersion: () => getJobState(db, ANNOUNCED_VERSION_KEY),
        now: () => new Date(), log,
      })
    : null;
  const downloadFile = async (fileId: string): Promise<Buffer> => {
    const link = await bot.telegram.getFileLink(fileId);
    // Bounded so a hung Telegram download cannot stall the submit handler; a timeout is
    // recorded as an unsaved file (bytes = 0), like any other download failure.
    const response = await fetch(link.toString(), { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Telegram file HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };

  const notifyAdmin = env.ADMIN_TELEGRAM_ID
    ? (msg: string) =>
        bot.telegram.sendMessage(env.ADMIN_TELEGRAM_ID!, msg).then(() => {})
    : undefined;

  // Orphan-triage clients. Either may be null (missing key) — the job then
  // records a "disabled" result once per day instead of crashing.
  const triageLlm = createTriageLlm(env);
  const triageArchive = createTriageArchive({ dir: env.TRIAGE_LOG_DIR ?? '' }, log);
  const triageGithub = env.GITHUB_TOKEN
    ? createGithubIssuesClient({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPO })
    : null;
  if (!triageLlm) log.warn('orphan-triage LLM disabled (missing provider API key)');
  if (!triageGithub) log.warn('orphan-triage GitHub disabled (GITHUB_TOKEN not set)');

  const adminAlert = (msg: string) => { notifyAdmin?.(msg)?.catch(() => {}); };
  // Fest breaker alerts stay quiet in a session and go to the morning status (fest-notice.ts).
  const festAdminAlert = (key: FestNoticeKey, msg: string) => { if (!festNotice(db, new Date(), key)) adminAlert(msg); };
  // Two independent Untappd breakers. The Algolia search path (enrich /
  // ontap refresh) and the HTML-scrape path (profile had-list + tap ratings)
  // fail for different reasons (see #298) and must not gate each other.
  // blockThreshold counts CONSECUTIVE blocks WITHIN each path; a healthy
  // success in that path resets its count.
  // The Algolia breaker keeps the legacy key 'untappd_circuit_open_until' so
  // stats.untappdSearchHealthy (which reads that key) stays correct and the
  // live open_until state survives deploys.
  const algoliaBreaker = createPersistentCircuitBreaker({
    db,
    key: 'untappd_circuit_open_until',
    cooldownMs: 6 * 60 * 60 * 1000,
    blockThreshold: env.UNTAPPD_BLOCK_THRESHOLD,
    onTrip: () => adminAlert('⚠️ Untappd Algolia: можливий бан IP (403/429 або captcha). Енрич призупинено на ~6 год.'),
    onRecover: () => adminAlert('✅ Untappd Algolia: доступ відновлено, енрич продовжено.'),
  });
  const profileHttpBreaker = createPersistentCircuitBreaker({
    db,
    key: 'untappd_profile_http_open_until',
    cooldownMs: 6 * 60 * 60 * 1000,
    blockThreshold: env.UNTAPPD_BLOCK_THRESHOLD,
    onTrip: () => adminAlert('⚠️ Untappd профіль-скрейп: 403/блок — скрейп профілів/рейтингів призупинено на ~6 год.'),
    onRecover: () => adminAlert('✅ Untappd профіль-скрейп: доступ відновлено.'),
  });

  // One Untappd MCP client for the bot and the fest crons: a second one on the same OAuth file would
  // race it over the refresh token's rotation. Off without FEST_MCP_URL.
  const festMcp = env.FEST_MCP_URL ? createFestMcp({ url: env.FEST_MCP_URL, oauthFile: env.FEST_MCP_OAUTH_FILE, log }) : null;
  const festDeps = untappdHttp ? {
    db, log, http: untappdHttp, notifyAdmin,
    breaker: createPersistentCircuitBreaker({
      db, key: 'fest_poll_open_until', cooldownMs: 30 * 60 * 1000, blockThreshold: 2,
      onTrip: () => festAdminAlert('server_block', 'Фест: Untappd блокує серверне око — пауза 30 хв'),
      onRecover: () => festAdminAlert('server_recover', 'Фест: серверне око знову бачить Untappd'),
    }),
  } : null;

  bot.use(
    cityGate,
    // #469 stage 3: the admin's reboot buttons (rb:<kind>:<since>); the composer checks the admin
    // first. cityGate above matches /commands only, so callbacks pass through it.
    createRebootCommand({
      now: () => new Date(),
      currentSince: (now) => currentRebootSince(readHostPatch(now)),
      request: (kind, now) => writeRebootRequest(kind, now),
      snooze: (since, now) => snoozeRebootAlertNow(db, since, now),
      log,
    }),
    createReportCommand({ available: bugReportsAvailable, mediaDir: env.BUG_REPORT_MEDIA_DIR ?? null,
      now: () => new Date(), triggerWorker: () => { void worker?.runOnce().catch((e) => log.error({ err: e }, 'bug-report worker')); },
      downloadFile }),
    startCommand,
    linkCommand,
    importCommand,
    newbeersCommand,
    beersCommand,
    pubsCommand,
    routeCommand,
    filtersCommand,
    langCommand,
    cityCommand,
    extensionCommand,
    announceCommand,
    statusCommand,
    helpCommand,
    createFestCommand({
      downloadFile,
      printStationUrl: festPrintUrl(env.FEST_PRINT_BASE_URL),
      refreshMenu: festDeps ? (fest, now) => refreshFestMenu(festDeps, fest, now) : undefined,
      resolveShortLink: (url) => resolveShortLink(url, fetch),
      lookupBeer: festMcp ? async (bid) => parseMcpBeer(await festMcp.call('get_beer', { beerId: bid })) : undefined,
    }),
    createRefreshCommand(
      async (notify, opts) => {
        await refreshOntap({
          db, log, http, geocoder, onProgress: notify,
          lookupEnabled: env.UNTAPPD_LOOKUP_ENABLED,
          pubSlugs: opts.pubSlugs,
          cities: opts.cities,
          breaker: algoliaBreaker,
          search: algoliaSearch,
        });
        if (untappdHttp) {
          await refreshAllUntappd({
            db, log, http: untappdHttp, onProgress: notify, notifyAdmin,
            breaker: profileHttpBreaker,
            telegramIds: opts.telegramIds,
          });
        }
      },
      buildNewbeersMessage,
    ),
  );

  // #379/#564: guards the announce-release cron below against overlapping runs — see
  // the comment on that cron for why a run can outlast the hourly tick.
  let announceInFlight = false;

  // #469 stage 3: one alert per pending reboot; the tick carries its own in-flight guard.
  const rebootAlertTick = createRebootAlertTick({
    db, log,
    send: (text, since) => bot.telegram.sendMessage(env.ADMIN_TELEGRAM_ID!, text, rebootKeyboard(since)).then(() => {}),
  });

  const cronJobs = [
    cron.schedule('0 */12 * * *', () => {
      refreshOntap({
        db, log, http, geocoder,
        lookupEnabled: env.UNTAPPD_LOOKUP_ENABLED,
        breaker: algoliaBreaker,
        search: algoliaSearch,
      }).catch((e) => log.error({ err: e }, 'ontap cron'));
    }),
    // enrich-orphans runs every 3h at xx:30 (offset to avoid the busy
    // on-the-hour slot used by refreshOntap and refreshAllUntappd).
    // 8 runs/day × LIMIT 20 = 160 lookups/day. LIMIT 20 is now a SHARED budget
    // across the on-tap and relay candidate pools (#368; see spec.md § "Два
    // пули кандидатів, один бюджет") — on-tap drains first, relay only fills
    // otherwise-idle slots. Catalog holds 1427 orphans as of 2026-08-08; the
    // old "287-orphan backlog / ~1.8 days" estimate below was for on-tap alone
    // and is stale now that relay adds a much larger, heterogeneous queue —
    // see the spec section for the current breakdown and drain checkpoint.
    // Burst signature unchanged (20 calls × 500ms = ~10s).
    // Bumped from '0 6,18 * * *' (12h) in PR-D-throughput-bump 2026-05-29.
    cron.schedule('30 */3 * * *', () => {
      enrichOrphans({
        db, log, search: algoliaSearch, webFallback,
        lookupEnabled: env.UNTAPPD_LOOKUP_ENABLED,
        breaker: algoliaBreaker,
        notifyAdmin,
      }).catch((e) => log.error({ err: e }, 'enrich-orphans cron'));
    }),
    // #616: hydrate-ratings — звірка рейтингів злінкованого пива через Algolia getObjects (≤1000 bid
    // одним запитом). Слот колишньої HTML-джоби рейтингів кранів: xx:30 на годинах 1/4/7/10/13/16/19/22,
    // зсув на 1 год від enrich-orphans, тож два Algolia-клієнти не б'ють одночасно. Гейт — Algolia-breaker.
    cron.schedule('30 1,4,7,10,13,16,19,22 * * *', () => {
      hydrateRatings({
        db, log,
        hydrateByBid: (bids) => algoliaSearch.hydrateByBid(bids),
        lookupEnabled: env.UNTAPPD_LOOKUP_ENABLED,
        breaker: algoliaBreaker,
      }).catch((e) => log.error({ err: e }, 'hydrate-ratings cron'));
    }),
    // cleanup-old-snapshots: daily at 05:00 Warsaw, a quiet slot away from the
    // on-the-hour scraper runs (00:00/12:00 ontap, 03:00 untappd). Bounds DB
    // growth; each pub always keeps its latest snapshot. Synchronous → try/catch.
    cron.schedule('0 5 * * *', () => {
      try {
        cleanupOldSnapshots(db, log, env.SNAPSHOT_RETENTION_DAYS);
      } catch (e) {
        log.error({ err: e }, 'cleanup-old-snapshots cron');
      }
    }),
    // daily-status: admin health digest, ~09:00 Warsaw. We run a plain UTC tick
    // every 15 min instead of a node-cron timezone schedule — node-cron's
    // timezone tick proved flaky (silently skipped 2026-06-21) while UTC ticks
    // are reliable. dailyStatus itself checks the Warsaw [09:00,12:00) window and
    // an idempotency date in job_state, so it sends exactly once per Warsaw day
    // and catches up if the bot was down at 09:00. Self-noops when
    // ADMIN_TELEGRAM_ID is unset.
    cron.schedule('*/15 * * * *', () => {
      dailyStatus({ db, log, notifyAdmin, ...dailyStatusEnvDeps(env, deployedSha) })
        .catch((e) => log.error({ err: e }, 'daily-status cron'));
    }),
    // orphan-triage: daily LLM triage of enrich_failures, Warsaw [06:00,09:00)
    // window + job_state idempotency inside the job. Same UTC-tick pattern as
    // daily-status.
    cron.schedule('*/15 * * * *', () => {
      orphanTriage({
        db, log, llm: triageLlm, github: triageGithub, archive: triageArchive,
        search: algoliaSearch, probeLimit: env.TRIAGE_PROBE_LIMIT,
      }).catch((e) => log.error({ err: e }, 'orphan-triage cron'));
    }),
    // #421: every tick unlocks rows with a current positive replay (database only), so a proved row
    // waits an hour at most. The report of rows withheld after their issue closed runs once per
    // Warsaw day via job_state inside the job; a GitHub failure leaves the day open for the next tick.
    cron.schedule('20 * * * *', () => {
      unlockFixedOrphans({ db, log, github: triageGithub })
        .catch((e) => log.error({ err: e }, 'unlock-fixed-orphans cron'));
    }),
    // orphan-severity: Severity-3/4 of every open orphan issue by its live beer, once per Warsaw day
    // after triage closed its day; the owner's labels stay. A failure leaves the day open. Five minutes
    // after each triage tick, so the 08:50 one is done before the 09:00 report.
    cron.schedule('5,20,35,50 * * * *', () => {
      orphanSeverity({ db, log, github: triageGithub, owner: env.GITHUB_REPO.split('/')[0] })
        .catch((e) => log.error({ err: e }, 'orphan-severity cron'));
    }),
    // #469 stage 2: upstream facts for the host-patch rules (Node 24 security releases and EOL,
    // litestream releases). Hourly UTC tick; each source refreshes once per ~20 h and a failed
    // fetch retries on the next tick. The morning report only reads job_state.
    cron.schedule('50 * * * *', () => {
      hostUpstream({ db, log }).catch((e) => log.error({ err: e }, 'host-upstream cron'));
    }),
    // #469 stage 3: tell the admin a reboot is pending (and again after a snooze). Hourly;
    // the collector also runs hourly, so the alert lags the flag by at most ~2 h.
    ...(env.ADMIN_TELEGRAM_ID ? [cron.schedule('10 * * * *', rebootAlertTick)] : []),
    // announce-release (#379): tell token holders when a new extension version is
    // actually live. Hourly UTC tick; the job checks the Warsaw [09:00,22:00) send
    // window and its own job_state version marker, so it sends once per version
    // transition and never at night — with a deliberate at-least-once bias, not
    // exactly-once: a rollback followed by a republish legitimately re-announces, and a
    // process death mid-loop can re-send to recipients already delivered in that run.
    // Same UTC-tick pattern as daily-status — node-cron's timezone pin is unreliable on
    // this host. The signal is Chrome's own update endpoint, not `npm run
    // release:store`, which only submits for review.
    cron.schedule('40 * * * *', () => {
      // A run can outlast the hourly tick: Telegraf caps each API call at 500s, so four
      // recipients timing out twice is ~70 minutes. Without this guard the next tick
      // would start a second run, read the still-unadvanced marker, and announce the
      // same version to the same people again.
      if (announceInFlight) {
        log.warn('announce-release: previous run still in flight, skipping this tick');
        return;
      }
      announceInFlight = true;
      announceRelease({
        db,
        log,
        fetchVersion: () => fetchPublishedVersion(),
        send: (telegramId, html) =>
          bot.telegram.sendMessage(telegramId, html, { parse_mode: 'HTML' }).then(() => {}),
        notifyAdmin: adminAlert,
      })
        .catch((e) => log.error({ err: e }, 'announce-release cron'))
        .finally(() => { announceInFlight = false; });
    }),
  ];

  if (worker) {
    cronJobs.push(cron.schedule('*/15 * * * *', () => {
      worker.runOnce().catch((e) => log.error({ err: e }, 'bug-report worker cron'));
    }));
    cronJobs.push(cron.schedule('0 3 * * *', () => {
      pruneBugReportMedia({ db, now: new Date(), unlink: fs.unlink })
        .catch((e) => log.error({ err: e }, 'bug-report media prune cron'));
    }));
  }

  if (untappdHttp) {
    cronJobs.push(cron.schedule('0 3 * * *', () => {
      refreshAllUntappd({
        db, log, http: untappdHttp, notifyAdmin,
        breaker: profileHttpBreaker,
      }).catch((e) => log.error({ err: e }, 'untappd cron'));
    }));
  }

  // WFP festival mode (spec 2026-09-29-wfp-team-assistant-design.md §4.4, §4.6): the server eye
  // (page 1 of the festival feed every 10 min in a polling window) and the menu reader. They share
  // the cookie'd client with refreshAllUntappd but have their own breaker key, a lower threshold and
  // a short cooldown, so a festival block never silences the nightly job and vice versa. The cron
  // ticks every minute; each job decides whether its own tick is due and is a no-op outside a fest.
  if (festDeps) {
    let festInFlight = false;
    cronJobs.push(cron.schedule('* * * * *', () => {
      if (festInFlight) return;
      festInFlight = true;
      const now = new Date();
      runFestPoll(festDeps, now)
        .then(() => runFestMenu(festDeps, now))
        .catch((e) => log.error({ err: e }, 'fest cron'))
        .finally(() => { festInFlight = false; });
    }));
  }

  // Festival group alerts (spec §6.5). Registered without the cookie'd client on purpose: the laptop
  // eye may be the only source of venue check-ins. No-op outside a fest's polling windows.
  let festAlertsInFlight = false;
  cronJobs.push(cron.schedule('* * * * *', () => {
    if (festAlertsInFlight) return;
    festAlertsInFlight = true;
    runFestAlerts({
      db, log,
      send: (chatId, html) => bot.telegram.sendMessage(chatId, html, { parse_mode: 'HTML' }).then(() => {}),
    }, new Date())
      .catch((e) => log.error({ err: e }, 'fest alerts cron'))
      // The one fest alert that reaches the admin mid-session: no eye covers the main venue.
      .then(() => runFestBlindCheck({ db, log, notifyAdmin }, new Date()))
      .catch((e) => log.error({ err: e }, 'fest blind check'))
      .finally(() => { festAlertsInFlight = false; });
  }));

  // Festival MCP eyes (spec §4.5): team check-ins through the owner's Untappd token, every 5 min in
  // a polling window; the three venue feeds (spec 2026-10-02-wfp-mcp-venue-eye-design.md); and a
  // daily keepalive that keeps the refresh token in use outside the fest.
  // Independent of the cookie'd client; off without FEST_MCP_URL.
  if (festMcp) {
    const mcpDeps = {
      db, log, notifyAdmin,
      mcp: festMcp,
      breaker: createPersistentCircuitBreaker({
        db, key: 'fest_mcp_open_until', cooldownMs: 30 * 60 * 1000, blockThreshold: 2,
        onTrip: () => festAdminAlert('mcp_down', 'Фест: Untappd MCP не відповідає — пауза 30 хв'),
        onRecover: () => festAdminAlert('mcp_recover', 'Фест: Untappd MCP знову відповідає'),
      }),
    };
    let mcpInFlight = false;
    cronJobs.push(cron.schedule('* * * * *', () => {
      if (mcpInFlight) return;
      mcpInFlight = true;
      const now = new Date();
      runFestFriendFeed(mcpDeps, now)
        .then(() => runFestMcpVenues(mcpDeps, now))
        .then(() => runFestMcpKeepalive(mcpDeps, now))
        .catch((e) => log.error({ err: e }, 'fest mcp cron'))
        .finally(() => { mcpInFlight = false; });
    }));
  }

  await registerCommandMenu(bot, log);

  bot.launch();
  log.info('bot launched');

  // Startup catch-up: if the bot was down/redeploying at 06:00 Warsaw but is up
  // within the triage window, run today's triage now instead of waiting for the
  // next 15-min tick. Idempotent via job_state, so a normal start is a no-op once
  // the day's triage already ran.
  orphanTriage({
    db, log, llm: triageLlm, github: triageGithub, archive: triageArchive,
    search: algoliaSearch, probeLimit: env.TRIAGE_PROBE_LIMIT,
  }).catch((e) => log.error({ err: e }, 'orphan-triage startup'));

  // Startup catch-up: if the bot was down/redeploying at 09:00 Warsaw but is up
  // within the morning window, emit today's digest now instead of waiting for the
  // next 15-min tick. Idempotent via job_state, so a normal start is a no-op once
  // the day's digest already went out.
  // #469: the upstream facts first, so a first deploy inside the morning window does not send
  // a digest that says "ще не завантажено" for every upstream line. A failed fetch still lets
  // the digest go out (finally), reading whatever job_state holds.
  // Then the severity update, whose result the digest prints: a start after 09:00 has missed its 08:50 tick.
  hostUpstream({ db, log })
    .catch((e) => log.error({ err: e }, 'host-upstream startup'))
    .then(() => orphanSeverity({ db, log, github: triageGithub, owner: env.GITHUB_REPO.split('/')[0] }))
    .catch((e) => log.error({ err: e }, 'orphan-severity startup'))
    .finally(() => dailyStatus({ db, log, notifyAdmin, ...dailyStatusEnvDeps(env, deployedSha) })
      .catch((e) => log.error({ err: e }, 'daily-status startup')));

  const apiApp = createApiApp({
    db, env, log, webFallback,
    releaseSha: identity.releaseSha,
    // #384: lets /enrich/result resolve a shop-published bid the local catalog misses.
    hydrateByBid: (bids) => algoliaSearch.hydrateByBid(bids),
    // #923: the install registration cap alert.
    notifyAdmin,
  });
  const apiServer = createApiServer(apiApp, env, log);

  // Without an explicit exit, node-cron schedules and the SQLite handle keep
  // the event loop alive — systemd then SIGKILLs us at TimeoutStopSec (90s
  // default), which risks a non-clean SQLite WAL flush.
  const shutdown = createShutdown({
    bot,
    cronJobs,
    db,
    httpServer: apiServer,
    log,
    interruptActiveProgress: () => interruptActiveProgress(bot.telegram, createTranslator),
  });
  const onSignal = (signal: string) => {
    shutdown(signal).finally(() => process.exit(0));
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
