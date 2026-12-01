// The closed list of reasons a skill may refuse with. The text that carries a refusal back to the
// caller is built only from this list, so it never echoes the request.
export const REFUSAL_REASONS = ['invalid_input', 'busy', 'circuit_open', 'budget_exhausted', 'canary_failed'] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

const PREFIX = 'refused: ';

export function refusalText(reason: RefusalReason): string {
  return `${PREFIX}${reason}`;
}

/** The reason behind an exact refusal text; anything else (case, whitespace, unknown reason) is null. */
export function parseRefusal(text: string | undefined): RefusalReason | null {
  if (text === undefined || !text.startsWith(PREFIX)) return null;
  const reason = text.slice(PREFIX.length);
  return REFUSAL_REASONS.find((r) => r === reason) ?? null;
}
