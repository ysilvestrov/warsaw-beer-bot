import type { DB } from '../storage/db';
import { clearUnrescued, markRescued, markUnrescued } from '../storage/enrich_failures';
import type { Verdict, VerdictFile } from './adjudicate-issue-rows';
import { tallyVerdicts, formatVerdictTally } from './adjudicate-issue-rows';

const VERDICTS = ['unrescued', 'rescued', 'inconclusive', 'already_marked'] as const;

// #576: файл приходить з диска, тобто з-поза межі типів. Розбираємо суворо: краще
// відмовитись цілком, ніж застосувати половину чогось незрозумілого.
export function parseVerdictFile(raw: unknown): VerdictFile {
  const f = raw as VerdictFile;
  if (!f || typeof f !== 'object') throw new Error('verdict file: not an object');
  if (!Number.isInteger(f.issue)) throw new Error('verdict file: `issue` must be an integer');
  if (typeof f.probed_at !== 'string' || !Number.isFinite(Date.parse(f.probed_at))) {
    throw new Error('verdict file: `probed_at` must be a valid timestamp');
  }
  if (!Array.isArray(f.verdicts)) throw new Error('verdict file: `verdicts` must be an array');
  // Optional, so files without it (the runner's, older releases') parse as before. When present
  // it is either a commit or an explicit "unknown"; anything else is a file we do not understand.
  if (Object.hasOwn(f, 'code_revision') && f.code_revision !== null
    && (typeof f.code_revision !== 'string' || !/^[0-9a-f]{40}$/.test(f.code_revision))) {
    throw new Error('verdict file: `code_revision` must be a 40-hex commit or null');
  }
  const seen = new Set<number>();
  for (const v of f.verdicts) {
    if (!Number.isInteger(v?.beer_id)) throw new Error('verdict file: verdict without an integer `beer_id`');
    if (seen.has(v.beer_id)) throw new Error(`verdict file: duplicate beer_id ${v.beer_id}`);
    seen.add(v.beer_id);
    if (typeof v.brewery !== 'string' || typeof v.name !== 'string') {
      throw new Error(`verdict file: verdict ${v.beer_id} is missing the probed brewery/name`);
    }
    if (!VERDICTS.includes(v.verdict)) {
      throw new Error(`verdict file: verdict ${v.beer_id} has unknown verdict '${v.verdict}'`);
    }
    // Без цих двох полів застосування не може побачити ре-арм, тож файл без них — не
    // недостатній, а небезпечний: він виглядає застосовним і мовчки скасовує ре-арм.
    if (!Number.isInteger(v.lookup_count)) {
      throw new Error(`verdict file: verdict ${v.beer_id} is missing the probed lookup_count`);
    }
    if (v.lookup_at !== null && typeof v.lookup_at !== 'string') {
      throw new Error(`verdict file: verdict ${v.beer_id} has a non-string lookup_at`);
    }
    if (!Number.isInteger(v.rearm_count)) {
      throw new Error(`verdict file: verdict ${v.beer_id} is missing the probed rearm_count`);
    }
    // #1087: the marker the probe saw. Optional (older files lack it, and their probe saw none on
    // the rows it probed), but when present it is exactly a timestamp or null and an integer or null.
    if (Object.hasOwn(v, 'unrescued_at') && v.unrescued_at !== null
      && (typeof v.unrescued_at !== 'string' || !Number.isFinite(Date.parse(v.unrescued_at)))) {
      throw new Error(`verdict file: verdict ${v.beer_id} has a malformed unrescued_at`);
    }
    if (Object.hasOwn(v, 'unrescued_issue') && v.unrescued_issue !== null && !Number.isInteger(v.unrescued_issue)) {
      throw new Error(`verdict file: verdict ${v.beer_id} has a malformed unrescued_issue`);
    }
    if (v.verdict === 'rescued') {
      if (!Number.isSafeInteger(v.bid) || v.bid <= 0) {
        throw new Error(`verdict file: rescued ${v.beer_id} needs a positive bid`);
      }
      if (!Object.hasOwn(v, 'abv') || (v.abv !== null && (typeof v.abv !== 'number' || !Number.isFinite(v.abv)))) {
        throw new Error(`verdict file: rescued ${v.beer_id} needs a valid abv snapshot`);
      }
      if (!Number.isSafeInteger(v.real_failure_count) || v.real_failure_count < 0) {
        throw new Error(`verdict file: rescued ${v.beer_id} needs a nonnegative real_failure_count`);
      }
    }
  }
  return f;
}

export type SkipReason =
  | 'not_orphan' | 'issue_moved' | 'retired' | 'input_changed' | 'missing' | 'lookup_moved';

