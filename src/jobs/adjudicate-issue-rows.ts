import type pino from 'pino';
import type { DB } from '../storage/db';
import type { LookupOutcome } from '../domain/untappd-lookup';
import { noopBreaker, type CircuitBreaker } from '../domain/untappd-circuit';

interface VerdictBase {
  beer_id: number; brewery: string; name: string;
  // #576: стан лукап-бухгалтерії НА МОМЕНТ ПРОБИ. `rearmLookup` не чіпає жодного з полів,
  // які звіряє `applyVerdicts` (brewery/name/issue_number/retired_at/untappd_id) — тобто
  // ре-арм, що стався між пробою і застосуванням, був невидимий, і застарілий вердикт тихо
  // скасовував його. Ці два поля — єдиний слід, який ре-арм лишає: він обнуляє обидва.
  lookup_count: number;
  lookup_at: string | null;
  // #576 (рев'ю PR #580): двох полів вище мало. Рядок, щойно ре-армлений і ще не
  // перепробуваний, має нулі в обох — і наступний ре-арм не змінює в них нічого. Монотонний
  // лічильник ловить сам факт ре-арму, а не його побічний ефект.
  rearm_count: number;
  // #1087: маркер `unrescued`, який бачила проба. `apply` замінює маркер лише тоді, коли поточний
  // дорівнює цьому: інакше негативний вимір, записаний між пробою й застосуванням, переписав би
  // старіший вердикт. Необов'язкові, бо файли старіших релізів їх не мають; та проба позначених
  // рядків не пробувала, тож відсутнє поле означає `null`.
  unrescued_at?: string | null;
  unrescued_issue?: number | null;
}

export type Verdict =
  | (VerdictBase & { verdict: 'rescued'; bid: number; abv: number | null; real_failure_count: number })
  | (VerdictBase & { verdict: 'unrescued' | 'inconclusive' | 'already_marked' });

export interface VerdictFile {
  issue: number;
  probed_at: string;
  verdicts: Verdict[];
  /**
   * The commit (40 hex) of the code that probed this file; null when that code did not know its
   * own revision (the manual probe outside a deployed tree). Absent in files of older releases.
   * The data-agent's `apply` and, for rescued verdicts, `adjudicate --apply` refuse a file whose revision is not the one it runs now: a verdict
   * measured by one matcher must not be applied after another one was deployed.
   */
  code_revision?: string | null;
}

// #576: проба або ціла, або її немає. Часткового результату не буває — тому ніякого
// `{status:'ok', partial:true}`.
type ProbeFailure =
  | { status: 'circuit_open' }
  | { status: 'canary_failed'; at: 'before' | 'after' };

export type ProbeOutcome = { status: 'ok'; file: VerdictFile } | ProbeFailure;

// #576 minor finding: the runner printed each row and then a bare file path — a zero-row
// result, a bad `--limit`, and a typo'd `--issue` all render as the same silence. Shared by both
// the probe summary line and the `--apply` pre-flight print (I3), so the two never drift.
export function tallyVerdicts(verdicts: Verdict[]): Record<Verdict['verdict'], number> {
  const t: Record<Verdict['verdict'], number> = {
    rescued: 0, unrescued: 0, inconclusive: 0, already_marked: 0,
  };
  for (const v of verdicts) t[v.verdict] += 1;
  return t;
}

export function formatVerdictTally(t: Record<Verdict['verdict'], number>): string {
  return `${t.rescued} rescued / ${t.unrescued} unrescued / ${t.inconclusive} inconclusive / ${t.already_marked} already marked`;
}

export function summarizeProbe(file: VerdictFile): string {
  return `probed ${file.verdicts.length} rows for issue ${file.issue}: ${formatVerdictTally(tallyVerdicts(file.verdicts))}`;
}

