// The closed list of reasons a skill may refuse with. The text that carries a refusal back to the
// caller is built only from this list, so it never echoes the request.
export const REFUSAL_REASONS = [
  'invalid_input', 'busy', 'circuit_open', 'budget_exhausted', 'canary_failed',
  // `apply`: an id this service did not issue, a file outside the freshness window, a file probed
  // by other code than the service runs now, a database the service may not write.
  'unknown_verdict', 'stale_verdict', 'revision_mismatch', 'db_not_writable',
  // `decide`: a decision file that did not reach `main` through a merged decisions-only PR, one that
  // fails the schema, a world that no longer matches the file, a merge that would not hold (no tap
  // links), GitHub not answering usably, and Untappd giving no record of the target bid (retryable: a
  // temporary gap must not burn the human's approval).
  'decision_not_merged', 'decision_invalid', 'decision_stale', 'pin_would_not_hold', 'github_unavailable',
  'target_unavailable',
] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** The start of every refusal text; a client that meets a reason it does not know still knows this. */
export const REFUSAL_PREFIX = 'refused: ';
const PREFIX = REFUSAL_PREFIX;

export function refusalText(reason: RefusalReason): string {
  return `${PREFIX}${reason}`;
}

/** The reason behind an exact refusal text; anything else (case, whitespace, unknown reason) is null. */
export function parseRefusal(text: string | undefined): RefusalReason | null {
  if (text === undefined || !text.startsWith(PREFIX)) return null;
  const reason = text.slice(PREFIX.length);
  return REFUSAL_REASONS.find((r) => r === reason) ?? null;
}