export interface ApplyReport {
  marked: number;
  alreadyMarked: number;
  rescuedMarked: number;
  rescuedAlreadyMarked: number;
  skipped: { beer_id: number; reason: SkipReason }[];
}

// #576: між пробою і застосуванням рядок міг зматчитись, перетріажитись, бути ретайреним,
// або йому могли переписати brewery/name. Записати вердикт наосліп означало б поставити
// `unrescued_issue`, який не дорівнює `issue_number` — рівно та поломка, яку виправляли як
// Critical у #575. Тому кожен вердикт звіряється з поточним рядком, а що зрушило —
// називається у звіті, а не ковтається.
export function applyVerdicts(db: DB, file: VerdictFile, atIso: string): ApplyReport {
  const report: ApplyReport = { marked: 0, alreadyMarked: 0, rescuedMarked: 0, rescuedAlreadyMarked: 0, skipped: [] };
  const read = db.prepare(
    `SELECT b.brewery, b.name, b.abv, b.untappd_id, b.untappd_lookup_at, b.untappd_lookup_count,
            b.rearm_count, ef.issue_number, ef.retired_at, ef.unrescued_at, ef.unrescued_issue, ef.real_failure_count,
            ef.rescued_probed_at
       FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
      WHERE ef.beer_id = ?`,
  );

  const run = db.transaction((verdicts: Verdict[]) => {
    for (const v of verdicts) {
      if (v.verdict !== 'unrescued' && v.verdict !== 'rescued') continue;
      const row = read.get(v.beer_id) as {
        brewery: string; name: string; abv: number | null; untappd_id: number | null;
        untappd_lookup_at: string | null; untappd_lookup_count: number; rearm_count: number;
        issue_number: number | null; retired_at: string | null; unrescued_at: string | null;
        unrescued_issue: number | null; real_failure_count: number; rescued_probed_at: string | null;
      } | undefined;
      const skip = (reason: SkipReason) => report.skipped.push({ beer_id: v.beer_id, reason });
      if (!row) { skip('missing'); continue; }
      if (row.untappd_id !== null) { skip('not_orphan'); continue; }
      if (row.retired_at !== null) { skip('retired'); continue; }
      if (row.issue_number !== file.issue) { skip('issue_moved'); continue; }
      if (row.brewery !== v.brewery || row.name !== v.name) { skip('input_changed'); continue; }
      if (v.verdict === 'rescued' && row.abv !== v.abv) { skip('input_changed'); continue; }
      if (v.verdict === 'rescued' && row.real_failure_count !== v.real_failure_count) {
        skip('lookup_moved'); continue;
      }
      // #576: рядок здобув нове свідчення відтоді, як ми його пробували — його або явно
      // ре-армили (обидва поля обнулено), або крон устиг зробити свій лукап (лічильник
      // зріс). Обидва випадки означають одне: наша проба більше не найсвіжіше, що про
      // цей рядок відомо, і писати за нею термінальний маркер не можна. Пропускаємо —
      // оператор перепробує. Вікно свіжості файлу цього не ловить: воно судить прогін
      // цілком, а зрушити може окремий рядок усередині свіжого файлу.
      // `rearm_count` тут не надлишковий: ре-арм по рядку, який УЖЕ мав нулі в лукап-полях,
      // не змінює в них нічого, тож без лічильника він невидимий — а це саме той рядок, над
      // яким оператор зараз працює. Лічильник ловить факт, лукап-поля ловлять роботу крона.
      if (row.untappd_lookup_count !== v.lookup_count
        || row.untappd_lookup_at !== v.lookup_at
        || row.rearm_count !== v.rearm_count) {
        skip('lookup_moved'); continue;
      }
      // #1087: the marker may be replaced only if it is the one the probe saw. Any other — set,
      // refreshed or cleared since — is a newer measurement, and this verdict is no longer the
      // freshest thing known about the row. An absent field is a probe that saw none.
      if (row.unrescued_at !== (v.unrescued_at ?? null) || row.unrescued_issue !== (v.unrescued_issue ?? null)) {
        skip('lookup_moved'); continue;
      }
      // #1087 (cross-review of the PR): a positive verdict clears the marker back to what an older
      // negative probe saw — none — so the check above alone would let that older file apply again
      // and cancel the newer proof. So a verdict never applies over a positive proof whose probe is
      // newer: a negative needs a strictly newer probe (a tie is not newer), and a positive may not
      // move the proof's probe time back (AI review of PR #1090, №1), or a negative probed between
      // the two would pass this check. A positive of the same probe goes on to markRescued, which
      // reports the identical proof as already marked.
      if (row.rescued_probed_at !== null) {
        const proofProbe = Date.parse(row.rescued_probed_at);
        const thisProbe = Date.parse(file.probed_at);
        if (v.verdict === 'unrescued' ? thisProbe <= proofProbe : thisProbe < proofProbe) {
          skip('lookup_moved'); continue;
        }
      }
      if (v.verdict === 'rescued') {
        // The marker the probe saw is older than this proof: clear it in the same transaction,
        // or markRescued (and hasCurrentRescueProof) would refuse the proof.
        if (row.unrescued_at !== null || row.unrescued_issue !== null) clearUnrescued(db, v.beer_id);
        const marked = markRescued(db, {
          beerId: v.beer_id, issueNumber: file.issue, bid: v.bid,
          brewery: v.brewery, name: v.name, abv: v.abv,
          lookupCount: v.lookup_count, lookupAt: v.lookup_at, rearmCount: v.rearm_count,
          realFailureCount: v.real_failure_count,
          probedAt: file.probed_at, appliedAt: atIso,
        });
        if (marked) report.rescuedMarked += 1;
        else report.rescuedAlreadyMarked += 1;
      } else {
        // Every applied negative verdict moves the marker (its own issue's gets this time), so a
        // verdict whose probe saw the marker before it fails the check above (spec review #1).
        const own = row.unrescued_at !== null && row.unrescued_issue === file.issue;
        markUnrescued(db, v.beer_id, file.issue, atIso);
        if (own) report.alreadyMarked += 1;
        else report.marked += 1;
      }
    }
  });
  run(file.verdicts);
  return report;
}