// #558: адюдикація рядків одного фіксу. Політика вже вимагає реплею перед фіксом —
// різниця лише в тому, що досі його результат жив у чаті й помирав із сесією.
//
// Свідомо НЕ застосовує наслідків: не пише лінк на `matched`, не рухає бекоф на
// `not_found`. Інструмент виносить вердикт про долю рядка, а не робить роботу крона —
// інакше одна помилка в ньому псувала б каталог. Тому й `lookup` — це шов: у проді
// сюди передають `(beer) => lookupBeer({ ...beer, search })`.
//
// Контракт `lookup` (не виведений з типів — цикл нижче навмисно без try/catch): він НЕ
// МАЄ кидати. Мережеву/проксі помилку `lookupBeer` завжди нормалізує в
// `{ kind: 'transient' }`, а не в exception — той самий контракт, що й тут. Кидок із
// `lookup` пробив би адюдикацію одного рядка й обірвав пробу решти рядків issue без
// жодного запису, і жоден тип цього не зловить.
export interface ProbeDeps {
  db: DB;
  log: pino.Logger;
  lookup: (beer: { brewery: string; name: string; abv: number | null }) => Promise<LookupOutcome>;
  // #576: один пошук завідомо наявного пива. Системний збій (ротований ключ, перейменований
  // індекс, м'який IP-бан) віддає 200+порожньо НА ВСЕ, що для нас невідрізненне від чесного
  // not_found — і без цієї перевірки перетворилося б на маркер `unrescued` на КОЖНОМУ рядку
  // issue. Захист від transient/blocked (#316) цього не бачить: збій виглядає добропорядно.
  canary: () => Promise<boolean>;
  breaker?: CircuitBreaker;
  sleep?: (ms: number) => Promise<void>;
  sleepMs?: number;
  limit?: number;
  // Лише рядки з `beer_id > afterBeerId` (курсор сторінки data-agent-а); undefined — як завжди.
  afterBeerId?: number;
  // Питається перед кожним рядком (кожен іде в лукап, #1087). `false` — ітерація зупиняється: недосягнуті рядки просто відсутні у файлі, а
  // закривна канарка біжить як завжди. Без хука — як завжди.
  beforeRow?: () => boolean;
  now?: () => Date;
}

/**
 * Whose rows a probe takes: an issue's, or the named rows that belong to no issue (spec
 * 2026-12-26-weekly-decisions-design.md, «Проба рядків без issue»).
 */
export type ProbeScope = number | { beerIds: number[] };

// Які рядки issue проба бере: одне джерело для запиту проби й для `countIssueRows`, щоб
// лічильник і проба не розійшлися. Без курсора текст запиту побайтово той самий, що й до нього.
function issueRowsFilter(scope: ProbeScope, afterBeerId: number | undefined): { sql: string; params: number[] } {
  const [where, params] = typeof scope === 'number'
    ? ['ef.issue_number = ?', [scope]]
    : [`ef.issue_number IS NULL AND b.id IN (${scope.beerIds.map(() => '?').join(', ')})`, scope.beerIds];
  const base = `FROM enrich_failures ef JOIN beers b ON b.id = ef.beer_id
        WHERE ${where}
          AND ef.retired_at IS NULL
          AND b.untappd_id IS NULL`;
  return afterBeerId === undefined
    ? { sql: base, params }
    : { sql: `${base}\n          AND b.id > ?`, params: [...params, afterBeerId] };
}

/** Скільки рядків issue проба взяла б без `limit` (з тим самим курсором). Лише читає. */
export function countIssueRows(db: DB, scope: ProbeScope, afterBeerId?: number): number {
  const { sql, params } = issueRowsFilter(scope, afterBeerId);
  return (db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...params) as { n: number }).n;
}

/**
 * The rows the probe would take (no cursor), ascending by beer id, each with whether it carries an
 * `unrescued` marker. Lies on the same filter as the probe and `countIssueRows`. Only reads.
 */
export function listIssueRowMarkers(db: DB, scope: ProbeScope): { beerId: number; marked: boolean }[] {
  const { sql, params } = issueRowsFilter(scope, undefined);
  const rows = db
    .prepare(`SELECT b.id AS beerId, ef.unrescued_at IS NOT NULL AS marked ${sql} ORDER BY b.id`)
    .all(...params) as { beerId: number; marked: number }[];
  return rows.map((r) => ({ beerId: r.beerId, marked: r.marked === 1 }));
}

