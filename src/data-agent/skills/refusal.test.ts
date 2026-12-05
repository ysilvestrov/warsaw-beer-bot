import { parseRefusal, REFUSAL_REASONS, refusalText } from './refusal';

// The one pin of the closed list: the client maps each reason to its own exit code.
test('the refusal reasons are the five dispatch reasons, then the four of apply, then the six of decide, in this order', () => {
  expect(REFUSAL_REASONS).toEqual([
    'invalid_input', 'busy', 'circuit_open', 'budget_exhausted', 'canary_failed',
    'unknown_verdict', 'stale_verdict', 'revision_mismatch', 'db_not_writable',
    'decision_not_merged', 'decision_invalid', 'decision_stale', 'pin_would_not_hold', 'github_unavailable',
    'target_unavailable',
  ]);
});

test('the refusal text is the fixed prefix and the reason', () => {
  expect(refusalText('busy')).toBe('refused: busy');
});

test.each([
  ['refused: invalid_input', 'invalid_input'],
  ['refused: busy', 'busy'],
  ['refused: circuit_open', 'circuit_open'],
  ['refused: budget_exhausted', 'budget_exhausted'],
  ['refused: canary_failed', 'canary_failed'],
  ['refused: unknown_verdict', 'unknown_verdict'],
  ['refused: stale_verdict', 'stale_verdict'],
  ['refused: revision_mismatch', 'revision_mismatch'],
  ['refused: db_not_writable', 'db_not_writable'],
  ['refused: decision_not_merged', 'decision_not_merged'],
  ['refused: decision_invalid', 'decision_invalid'],
  ['refused: decision_stale', 'decision_stale'],
  ['refused: pin_would_not_hold', 'pin_would_not_hold'],
  ['refused: github_unavailable', 'github_unavailable'],
  ['refused: target_unavailable', 'target_unavailable'],
])('%s parses to its reason', (text, reason) => {
  expect(parseRefusal(text)).toBe(reason);
});

test.each([
  ['refused: nope'],
  ['refused: busy '],
  ['Refused: busy'],
  [undefined],
  ['unknown skill'],
])('%s is not a refusal', (text) => {
  expect(parseRefusal(text)).toBe(null);
});
