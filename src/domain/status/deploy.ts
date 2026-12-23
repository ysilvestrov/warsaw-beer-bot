import type { Colour, DeployFacts, Evaluation, Onset } from './types';
import { STATUS_RULES as R } from './rules';
import { parseIsoInstant, warsawDayClock } from './helpers';

// «Деплой» (spec 2026-12-23-daily-status-deploy-row-design.md, §2.4): does production run what main
// has, and if not, will it catch up by itself?

const HOUR = 3_600_000;
const FUTURE_SKEW_MS = 60_000;
const MAX_JOBS = 3;

export function evaluateDeploy(d: DeployFacts, now: Date): Evaluation {
  const reds: string[] = [];
  const yellows: string[] = [];
  // A date that does not parse or lies in the future says nothing about when it began.
  const known = (o: Onset): { ms: number; text: string } | null => {
    const ms = o === null ? Number.NaN : parseIsoInstant(o.at);
    if (o === null || !Number.isFinite(ms) || ms > now.getTime() + FUTURE_SKEW_MS) return null;
    return { ms, text: `${o.atLeast ? 'щонайменше ' : ''}з ${warsawDayClock(o.at)}` };
  };
  const from = (o: Onset): string => { const k = known(o); return k ? ` ${k.text}` : ', відколи — нема даних'; };

  const main = d.main.ok ? d.main.value : null;
  const waiting = d.lag.ok && d.lag.value.kind === 'waiting' ? d.lag.value : null;

  if (main?.state === 'red') {
    const jobs = main.jobs.length === 0 ? ''
      : ` (${main.jobs.slice(0, MAX_JOBS).join(', ')}${main.jobs.length > MAX_JOBS ? ', …' : ''})`;
    const text = `main червоний${from(main.since)}${jobs}`;
    if (waiting === null) yellows.push(text);
    else {
      const since = known(waiting.since);
      reds.push(`${text} — зміни для прода не їдуть${since ? ` ${since.text}` : ''}`);
    }
  } else {
    if (main?.state === 'checking' && main.previousRed !== null) {
      yellows.push(`main був червоний${from(main.previousRed.since)}, новий коміт перевіряється`);
    }
    if (waiting !== null) {
      const since = known(waiting.since);
      const age = since === null ? null : now.getTime() - since.ms;
      if (since === null || age === null) yellows.push('зміни для прода чекають, відколи — нема даних');
      else if (age > R.deployRedHours * HOUR) reds.push(`зміни для прода не їдуть ${since.text}`);
      // «At least» sets no upper bound: a wait that may be longer is never green.
      else if (age > R.deployYellowHours * HOUR || waiting.since?.atLeast) yellows.push(`зміни для прода чекають ${since.text}`);
    }
  }
  if (d.lag.ok && d.lag.value.kind === 'off-main') {
    yellows.push(`прод виконує ${d.lag.value.sha.slice(0, 7)}, якого немає на main`);
  }
  if (d.advisory.ok && d.advisory.value !== null) {
    yellows.push(`вразливість або збій аудиту прод-залежностей: #${d.advisory.value}`);
  }
  if (!d.main.ok) yellows.push(`нема даних: стан main — ${d.main.reason}`);
  if (!d.lag.ok) yellows.push(`нема даних: відставання прода — ${d.lag.reason}`);
  if (!d.advisory.ok) yellows.push(`нема даних: issue аудиту — ${d.advisory.reason}`);

  const colour: Colour = reds.length > 0 ? 'red' : yellows.length > 0 ? 'yellow' : 'green';
  return { subsystem: 'deploy', colour, reasons: [...reds, ...yellows] };
}