// #576: a throwing canary must read as a FAILED canary, not as a crash. A rotated key raises
// an auth error rather than returning 200+empty, and that is precisely the case the canary
// exists for — letting it escape would turn "we write nothing" into an unhandled rejection.
// Mirrors the inline try/catch in `enrich-orphans.ts` around its identical canary call.
async function canaryOk(canary: () => Promise<boolean>): Promise<boolean> {
  try {
    return await canary();
  } catch {
    return false;
  }
}

export async function probeIssueRows(deps: ProbeDeps, issueNumber: number): Promise<ProbeOutcome> {
  const out = await probeRows(deps, issueNumber);
  if (out.status !== 'ok') return out;
  return { status: 'ok', file: { issue: issueNumber, probed_at: out.probedAt, verdicts: out.verdicts } };
}

/** The probe itself. Only `probeIssueRows` makes a file that can be applied: a verdict needs an issue. */
export async function probeRows(
  deps: ProbeDeps,
  scope: ProbeScope,
): Promise<{ status: 'ok'; probedAt: string; verdicts: Verdict[] } | ProbeFailure> {
  const now = (deps.now ?? (() => new Date()))();
  const breaker = deps.breaker ?? noopBreaker;
  const sleepMs = deps.sleepMs ?? 500;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // #576: брейкер ЧИТАЄМО, але не пишемо. Разова ручна команда не повинна поглиблювати
  // чужу аварію — і так само не повинна автоматично гальмувати фонові джоби.
  if (!breaker.canAttempt(now)) {
    deps.log.warn('adjudicate: circuit open, refusing to probe');
    return { status: 'circuit_open' };
  }

  if (!(await canaryOk(deps.canary))) {
    deps.log.error('adjudicate: opening canary failed — Untappd search looks broken');
    return { status: 'canary_failed', at: 'before' };
  }

  const filter = issueRowsFilter(scope, deps.afterBeerId);
  const rows = deps.db
    .prepare(
      `SELECT b.id, b.brewery, b.name, b.abv, b.untappd_lookup_at, b.untappd_lookup_count,
              b.rearm_count, ef.unrescued_at, ef.unrescued_issue, ef.real_failure_count
         ${filter.sql}
        ORDER BY b.id`,
    )
    .all(...filter.params) as {
      id: number; brewery: string; name: string; abv: number | null;
      untappd_lookup_at: string | null; untappd_lookup_count: number; rearm_count: number;
      unrescued_at: string | null; unrescued_issue: number | null; real_failure_count: number;
    }[];

  const selected = deps.limit === undefined ? rows : rows.slice(0, deps.limit);
  const verdicts: Verdict[] = [];

  for (const row of selected) {
    const base = {
      beer_id: row.id, brewery: row.brewery, name: row.name,
      lookup_count: row.untappd_lookup_count, lookup_at: row.untappd_lookup_at,
      rearm_count: row.rearm_count,
      unrescued_at: row.unrescued_at, unrescued_issue: row.unrescued_issue,
    };
    if (deps.beforeRow !== undefined && !deps.beforeRow()) break;
    const outcome = await deps.lookup({ brewery: row.brewery, name: row.name, abv: row.abv });
    await sleep(sleepMs);
    if (outcome.kind === 'matched') {
      verdicts.push({ ...base, verdict: 'rescued', bid: outcome.result.bid, abv: row.abv,
        real_failure_count: row.real_failure_count });
    }
    else if (outcome.kind === 'not_found') verdicts.push({ ...base, verdict: 'unrescued' });
    else {
      deps.log.warn({ beerId: row.id, kind: outcome.kind }, 'adjudicate: inconclusive probe');
      verdicts.push({ ...base, verdict: 'inconclusive' });
    }
  }

  // #576: закривна канарка. Якщо Untappd зламався ПОСЕРЕДИНІ, хвіст прогону складається з
  // хибних `unrescued` — а оскільки досі нічого не записано, достатньо не віддати файл.
  if (!(await canaryOk(deps.canary))) {
    deps.log.error('adjudicate: closing canary failed — discarding the whole run');
    return { status: 'canary_failed', at: 'after' };
  }

  return { status: 'ok', probedAt: now.toISOString(), verdicts };
}
