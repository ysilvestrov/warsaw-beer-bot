import { z } from 'zod';

/**
 * Whose is a `Severity-3`/`Severity-4` label on an orphan issue (spec
 * docs/superpowers/specs/2026-12/2026-12-26-triage-severity-routing-design.md, «Чия мітка»). The bot and
 * the owner write from one GitHub account, so the label's own event decides, never its value.
 */

export const LIVE_SEVERITY = 'Severity-3';
export const DEAD_SEVERITY = 'Severity-4';
/** The labels the bot moves an issue between. */
export const MANAGED_SEVERITIES: readonly string[] = [LIVE_SEVERITY, DEAD_SEVERITY];
/** About wrong answers, never measured by taps: an issue that has one is left alone. */
export const HARM_SEVERITIES: readonly string[] = ['Severity-1', 'Severity-2'];
export const NEW_ISSUE_EFFORT = 'effort/M';

export const severityFor = (c: { onTapNow: number; shopSeen14d: number }): string =>
  (c.onTapNow > 0 || c.shopSeen14d > 0 ? LIVE_SEVERITY : DEAD_SEVERITY);

export interface LabelEvent {
  id: number;
  label: string;
  at: string;
  actor: string | null;
  /** The slug of the GitHub App the event was made through, or null. */
  app: string | null;
}

const IssueMemory = z.strictObject({
  // Per label: while an issue wears both, each must still be told from the owner's.
  events: z.record(z.string(), z.int().positive()).optional(),
  // `after`: the issue's newest label event when the intent was written; its own event has a later id.
  pending: z.strictObject({ label: z.string().min(1), at: z.iso.datetime(), after: z.int().nonnegative() }).optional(),
});
const SeverityMemorySchema = z.strictObject({
  startedAt: z.iso.datetime(),
  issues: z.record(z.string(), IssueMemory),
});
export type IssueMemory = z.infer<typeof IssueMemory>;
export type SeverityMemory = z.infer<typeof SeverityMemorySchema>;

/** Null for anything but a memory this code wrote. */
export function parseSeverityMemory(raw: string): SeverityMemory | null {
  try {
    const parsed = SeverityMemorySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** How long after a written intent an event may still be that intent's. */
export const PENDING_WINDOW_MS = 2 * 60_000;

const AGENT_APP = 'claude';
const AGENT_LOGIN = 'wbb-triage-fixer[bot]';

/** The event a written intent produced: the first of its label after it, within the window. */
export function pendingEvent(events: LabelEvent[], memory: IssueMemory | undefined): LabelEvent | null {
  const pending = memory?.pending;
  if (pending === undefined) return null;
  const first = events
    .filter((e) => e.label === pending.label && e.id > pending.after)
    .sort((a, b) => a.id - b.id)[0];
  return first !== undefined && Date.parse(first.at) <= Date.parse(pending.at) + PENDING_WINDOW_MS ? first : null;
}

/** True when the owner put this label, so the bot must leave the issue's severity alone. */
export function isOwnersLabel(
  label: string, events: LabelEvent[], memory: IssueMemory | undefined, startedAt: string, owner: string,
): boolean {
  const last = events
    .filter((e) => e.label === label)
    .sort((a, b) => b.id - a.id)[0];
  // A label with no event is one whose author GitHub did not name: leave it.
  if (last === undefined) return true;
  // GitHub's times are whole seconds: an event of the starting second may be later than the start.
  if (Date.parse(last.at) < Math.floor(Date.parse(startedAt) / 1000) * 1000) return false;
  if (last.app === AGENT_APP || last.actor === AGENT_LOGIN) return false;
  if (memory?.events?.[label] === last.id) return false;
  if (pendingEvent(events, memory)?.id === last.id) return false;
  return last.actor?.toLowerCase() === owner.toLowerCase();
}