// #576 I3: a defensible number, not a precise one — the design's own mitigation for staleness
// was "`--apply` is done in the same session, alongside", which is convention, not code. Four
// hours covers a same-session apply with a break for a coffee or an interruption, while still
// catching "I found this file from three days ago and scrolled up to the wrong `apply with:`
// line".
//
// Це вікно судить ПРОГІН цілком і тому не замінює `lookup_moved`: окремий рядок може зрушити
// всередині цілком свіжого файлу. Так само `lookup_moved` не замінює вікна: воно ловить те,
// чого не видно в жодному полі рядка — що світ навколо прогону встиг змінитись. Дві різні
// перевірки, і жодна з них не є слабшою версією іншої.
export const STALE_VERDICT_FILE_MS = 4 * 60 * 60 * 1000;

export function verdictFileAgeMs(file: VerdictFile, nowIso: string): number {
  return new Date(nowIso).getTime() - Date.parse(file.probed_at);
}

export function isVerdictFileStale(file: VerdictFile, nowIso: string): boolean {
  const age = verdictFileAgeMs(file, nowIso);
  return !Number.isFinite(age) || age < 0 || age > STALE_VERDICT_FILE_MS;
}

// Why `adjudicate --apply` must not apply this file at all, or null. `force` waives the age only: a
// positive verdict lifts the row's lock within the hour, so it must come from the code that is
// deployed now, as the data-agent's `apply` already demands; two unknown revisions are not the same.
export function refuseVerdictFile(
  file: VerdictFile,
  opts: { nowIso: string; force: boolean; revision: string | null },
): string | null {
  if (verdictFileAgeMs(file, opts.nowIso) < 0) return 'refusing: verdict file probe time is in the future';
  if (file.verdicts.some((v) => v.verdict === 'rescued')
    && (opts.revision === null || file.code_revision !== opts.revision)) {
    return `refusing: this file has rescued verdicts probed by ${file.code_revision ?? 'an unknown revision'}, `
      + `and the code here is ${opts.revision ?? 'not a known deployed revision'}. Probe and apply from the `
      + 'deployed tree (/opt/warsaw-beer-bot); --force does not waive this.';
  }
  if (isVerdictFileStale(file, opts.nowIso) && !opts.force) {
    return 'refusing: this verdict file is older than the staleness window — a row it names may '
      + 'have moved since (re-armed, re-triaged, retired). Re-probe the issue, or pass '
      + '--force to apply it anyway.';
  }
  return null;
}

// Short, human-readable age for the pre-apply print and the refusal message. Deliberately coarse
// (one decimal on hours) — an operator deciding whether to trust a file does not need seconds.
export function formatAge(ms: number): string {
  const hours = ms / (60 * 60 * 1000);
  if (hours < 1) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(hours * 10) / 10}h`;
}

// #576 I3: printed before any write, so the operator sees exactly what they are about to apply
// (which file, from which run, how many verdicts of each kind) instead of a bare "marked N,
// already marked M" after the fact.
export function summarizeVerdictFile(file: VerdictFile, nowIso: string): string {
  const age = verdictFileAgeMs(file, nowIso);
  const tally = formatVerdictTally(tallyVerdicts(file.verdicts));
  return `issue ${file.issue}, probed_at ${file.probed_at} (${formatAge(age)} ago), `
    + `${file.verdicts.length} verdicts: ${tally}`;
}
