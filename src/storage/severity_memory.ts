import {
  parseSeverityMemory, pendingEvent, type IssueMemory, type LabelEvent, type SeverityMemory,
} from '../domain/orphan-severity';
import type { DB } from './db';
import { getJobState, setJobState } from './job_state';

/** Which severity labels the bot put itself: written by triage (new issues) and by the daily update. */
export const SEVERITY_MEMORY_KEY = 'orphan_severity';

export class SeverityMemoryUnreadable extends Error {
  constructor() {
    super(`job_state ${SEVERITY_MEMORY_KEY} не читається; видалити ключ — усі severity знову вважатимуться нічиїми, твої теж`);
  }
}

/** The memory, created on first use: its `startedAt` must exist before the first label changes. */
export function openSeverityMemory(db: DB, now: Date): SeverityMemory {
  const raw = getJobState(db, SEVERITY_MEMORY_KEY);
  if (raw === null) {
    const fresh: SeverityMemory = { startedAt: now.toISOString(), issues: {} };
    setJobState(db, SEVERITY_MEMORY_KEY, JSON.stringify(fresh));
    return fresh;
  }
  const memory = parseSeverityMemory(raw);
  if (memory === null) throw new SeverityMemoryUnreadable();
  return memory;
}

// Read, change and write in one synchronous step: two jobs write the same key.
function remember(db: DB, issue: number, now: Date, change: (m: IssueMemory) => IssueMemory): void {
  const memory = openSeverityMemory(db, now);
  memory.issues[issue] = change(memory.issues[issue] ?? {});
  setJobState(db, SEVERITY_MEMORY_KEY, JSON.stringify(memory));
}

/** `known`: the issue's events before the label is put, so an older event of the same label is not taken for it. */
export function rememberPending(db: DB, issue: number, label: string, at: Date, known: LabelEvent[]): void {
  const after = Math.max(0, ...known.map((e) => e.id));
  remember(db, issue, at, (m) => ({ ...m, pending: { label, at: at.toISOString(), after } }));
}

/** For an addition GitHub refused: no event is coming, and the owner's own label must not be taken for one. */
export function dropPending(db: DB, issue: number, now: Date): void {
  remember(db, issue, now, ({ events }) => ({ events }));
}

/** Turns a written intent into the number of the event it produced; nothing found leaves the intent. */
export function settlePending(db: DB, issue: number, events: LabelEvent[], now: Date): void {
  const event = pendingEvent(events, openSeverityMemory(db, now).issues[issue]);
  if (event === null) return;
  remember(db, issue, now, ({ events: known }) => ({ events: { ...known, [event.label]: event.id } }));
}
